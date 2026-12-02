# OpenCode Desktop session search

Open **Search session contents** with **Cmd+Shift+K** (Ctrl+Shift+K on Windows and Linux), the command palette, or the magnifying glass at the top right of the chat header in OpenCode Desktop 2.3.2. Open the dialog with no query to switch between recent sessions.

- Search local chat titles, workspace paths, user messages and attachments, assistant replies, and tool inputs and outputs. Reasoning is excluded.
- Type a partial phrase such as `sales outr`, paste a document or issue link, or search by ID. Similar spellings are labeled with `~`, and each match shows up to two excerpts.
- Use the filter chips to narrow your search. Tool outputs and archived sessions are on by default; subagents and Side Chats are off. **This workspace** is available from an open chat. Filter choices are remembered.
- Use **↑/↓** or **Ctrl+P/Ctrl+N** to navigate. **Enter** opens and focuses a chat; **Cmd/Ctrl+Enter** opens it in the background. **Esc** closes search.

## Local index

The plugin reads `~/.local/share/opencode/opencode.db` in read-only mode. It honors `OPENCODE_DB_PATH`, or uses `$XDG_DATA_HOME/opencode/opencode.db` when `XDG_DATA_HOME` is set. No search data is sent to another service.

On first use it builds a separate SQLite FTS5 cache, `opencode-session-search-index.sqlite`, in OpenCode Desktop’s Electron user-data directory. The cache contains searchable chat text and is refreshed incrementally while you search. Very large tool payloads are shortened, preserving their ends and as many links and identifiers as the excerpt budget allows. Large embedded binary blobs are removed. **Rebuild index** replaces the cache contents from the local source database.

## Install and build

Add this plugin’s absolute directory path to the `plugins` array in `~/.config/opencode/opencode.json`, then restart OpenCode Desktop. The prebuilt `dist/gui-experimental.cjs` is included.

From this directory, using Node 22.13+ with `node:sqlite`:

```sh
npm install
npm run typecheck
npm test
npm run build
```
