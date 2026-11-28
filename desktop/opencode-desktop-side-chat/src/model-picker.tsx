import type { Context } from "@opencode/plugin/gui"
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, onMount, Show } from "solid-js"
import type { modelOptions } from "./models"

type Props = {
  ui: Context["ui"]
  label: string
  current: string
  disabled: boolean
  loadOptions: () => Promise<ReturnType<typeof modelOptions> | undefined>
  onSelect: (value: string) => void
}

export function ModelPicker(props: Props) {
  const ui = props.ui
  const [open, setOpen] = createSignal(false)
  const listID = `oc-side-model-${createUniqueId()}`
  let wrapper: HTMLDivElement | undefined
  let trigger: HTMLButtonElement | undefined

  function close(restoreFocus = false) {
    setOpen(false)
    if (restoreFocus) trigger?.focus({ preventScroll: true })
  }

  createEffect(() => {
    if (!open()) return
    if (props.disabled) {
      close()
      return
    }
    const dismiss = (event: Event) => {
      if (wrapper && !event.composedPath().includes(wrapper)) close()
    }
    document.addEventListener("pointerdown", dismiss, true)
    document.addEventListener("focusin", dismiss, true)
    onCleanup(() => {
      document.removeEventListener("pointerdown", dismiss, true)
      document.removeEventListener("focusin", dismiss, true)
    })
  })

  function Options() {
    const [options, setOptions] = createSignal<ReturnType<typeof modelOptions> | null>()
    const [query, setQuery] = createSignal("")
    const [active, setActive] = createSignal(0)
    let search: HTMLInputElement | undefined
    onMount(() => {
      search?.focus({ preventScroll: true })
      // Keep loading inside the picker instead of suspending the desktop screen.
      void props.loadOptions().then(result => setOptions(result ?? null), () => setOptions(null))
    })

    const matches = createMemo(() => {
      const terms = query().toLowerCase().trim().split(/\s+/)
      return (options() ?? []).filter(option => {
        const text = `${option.title} ${option.group} ${option.value}`.toLowerCase()
        return terms.every(term => text.includes(term))
      })
    })

    function choose(value: string) {
      props.onSelect(value)
      close(true)
    }

    function keyDown(event: KeyboardEvent) {
      if (event.isComposing) return
      const { key } = event
      if (key !== "Escape" && key !== "Enter" && key !== "ArrowDown" && key !== "ArrowUp") return
      event.preventDefault()
      event.stopPropagation()

      const items = matches()
      if (key === "Escape") close(true)
      else if (key === "Enter") {
        const option = items[active()]
        if (option) choose(option.value)
      } else if (items.length) {
        const index = Math.max(0, Math.min(items.length - 1, active() + (key === "ArrowDown" ? 1 : -1)))
        setActive(index)
        document.getElementById(`${listID}-${index}`)?.scrollIntoView({ block: "nearest" })
      }
    }

    return <div class="oc-side-model-picker">
      <input ref={search} type="text" role="combobox" aria-label="Search side chat models" placeholder="Search models"
        aria-autocomplete="list" aria-controls={listID} aria-expanded="true"
        aria-activedescendant={matches()[active()] ? `${listID}-${active()}` : undefined}
        value={query()} on:keydown={keyDown} onInput={event => {
          setQuery(event.currentTarget.value)
          setActive(0)
          document.getElementById(listID)?.scrollTo(0, 0)
        }} />
      <div class="oc-side-model-options" id={listID} role="listbox" aria-label="Side chat models" tabIndex={-1}>
        <For each={matches()}>{(option, index) => <>
          <Show when={option.group !== matches()[index() - 1]?.group}>
            <div class="oc-side-suggestion-group" role="presentation">{option.group}</div>
          </Show>
          <button type="button" id={`${listID}-${index()}`} role="option" tabIndex={-1}
            aria-selected={option.value === props.current} classList={{ active: index() === active() }}
            onMouseDown={event => event.preventDefault()} onPointerMove={() => setActive(index())}
            onClick={() => choose(option.value)}>
            <span><span>{option.title}</span><small>{option.description}</small></span>
            <Show when={option.value === props.current}><ui.Icon name="check" size="small" /></Show>
          </button>
        </>}</For>
      </div>
      <Show when={!matches().length}>
        <p role="status">{options() === undefined ? "Loading models…" : options() ? "No matching models" : "Couldn’t load models"}</p>
      </Show>
    </div>
  }

  return <div class="oc-side-model" ref={wrapper}>
    <button ref={trigger} type="button" class="oc-side-model-trigger" disabled={props.disabled}
      aria-label={`Side chat model: ${props.label}`} aria-haspopup="listbox" aria-expanded={open()}
      aria-controls={open() ? listID : undefined}
      onClick={() => setOpen(!open())}>
      <span>{props.label}</span><ui.Icon name="chevron-down" size="small" />
    </button>
    <Show when={open()}><Options /></Show>
  </div>
}
