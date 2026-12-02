import type { Context, Persisted } from "@opencode/plugin/gui"
import { createEffect, createSignal, createUniqueId, For, onCleanup, onMount, Show, untrack } from "solid-js"
import { SessionSearch, type DialogResponse, type DialogResult, type FilterPreferences } from "./contract"

const filterChips: { key: keyof FilterPreferences; label: string }[] = [
  { key: "thisWorkspace", label: "This workspace" },
  { key: "includeTools", label: "Tool outputs" },
  { key: "includeArchived", label: "Archived" },
  { key: "includeSubagents", label: "Subagents" },
  { key: "includeSideChats", label: "Side chats" },
]
const sources = { title: "Title", user: "You", assistant: "Assistant", tool: "Tool" }

function Highlighted(props: { text: string; ranges: readonly (readonly [number, number])[] }) {
  return <>
    <For each={props.ranges}>{([start, end], index) => <>
      {props.text.slice(props.ranges[index() - 1]?.[1] ?? 0, start)}
      <mark>{props.text.slice(start, end)}</mark>
    </>}</For>
    {props.text.slice(props.ranges.at(-1)?.[1] ?? 0)}
  </>
}

function relativeTime(timestamp: number, locale: string) {
  if (!timestamp) return ""
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000))
  if (minutes < 1) return "Just now"
  if (minutes < 60) return `${minutes}m ago`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`
  if (minutes < 2880) return "Yesterday"
  const date = new Date(timestamp)
  return new Intl.DateTimeFormat(locale, {
    month: "short", day: "numeric", ...(date.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}),
  }).format(date)
}

export function SearchDialog(props: {
  ctx: Context
  command: string
  filters: Persisted<FilterPreferences, FilterPreferences>
  close: () => void
  onDispose: () => void
}) {
  const { ctx } = props
  const ui = ctx.ui
  const service = ctx.main(SessionSearch)
  const [query, setQuery] = createSignal("")
  const [response, setResponse] = createSignal<DialogResponse>()
  const [selected, setSelected] = createSignal(0)
  const [searching, setSearching] = createSignal(true)
  const [rebuilding, setRebuilding] = createSignal(false)
  const [error, setError] = createSignal("")
  const [revision, setRevision] = createSignal(0)
  const directory = () => ctx.sessions.current()?.directory
  const results = () => response()?.results ?? []
  const listId = `oc-session-search-${createUniqueId()}`
  const rowId = (index: number) => `${listId}-${index}`
  const hasQuery = () => !!query().trim()
  const indexing = () => rebuilding() || response()?.status.indexing
  const initialIndex = () => indexing() && !response()?.status.ready
  const backgroundKeys = () => ctx.keybinds.keys("mod+enter").join("+")
  const life = new AbortController()
  let input!: HTMLInputElement
  let list!: HTMLDivElement

  onCleanup(() => { life.abort(); props.onDispose() })
  onMount(() => {
    const frame = requestAnimationFrame(() => input.focus({ preventScroll: true }))
    onCleanup(() => cancelAnimationFrame(frame))
  })

  createEffect(() => {
    revision()
    const { thisWorkspace, ...filters } = props.filters.value
    const request = { query: query(), scopeDirectory: thisWorkspace ? directory() : undefined, ...filters }
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const call = { signal: abort.signal }
    setSearching(true)
    setError("")
    setSelected(0)
    if (list) list.scrollTop = 0

    function fail(reason: unknown) {
      if (abort.signal.aborted) return
      setError(reason instanceof Error ? reason.message : String(reason))
      setSearching(false)
      setRebuilding(false)
    }

    async function load() {
      try {
        const next = await service.search(request, call)
        if (abort.signal.aborted) return
        const selectedId = untrack(() => results()[selected()]?.sessionId)
        setResponse(next)
        setSelected(index => {
          const updated = next.results.findIndex(result => result.sessionId === selectedId)
          return updated >= 0 ? updated : Math.max(0, Math.min(index, next.results.length - 1))
        })
        setSearching(false)
        setRebuilding(false)
        setError(next.status.error ?? "")
        if (next.status.indexing) timer = setTimeout(poll, 180)
      } catch (reason) { fail(reason) }
    }

    async function poll() {
      try {
        const status = await service.status(call)
        if (abort.signal.aborted) return
        if (status.indexing) timer = setTimeout(poll, 180)
        else await load()
      } catch (reason) { fail(reason) }
    }

    timer = setTimeout(load, untrack(response) ? 75 : 0)
    onCleanup(() => { clearTimeout(timer); abort.abort() })
  })

  async function rebuild() {
    setRebuilding(true)
    setError("")
    try {
      await service.reindex({ signal: life.signal })
      if (!life.signal.aborted) setRevision(value => value + 1)
    } catch (reason) {
      if (life.signal.aborted) return
      setRebuilding(false)
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  function open(result: DialogResult | undefined, background = false) {
    if (!result || searching()) return
    const server = ctx.servers.list().map(id => ctx.servers.get(id)).find(server => server?.builtin)?.id ?? "sidecar"
    ctx.tabs.open({ server, id: result.sessionId }, { focus: !background })
    if (!background) props.close()
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return
    if (event.key === "Escape" || ctx.keybinds.matches(props.command, event)) {
      event.preventDefault()
      event.stopPropagation()
      props.close()
      return
    }
    if (event.target !== input) return
    const control = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    const direction = event.key === "ArrowDown" || (control && event.key.toLowerCase() === "n") ? 1
      : event.key === "ArrowUp" || (control && event.key.toLowerCase() === "p") ? -1 : 0
    if (direction && results().length) {
      event.preventDefault()
      event.stopPropagation()
      const index = (selected() + direction + results().length) % results().length
      setSelected(index)
      list.querySelector<HTMLElement>(`[data-result-index="${index}"]`)?.scrollIntoView({ block: "nearest" })
    } else if (event.key === "Enter") {
      event.preventDefault()
      event.stopPropagation()
      open(results()[selected()], event.metaKey || event.ctrlKey)
    }
  }

  function emptyHint() {
    const filters = props.filters.value
    if (filters.thisWorkspace && directory()) return "Turn off This workspace to search other folders."
    if (!filters.includeTools) return "Turn on Tool outputs to include links and data found by tools."
    if (!filters.includeSideChats || !filters.includeSubagents || !filters.includeArchived) {
      return "Try a shorter phrase or broaden the filters to include more chats."
    }
    return "Try a shorter phrase, a file path, or a link."
  }

  return <ui.Dialog title="Search sessions" size="x-large">
    <div class="oc-session-search" on:keydown={onKeyDown}>
      <div class="oc-session-search-input">
        <ui.Icon name="magnifying-glass" size="large" />
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-label="Search session contents"
          aria-autocomplete="list"
          aria-expanded={results().length > 0}
          aria-controls={listId}
          aria-activedescendant={results()[selected()] ? rowId(selected()) : undefined}
          placeholder="Search messages, files, and links…"
          value={query()}
          onInput={event => setQuery(event.currentTarget.value)}
          autocomplete="off"
          spellcheck={false}
        />
        <Show when={query()}>
          <button type="button" class="oc-session-search-clear" title="Clear search" aria-label="Clear search"
            onClick={() => { setQuery(""); input.focus() }}><ui.Icon name="close-small" size="small" /></button>
        </Show>
      </div>

      <div class="oc-session-search-filters" aria-label="Search filters">
        <For each={filterChips}>{chip => <Show when={chip.key !== "thisWorkspace" || directory()}>
          <button type="button" aria-pressed={props.filters.value[chip.key]} onClick={() =>
            props.filters.update(draft => { draft[chip.key] = !draft[chip.key] })}>{chip.label}</button>
        </Show>}</For>
      </div>

      <div class="oc-session-search-summary" role="status">
        <span>{hasQuery() ? "Matching sessions" : "Recent sessions"}</span>
        <span>
          <Show when={indexing()}>
            <span class="oc-session-search-spinner" aria-hidden="true" /> Indexing…
          </Show>
          <Show when={!indexing() && response()?.status.ready && !searching()}>
            {results().length}{results().length === 40 ? "+" : ""} {results().length === 1 ? "session" : "sessions"}
            <Show when={hasQuery()}> · {Math.round(response()?.elapsedMs ?? 0)} ms</Show>
          </Show>
        </span>
      </div>

      <div ref={list} class="oc-session-search-results" id={listId} role="listbox"
        aria-label={hasQuery() ? "Matching sessions" : "Recent sessions"} aria-busy={searching() || !!initialIndex()}>
        <For each={results()}>{(result, index) => <div
          id={rowId(index())} data-result-index={index()} class="oc-session-search-row"
          role="option" aria-selected={selected() === index()}
          onMouseDown={event => event.preventDefault()}
          onClick={event => open(result, event.metaKey || event.ctrlKey)}>
          <div class="oc-session-search-heading">
            <span class="oc-session-search-title" title={result.title}>
              <Highlighted text={result.title || "Untitled session"} ranges={result.titleHighlights} />
            </span>
            <Show when={result.isArchived}><span class="oc-session-search-badge">Archived</span></Show>
            <Show when={result.isSubagent}><span class="oc-session-search-badge">Subagent</span></Show>
            <Show when={result.isSideChat}><span class="oc-session-search-badge">Side chat</span></Show>
            <Show when={result.matchedViaFuzzy}>
              <span class="oc-session-search-badge oc-session-search-fuzzy" title="Matched a similar spelling">
                ~{result.fuzzyTerms[0] || "similar"}
              </span>
            </Show>
          </div>
          <div class="oc-session-search-meta">
            <Show when={result.directory}>
              <span title={result.directory}>{result.directory.split(/[\\/]/).filter(Boolean).at(-1) ?? result.directory}</span>
            </Show>
            <Show when={result.timeUpdated}>
              <time datetime={new Date(result.timeUpdated).toISOString()} title={new Date(result.timeUpdated).toLocaleString()}>
                {relativeTime(result.timeUpdated, ctx.locale.locale())}
              </time>
            </Show>
            <Show when={result.hitCount > 0}><span>{result.hitCount} {result.hitCount === 1 ? "hit" : "hits"}</span></Show>
          </div>
          <For each={result.snippets}>{snippet => <div class="oc-session-search-snippet">
            <span class="oc-session-search-source">{sources[snippet.source]}</span>
            <span><Highlighted text={snippet.text} ranges={snippet.highlights} /></span>
          </div>}</For>
        </div>}</For>
        <Show when={!results().length}>
          <div class="oc-session-search-empty" role="presentation">
            <strong>{error() ? "Couldn’t search local sessions"
              : initialIndex() ? "Indexing your sessions…"
                : searching() ? "Searching…" : hasQuery() ? "No matching sessions" : "No recent sessions"}</strong>
            <Show when={!searching() || initialIndex()}>
              <span title={error() || undefined}>{error() ? "Try Rebuild index to refresh the local cache."
                : initialIndex() ? "Results will appear as soon as the first build finishes." : emptyHint()}</span>
            </Show>
          </div>
        </Show>
      </div>
      <div class="oc-session-search-footer">
        <div class="oc-session-search-hints">
          <span><kbd>↑↓</kbd> Navigate</span>
          <span><kbd>↵</kbd> Open</span>
          <span><kbd>{backgroundKeys()}</kbd> Open in background</span>
          <span><kbd>Esc</kbd> Close</span>
        </div>
        <ui.Button variant="ghost-muted" size="small" onClick={rebuild} disabled={!!indexing()}>Rebuild index</ui.Button>
      </div>
    </div>
  </ui.Dialog>
}
