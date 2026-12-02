import { Command, Plugin, Slot, Store, Style, type DialogHandle } from "@opencode/plugin/gui"
import { getOwner, runWithOwner } from "solid-js"
import { defaultPreferences, Preferences, SessionSearch } from "./contract"
import { SessionSearchIndex } from "./indexer"
import { SearchDialog } from "./search-dialog"
import styles from "./dialog.css?inline"

const commandTitle = "Search session contents"

export default Plugin.define({
  main(ctx) {
    const { app } = require("electron")
    const { resolve, join } = require("node:path") as typeof import("node:path")
    const { homedir } = require("node:os") as typeof import("node:os")
    const { closeSync, lstatSync, openSync } = require("node:fs") as typeof import("node:fs")
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite")
    let index: SessionSearchIndex | undefined
    function localIndex() {
      if (index) return index
      const sourcePath = resolve(process.env.OPENCODE_DB_PATH || join(
        process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "opencode.db",
      ))
      const indexPath = join(app.getPath("userData"), "opencode-session-search-index.sqlite")
      if (sourcePath === indexPath) throw new Error("The OpenCode database and session search index must be separate files.")
      try {
        closeSync(openSync(indexPath, "wx", 0o600))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        const file = lstatSync(indexPath)
        if (!file.isFile() || file.nlink > 1) throw new Error("The session search index must be a private regular file.")
      }
      return index = new SessionSearchIndex({ Database: DatabaseSync, sourcePath, indexPath })
    }
    ctx.provide(SessionSearch, {
      search(request) {
        const index = localIndex()
        index.refresh()
        return index.search(request)
      },
      status: () => localIndex().status(),
      reindex() {
        const index = localIndex()
        void index.sync(true).catch(() => {})
        return index.status()
      },
    })
    return () => index?.close()
  },
  stores: { filters: Store.global(Preferences, defaultPreferences) },
  setup(ctx) {
    const owner = getOwner()
    const command = `${ctx.id}.open`
    let current: { dialog?: DialogHandle } | undefined

    function toggleSearchDialog() {
      if (current) {
        const closing = current
        current = undefined
        closing.dialog?.close()
        return
      }
      const opened: { dialog?: DialogHandle } = {}
      current = opened
      opened.dialog = runWithOwner(owner, () => ctx.dialogs.open(dialog =>
        <SearchDialog ctx={ctx} command={command} filters={ctx.stores.filters} close={dialog.close} onDispose={() => {
          if (current === opened) {
            current = undefined
          }
        }} />,
      ))
    }

    ctx.add(Command, {
      id: "open",
      title: commandTitle,
      description: "Search across session titles, messages, tool outputs, and URLs",
      keywords: "search find sessions history fulltext transcript url",
      section: "navigation",
      bind: "mod+shift+k",
      editable: true,
      run: toggleSearchDialog,
    })
    ctx.add(Slot, {
      at: "session.header",
      render: () => {
        const ui = ctx.ui
        return <ui.Tooltip value={commandTitle} keys={ctx.keybinds.keybind(command)} placement="bottom">
          <ui.IconButton
            icon="magnifying-glass"
            label={commandTitle}
            variant="ghost-muted"
            onClick={toggleSearchDialog}
          />
        </ui.Tooltip>
      },
    })
    ctx.add(Style, styles)
  },
})
