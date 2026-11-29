import type { CommandInfo, FileListOutput, ModelInfo } from "@opencode/client"
import type { Context, MountedSession } from "@opencode/plugin/gui"
import { batch, createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import type { Upload } from "./attachments"
import { findTrigger, mentionKey, mentionLabel, mentionOptions, mentionSearchWord, type Mention, type MentionTrigger } from "./mentions"
import { ModelPicker } from "./model-picker"
import type { modelOptions } from "./models"
import { quoteSnippet, type DraftQuote } from "./selection-text"
import { QuoteEditor } from "./side-selection-quote"

type Suggestion = { value: string; label: string; description?: string; group?: string; mention?: Mention }

type Props = {
  ctx: Context
  session: MountedSession
  editorID: string
  draft: string
  mentions: readonly Mention[]
  quotes: readonly DraftQuote[]
  editingQuoteID?: string
  uploads: readonly Upload[]
  modelLabel: string
  modelValue: string
  model: ModelInfo | undefined
  variantLabel: string
  loadModelOptions: () => Promise<ReturnType<typeof modelOptions> | undefined>
  commands: readonly CommandInfo[]
  disabled: boolean
  preparing: boolean
  running: boolean
  followupPrimary?: string
  followupChoices?: readonly string[]
  followupAcceptKeys?: readonly string[]
  onAcceptFollowup?: (text: string) => void
  onDismissFollowups?: () => void
  onDraft: (text: string) => void
  onMention: (mention: Mention) => void
  onRemoveMention: (path: string) => void
  onEditQuote: (id?: string) => void
  onUpdateQuote: (id: string, comment: string) => void
  onRemoveQuote: (id: string) => void
  onUpload: (files: readonly File[]) => void
  onRemoveUpload: (id: string) => void
  onModel: (value: string) => void
  onVariant: (value: string) => void
  onSend: () => void
  onStop: () => void
}

export function SideComposer(props: Props) {
  const ui = props.ctx.ui
  const [caret, setCaret] = createSignal(0)
  const [focused, setFocused] = createSignal(false)
  const [dismissed, setDismissed] = createSignal(false)
  const [selected, setSelected] = createSignal(0)
  const [files, setFiles] = createSignal<Pick<FileListOutput["data"][number], "path" | "type">[]>([])
  const [fileSearching, setFileSearching] = createSignal(false)
  const [fileSearchError, setFileSearchError] = createSignal(false)
  const [sessionSearch, setSessionSearch] = createSignal<{ word: string; failed: boolean }>()
  let editor: HTMLTextAreaElement | undefined
  let picker: HTMLInputElement | undefined

  createEffect(() => {
    props.draft
    if (!editor) return
    editor.style.height = "auto"
    editor.style.height = `${Math.min(editor.scrollHeight, 200)}px`
  })

  // Only an already-open mention can continue across spaces.
  const trigger = createMemo<MentionTrigger | undefined>(previous => focused() && !dismissed() && !props.disabled
    ? findTrigger(props.draft, caret(), previous?.kind === "mention")
    : undefined)
  const sessionWord = createMemo(() => {
    const active = trigger()
    return active?.kind === "mention" ? mentionSearchWord(active.query) : undefined
  })
  const fileQuery = createMemo(() => {
    const active = trigger()
    return active?.kind === "mention" && !/\s/.test(active.query) ? active.query : undefined
  })
  const sessionSearching = () => sessionWord() !== undefined && sessionSearch()?.word !== sessionWord()
  const searching = () => sessionSearching() || (fileQuery() !== undefined && fileSearching())
  const searchError = () => (sessionWord() !== undefined && sessionSearch()?.failed) ||
    (fileQuery() !== undefined && fileSearchError())

  const suggestions = createMemo<Suggestion[]>(() => {
    const active = trigger()
    if (!active) return []
    if (active.kind === "mention") {
      const data = props.session.server.data
      const location = props.session.location ?? { directory: props.session.directory }
      return mentionOptions(active.query, {
        references: data.location.reference.list(location) ?? [],
        skills: data.location.skill.list(location) ?? [],
        agents: data.location.agent.list(location) ?? [],
        sessions: data.session.list(), files: files(), currentID: props.session.id, directory: props.session.directory,
        projectID: data.session.get(props.session.id)?.projectID,
        openSessionIDs: new Set(props.ctx.tabs.list().flatMap(tab =>
          tab.session?.server.id === props.session.server.id ? [tab.session.id] : [])),
      })
    }
    const query = active.query.toLowerCase()
    return props.commands
      .filter(command => command.name.toLowerCase().includes(query))
      .slice(0, 12)
      .map(command => ({ value: command.name, label: `/${command.name}`, description: command.description }))
  })

  createEffect(() => {
    trigger()
    setSelected(0)
  })
  createEffect(() => {
    const active = trigger()
    if (active?.kind === "mention" && /\s/.test(active.query) && !sessionSearching() && !suggestions().length) {
      setDismissed(true)
    }
  })

  createEffect(() => {
    const word = sessionWord()
    setSessionSearch(undefined)
    if (word === undefined) return

    const { client, data } = props.session.server
    const controller = new AbortController()
    const signal = controller.signal
    const timer = window.setTimeout(async () => {
      try {
        const result = await client.session.list({ parentID: null, archived: false, limit: 50,
          ...(word ? { search: word } : {}) }, { signal })
        if (signal.aborted) return
        batch(() => {
          for (const item of result.data) data.session.remember(item)
          setSessionSearch({ word, failed: false })
        })
      } catch {
        if (!signal.aborted) setSessionSearch({ word, failed: true })
      }
    }, 120)
    onCleanup(() => {
      window.clearTimeout(timer)
      controller.abort()
    })
  })

  createEffect(() => {
    const query = fileQuery()
    setFiles([])
    setFileSearching(query !== undefined)
    setFileSearchError(false)
    if (query === undefined) return

    const session = props.session
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      const signal = controller.signal
      const location = session.location ?? { directory: session.directory }
      const data = session.server.data
      const client = session.server.client
      const results = await Promise.allSettled([
        data.location.reference.sync(location),
        data.location.skill.sync(location),
        data.location.agent.sync(location),
        (async () => {
          const result = query
            ? await client.file.find({ location, query, limit: 12 }, { signal })
            : await client.file.list({ location }, { signal })
          if (!signal.aborted) setFiles(result.data.slice(0, 12))
        })(),
      ])
      if (!signal.aborted) {
        setFileSearchError(results.some(result => result.status === "rejected"))
        setFileSearching(false)
      }
    }, 120)
    onCleanup(() => {
      window.clearTimeout(timer)
      controller.abort()
    })
  })

  function replace(start: number, end: number, text: string) {
    const position = start + text.length
    batch(() => {
      props.onDraft(props.draft.slice(0, start) + text + props.draft.slice(end))
      setCaret(position)
    })
    queueMicrotask(() => {
      editor?.focus()
      editor?.setSelectionRange(position, position)
    })
  }

  function take(suggestion: Suggestion) {
    const active = trigger()
    if (!active) return
    setDismissed(true)
    if (active.kind === "mention") {
      if (suggestion.mention) props.onMention(suggestion.mention)
      replace(active.start, active.end, "")
      return
    }
    replace(active.start, active.end, `/${suggestion.value} `)
  }

  function insertTrigger(symbol: "@" | "/" | "!") {
    if (!editor) return
    setDismissed(false)
    if (symbol === "/" || symbol === "!") {
      if (!props.draft.trim()) replace(0, props.draft.length, symbol)
      else editor.focus()
      return
    }
    const start = editor.selectionStart
    const prefix = start > 0 && /\S/.test(props.draft[start - 1]) ? " " : ""
    replace(start, editor.selectionEnd, prefix + symbol)
  }

  function keyDown(event: KeyboardEvent) {
    if (event.isComposing) return
    if (props.ctx.keybinds.matches("file.attach", event)) {
      event.preventDefault()
      event.stopPropagation()
      if (!props.disabled) picker?.click()
      return
    }
    if (event.key === "Escape" && props.draft.startsWith("!")) {
      event.preventDefault()
      props.onDraft(props.draft.slice(1).trimStart())
      return
    }
    const menu = trigger()
    const options = suggestions()
    if (menu && event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      setDismissed(true)
      return
    }
    if (menu && options.length && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault()
      event.stopPropagation()
      const step = event.key === "ArrowDown" ? 1 : -1
      setSelected(index => (index + step + options.length) % options.length)
      queueMicrotask(() => document.getElementById(`${listID()}-${selected()}`)?.scrollIntoView({ block: "nearest" }))
      return
    }
    if (menu && ["Enter", "Tab"].includes(event.key) && !event.shiftKey && options.length) {
      event.preventDefault()
      event.stopPropagation()
      take(options[selected()] ?? options[0])
      return
    }
    const primary = props.followupPrimary
    const keys = props.followupAcceptKeys
    if (!menu && !props.disabled && props.draft === "" && primary && keys?.length &&
        (props.ctx.keybinds.matches("opencode-desktop-followups.accept", event) ||
          (keys.length === 1 && keys[0].toLowerCase() === "tab" && event.key === "Tab" &&
            !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey))) {
      event.preventDefault()
      event.stopPropagation()
      props.onAcceptFollowup?.(primary)
      return
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      if (!menu || menu.kind === "command") props.onSend()
    }
  }

  function addFiles(files: FileList | null) {
    if (!files?.length || props.disabled) return
    props.onUpload(Array.from(files))
    editor?.focus()
  }

  const listID = () => `${props.editorID}-suggestions`
  const canSend = () => !!(props.draft.trim() || props.mentions.length || props.quotes.length || props.uploads.length)
  const editingQuote = createMemo(() => props.quotes.find(quote => quote.id === props.editingQuoteID))

  function Attachment(item: { upload: Upload }) {
    const url = item.upload.file.type.startsWith("image/") ? URL.createObjectURL(item.upload.file) : undefined
    onCleanup(() => { if (url) URL.revokeObjectURL(url) })
    return <button type="button" class="oc-side-chip" title={item.upload.file.name}
      aria-label={`Remove attachment ${item.upload.file.name}`} disabled={props.preparing}
      onClick={() => props.onRemoveUpload(item.upload.id)}>
      <Show when={url}><img src={url} alt={item.upload.file.name} /></Show>
      <span>{item.upload.file.name}</span><ui.Icon name="close" size="small" />
    </button>
  }

  return <>
    <Show when={props.followupChoices?.length}>
      <div class="oc-side-followups">
        <Show when={props.followupPrimary}>{primary => (
          <ui.Tooltip value={props.draft ? `${primary()} · Clear the draft to insert` : primary()}
            keys={props.draft ? undefined : props.followupAcceptKeys}>
            <button type="button" class="oc-side-followup-pill oc-side-followup-primary" disabled={!!props.draft}
              onClick={() => props.onAcceptFollowup?.(primary())}><span>{primary()}</span></button>
          </ui.Tooltip>
        )}</Show>
        <div class="oc-side-followup-menu">
          <ui.Menu trigger="button" label="Suggested next prompts" placement="top-start" items={[
            ...(props.followupChoices ?? []).map(text => ({
              label: text, disabled: !!props.draft, onSelect: () => props.onAcceptFollowup?.(text),
            })),
            { type: "separator" },
            { label: "Dismiss suggestions", onSelect: () => props.onDismissFollowups?.() },
          ]} />
        </div>
      </div>
    </Show>
    <form class="oc-side-compose" onSubmit={event => { event.preventDefault(); props.onSend() }}>
      <Show when={trigger()}>
        <div class="oc-side-suggestions" id={listID()} role="listbox" aria-label={trigger()?.kind === "mention" ? "Mention context" : "Side chat commands"}>
          <For each={suggestions()} fallback={
            <p role="status">{searching() ? "Searching…" : searchError() ? "Context search failed." : "No matches"}</p>
          }>{(option, index) => <>
            <Show when={option.group && option.group !== suggestions()[index() - 1]?.group}>
              <div class="oc-side-suggestion-group">{option.group}</div>
            </Show>
            <button
              type="button"
              id={`${listID()}-${index()}`}
              role="option"
              aria-selected={index() === selected()}
              onMouseDown={event => event.preventDefault()}
              onMouseEnter={() => setSelected(index())}
              onClick={() => take(option)}
            >
              <span class="oc-side-suggestion-label">
                <Show when={typeof option.mention === "object" && option.mention.type === "session"}><ui.Icon name="comment" size="small" /></Show>
                <span>{option.label}</span>
              </span>
              <Show when={option.description}><small>{option.description}</small></Show>
            </button>
          </>}</For>
        </div>
      </Show>

      <Show when={editingQuote()?.id} keyed>{id => (
        <QuoteEditor ui={ui} text={editingQuote()?.text ?? ""} comment={editingQuote()?.comment}
          onSave={comment => props.onUpdateQuote(id, comment)}
          onClose={() => props.onEditQuote()}
          onRemove={() => props.onRemoveQuote(id)} />
      )}</Show>

      <Show when={props.quotes.length || props.mentions.length || props.uploads.length}>
        <div class="oc-side-chips" aria-label="Draft attachments">
          <For each={props.quotes}>{quote => (
            <div class="oc-side-quote-chip">
              <button type="button" class="oc-side-quote-chip-edit"
                title={quote.comment ? `“${quote.text}” — ${quote.comment}` : quote.text}
                aria-label={`Edit quote: ${quoteSnippet(quote.comment || quote.text, 56)}`}
                aria-haspopup="dialog" aria-expanded={props.editingQuoteID === quote.id}
                onClick={() => props.onEditQuote(quote.id)}>
                <ui.Icon name="outline-quote" size="small" />
                <span>{quoteSnippet(quote.comment || quote.text, 56)}</span>
              </button>
              <button type="button" class="oc-side-quote-chip-remove" aria-label="Remove quote"
                onClick={() => props.onRemoveQuote(quote.id)}>
                <ui.Icon name="close" size="small" />
              </button>
            </div>
          )}</For>
          <For each={props.mentions}>{mention => (
            <button type="button" class="oc-side-chip" title={typeof mention === "string" ? mention : mention.value} aria-label={`Remove mention ${mentionLabel(mention)}`} disabled={props.preparing}
              onClick={() => props.onRemoveMention(mentionKey(mention))}>
              <Show when={typeof mention !== "string" && mention.type === "session"}><ui.Icon name="comment" size="small" /></Show>
              <span>@{mentionLabel(mention)}</span><ui.Icon name="close" size="small" />
            </button>
          )}</For>
          <For each={props.uploads}>{upload => <Attachment upload={upload} />}</For>
        </div>
      </Show>

      <textarea
        id={props.editorID}
        ref={editor}
        role="combobox"
        aria-label="Side chat message"
        aria-autocomplete="list"
        aria-expanded={!!trigger()}
        aria-controls={trigger() ? listID() : undefined}
        aria-activedescendant={suggestions()[selected()] ? `${listID()}-${selected()}` : undefined}
        placeholder={props.draft.startsWith("!") ? "Run a shell command…" : "Ask anything, / for commands, @ for context…"}
        value={props.draft}
        disabled={props.disabled}
        rows={2}
        onFocus={event => batch(() => { setCaret(event.currentTarget.selectionStart); setFocused(true) })}
        onBlur={() => setFocused(false)}
        onSelect={event => setCaret(event.currentTarget.selectionStart)}
        onInput={event => batch(() => {
          const input = event.currentTarget
          props.onDraft(input.value)
          setCaret(input.selectionStart)
          setDismissed(false)
        })}
        onKeyDown={keyDown}
        onKeyUp={event => setCaret(event.currentTarget.selectionStart)}
        onDragOver={event => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault() }}
        onDrop={event => {
          if (!event.dataTransfer?.files.length) return
          event.preventDefault()
          event.stopPropagation()
          addFiles(event.dataTransfer.files)
        }}
        onPaste={event => {
          if (!event.clipboardData?.files.length) return
          event.preventDefault()
          addFiles(event.clipboardData.files)
        }}
      />
      <input ref={picker} type="file" multiple hidden onChange={event => {
        addFiles(event.currentTarget.files)
        event.currentTarget.value = ""
      }} />
      <div class="oc-side-toolbar">
        <div class="oc-side-tools">
          <ui.Tooltip value="Add images and files">
            <ui.Menu label="Add images and files" icon="plus" placement="top-start" disabled={props.disabled}
              items={[
                { label: "Add images and files", keys: props.ctx.keybinds.keybind("file.attach"), onSelect: () => picker?.click() },
                { type: "separator" },
                { label: "Commands", keys: ["/"], onSelect: () => queueMicrotask(() => insertTrigger("/")) },
                { label: "Context", keys: ["@"], onSelect: () => queueMicrotask(() => insertTrigger("@")) },
                { label: "Shell", keys: ["!"], disabled: !!props.draft.trim(), onSelect: () => queueMicrotask(() => insertTrigger("!")) },
              ]} />
          </ui.Tooltip>
          <ModelPicker ui={ui} label={props.modelLabel} current={props.modelValue}
            disabled={props.preparing || props.running} loadOptions={props.loadModelOptions} onSelect={props.onModel} />
          <Show when={props.model?.variants?.length}>
            <div class="oc-side-effort" classList={{ "oc-side-effort-default": props.variantLabel === "Default" }}>
              <ui.Tooltip value="Choose reasoning effort">
                <ui.Menu trigger="button" label={props.variantLabel} icon="chevron-down" placement="top-start"
                  disabled={props.preparing || props.running}
                  items={[{ id: "", label: "Default" }, ...(props.model?.variants ?? []).map(item => ({ id: item.id, label: item.id }))]
                    .map(item => ({
                      label: item.label,
                      icon: props.variantLabel === item.label ? "check" : undefined,
                      onSelect: () => props.onVariant(item.id),
                    }))} />
              </ui.Tooltip>
            </div>
          </Show>
        </div>
        <Show when={props.running} fallback={
          <ui.Tooltip value="Send" keys={["Enter"]}>
            <ui.IconButton icon="arrow-up" label="Send side message" variant="neutral" disabled={props.disabled || !canSend()} onClick={props.onSend} class="oc-side-send" />
          </ui.Tooltip>
        }>
          <ui.Tooltip value="Stop side chat and its workers">
            <ui.IconButton icon="stop" label="Stop side response" variant="neutral" disabled={props.preparing} onClick={props.onStop} class="oc-side-send" />
          </ui.Tooltip>
        </Show>
      </div>
    </form>
  </>
}
