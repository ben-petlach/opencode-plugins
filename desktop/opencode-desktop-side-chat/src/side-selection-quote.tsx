import type { Context } from "@opencode/plugin/gui"
import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js"
import { Portal } from "solid-js/web"
import { MAX_QUOTE_LENGTH } from "./selection-text"

const controls = 'textarea,input,[contenteditable="true"],button,[role="toolbar"],.oc-side-message-actions'
const margin = 8

type QuoteAnchor = { rect: DOMRect; container: HTMLElement }
export type QuoteSelection = QuoteAnchor & { text: string }

function inControl(node: Node) {
  const element = node instanceof Element ? node : node.parentElement
  return !!element?.closest(controls)
}

export function readQuoteSelection(container: HTMLElement | undefined): QuoteSelection | undefined {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount || !selection.anchorNode || !selection.focusNode ||
      !container?.contains(selection.anchorNode) || !container.contains(selection.focusNode) ||
      inControl(selection.anchorNode) || inControl(selection.focusNode)) return
  const text = selection.toString()
  if (!text.trim()) return
  const rect = selection.getRangeAt(0).getBoundingClientRect()
  const bounds = container.getBoundingClientRect()
  if ((!rect.width && !rect.height) || rect.bottom <= bounds.top || rect.top >= bounds.bottom) return
  return { text, rect, container }
}

function visibleBounds(bounds: DOMRect) {
  return {
    left: Math.max(bounds.left, 0) + margin,
    right: Math.min(bounds.right, window.innerWidth) - margin,
    top: Math.max(bounds.top, 0) + margin,
    bottom: Math.min(bounds.bottom, window.innerHeight) - margin,
  }
}

function positionBySelection(rect: DOMRect, bounds: ReturnType<typeof visibleBounds>, width: number, height: number) {
  const above = rect.top - height - margin
  return {
    left: Math.max(bounds.left, Math.min(rect.left + (rect.width - width) / 2, bounds.right - width)),
    top: Math.max(bounds.top, Math.min(above >= bounds.top ? above : rect.bottom + margin, bounds.bottom - height)),
  }
}

export function QuoteEditor(props: {
  ui: Context["ui"]
  text: string
  comment?: string
  anchor?: QuoteAnchor
  addLabel?: string
  onSave: (comment: string) => boolean | void
  onClose: () => void
  onRemove?: () => void
}) {
  const ui = props.ui
  const [comment, setComment] = createSignal(props.comment ?? "")
  let element!: HTMLDivElement
  let input!: HTMLTextAreaElement

  function commit() {
    if (props.onSave(comment()) !== false) props.onClose()
  }

  onMount(() => {
    const anchor = props.anchor
    function place(bounds: DOMRect) {
      if (!anchor) return
      const available = visibleBounds(bounds)
      element.style.maxWidth = `${Math.max(0, available.right - available.left)}px`
      element.style.maxHeight = `${Math.max(0, available.bottom - available.top)}px`
      const position = positionBySelection(anchor.rect, available, element.offsetWidth, element.offsetHeight)
      element.style.left = `${position.left}px`
      element.style.top = `${position.top}px`
    }
    if (anchor) {
      const reposition = () => place(anchor.container.getBoundingClientRect())
      reposition()
      const observer = new ResizeObserver(reposition)
      observer.observe(anchor.container)
      window.addEventListener("resize", reposition)
      onCleanup(() => {
        observer.disconnect()
        window.removeEventListener("resize", reposition)
      })
    }

    // Let the message action menu finish returning focus before focusing its editor.
    const frame = requestAnimationFrame(() => {
      input.focus({ preventScroll: true })
      input.setSelectionRange(input.value.length, input.value.length)
    })
    const outside = (event: PointerEvent) => {
      if (!event.composedPath().includes(element)) props.onClose()
    }
    document.addEventListener("pointerdown", outside, true)
    onCleanup(() => {
      cancelAnimationFrame(frame)
      document.removeEventListener("pointerdown", outside, true)
    })
  })

  function keyDown(event: KeyboardEvent) {
    if (event.isComposing) return
    if (event.key !== "Escape" && !(event.key === "Enter" && !event.shiftKey && event.target === input)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === "Escape") props.onClose()
    else commit()
  }

  return <div ref={element} class="oc-side-quote-editor" classList={{ "oc-side-quote-editor-composer": !props.anchor }}
    data-floating-overlay="" data-prevent-autofocus=""
    role="dialog" aria-label={props.anchor ? "Add quote" : "Edit quote"} on:keydown={keyDown}>
    <div class="oc-side-quote-preview">{props.text}</div>
    <textarea ref={input} rows={2} placeholder="Add a comment (optional)…" aria-label="Quote comment"
      value={comment()} onInput={event => setComment(event.currentTarget.value)} />
    <footer class="oc-side-quote-actions">
      <Show when={props.onRemove}>
        <ui.Button type="button" variant="ghost" size="small" onClick={() => { props.onRemove?.(); props.onClose() }}>Remove</ui.Button>
      </Show>
      <ui.Button type="button" variant="ghost" size="small" onClick={props.onClose}>Cancel</ui.Button>
      <ui.Button type="button" variant="contrast" size="small" onClick={commit}>
        {props.anchor ? props.addLabel ?? "Add quote" : "Save"}
      </ui.Button>
    </footer>
  </div>
}

export function SideSelectionQuote(props: {
  ctx: Context
  container: () => HTMLElement | undefined
  quote?: QuoteSelection
  onOpenQuote: (quote?: QuoteSelection) => void
  onQuote: (text: string, comment: string) => void
}) {
  const ui = props.ctx.ui
  const [toolbar, setToolbar] = createSignal<HTMLDivElement>()
  let dismissed = false
  const [selected, setSelected] = createSignal<QuoteSelection>()
  const [position, setPosition] = createSignal<{ top: number; left: number }>()

  function syncSelection() {
    setSelected(dismissed || props.quote ? undefined : readQuoteSelection(props.container()))
  }

  onMount(() => {
    const container = props.container()
    const selectionChanged = () => {
      dismissed = false
      syncSelection()
    }
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && selected()) {
        dismissed = true
        setSelected(undefined)
      }
    }
    document.addEventListener("selectionchange", selectionChanged)
    document.addEventListener("mouseup", syncSelection)
    document.addEventListener("keyup", syncSelection)
    document.addEventListener("keydown", keyDown)
    window.addEventListener("resize", syncSelection)
    container?.addEventListener("scroll", syncSelection)
    syncSelection()
    onCleanup(() => {
      document.removeEventListener("selectionchange", selectionChanged)
      document.removeEventListener("mouseup", syncSelection)
      document.removeEventListener("keyup", syncSelection)
      document.removeEventListener("keydown", keyDown)
      window.removeEventListener("resize", syncSelection)
      container?.removeEventListener("scroll", syncSelection)
    })
  })

  createEffect(() => {
    const current = selected()
    const element = toolbar()
    if (!current || !element) {
      setPosition(undefined)
      return
    }
    const { rect, container } = current
    const bounds = container.getBoundingClientRect()
    setPosition(positionBySelection(rect, visibleBounds(bounds), element.offsetWidth, element.offsetHeight))
  })

  function handleQuote() {
    const current = readQuoteSelection(props.container())
    if (!current || current.text.length > MAX_QUOTE_LENGTH) return
    props.onOpenQuote(current)
    window.getSelection()?.removeAllRanges()
    setSelected(undefined)
  }

  // Desktop's side panel is a positioning container. Render outside it to use viewport coordinates.
  return <Portal><Show when={!props.quote && selected()}>{value => {
    const tooLong = () => value().text.length > MAX_QUOTE_LENGTH
    return (
      <div
        ref={element => { setToolbar(element); onCleanup(() => setToolbar(undefined)) }}
        class="oc-side-quote-toolbar"
        data-sidechat-quote-toolbar=""
        data-floating-overlay="" data-prevent-autofocus=""
        role="toolbar"
        aria-label="Quote selection"
        style={{ top: `${position()?.top ?? 0}px`, left: `${position()?.left ?? 0}px`, visibility: position() ? undefined : "hidden" }}
        onMouseDown={event => event.preventDefault()}
      >
        <ui.Tooltip value={tooLong() ? "Selection too long (max 20,000 characters)" : "Quote in side chat"}>
          <ui.Button type="button" size="small" variant="ghost" icon="outline-quote" disabled={tooLong()} onClick={handleQuote}>
            Quote
          </ui.Button>
        </ui.Tooltip>
      </div>
    )
  }}</Show>
    <Show when={props.quote} keyed>{value => (
      <QuoteEditor ui={ui} text={value.text} anchor={value}
        onSave={comment => props.onQuote(value.text, comment)} onClose={() => props.onOpenQuote()} />
    )}</Show>
  </Portal>
}
