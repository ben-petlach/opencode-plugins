// Adapted from OpenCode PR #62169 by neriousy. See LICENSE.
import type { ModelRef, SessionMessageInfo } from "@opencode/client"
import {
  Command, Ipc, MenuItem, Panel, Plugin, Slot, Store, Style,
  type MountedSession, type PanelProps, type PanelTab,
} from "@opencode/plugin/gui"
import { Schema } from "effect"
import { batch, createEffect, createMemo, createSignal, For, getOwner, on, onCleanup, onMount, runWithOwner, Show } from "solid-js"
import { INLINE_BYTES, prepareFiles, type Upload } from "./attachments"
import { SideComposer } from "./composer"
import { SideMessage } from "./message"
import { ExecutionGroup } from "./execution"
import { WorkerCard } from "./worker-card"
import { loadWorkers, sideChatParent, stopSideChat, syncActive } from "./workers"
import { latestTurnError, timelineRows } from "./timeline"
import { conversationLines, legacyLines, shareText } from "./conversation"
import { readMainContextDelta, readMainSnapshot } from "./main-context"
import styles from "./panel.css?inline"
import { modelOptions, parseModelPreferences } from "./models"
import { installSelectionAction } from "./selection-action"
import { sideChatUsage } from "./usage"
import { composePromptWithQuotes, createDraftQuote, MAX_QUOTE_LENGTH, type DraftQuote } from "./selection-text"
import { SideSelectionQuote, type QuoteSelection } from "./side-selection-quote"
import { filterPrediction, FollowupsContract, hasAssistantReply, latestTurn, shouldAutoSuggest, withLegacyMessages, type FollowupsService } from "./followups"
import { installSideChatActivity } from "./activity"
import { ContextMention, mentionKey, mentionPayload, sessionMentions } from "./mentions"
import { hasRunningDescendant, markSeenIdle, observeWindowActive, sideTabStatus, type SideTabStatus } from "./unread"
import { buildTitlePrompt, deriveLocalTitle, fallbackLocalTitle, firstNamingPrompt, isPlaceholderTitle, parseGeneratedTitle, pickTitleModel, resolveSideChatTitle } from "./titles"

const ModelPreferences = Ipc.define({
  id: "opencode-desktop-side-chat.models",
  methods: { read: { output: Schema.String } },
})

const Model = Schema.Struct({ providerID: Schema.String, id: Schema.String, variant: Schema.optional(Schema.String) })
const LegacyTurn = Schema.Struct({ question: Schema.String, answer: Schema.String })
const SessionWatermark = Schema.Struct({
  lastID: Schema.optional(Schema.String),
  lastDigest: Schema.optional(Schema.String),
  compactionID: Schema.optional(Schema.String),
  incomplete: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})
const MainContextWatermark = Schema.Struct({
  main: SessionWatermark,
  agents: Schema.Record(Schema.String, SessionWatermark),
})
const Thread = Schema.Struct({
  turns: Schema.Array(LegacyTurn),
  draft: Schema.String,
  mentions: Schema.optional(Schema.Array(Schema.Union([Schema.String, ContextMention]))),
  quotes: Schema.optional(Schema.Array(Schema.Struct({
    id: Schema.String, text: Schema.String, comment: Schema.optional(Schema.String),
  }))),
  sessionID: Schema.optional(Schema.String),
  dismissedTurnID: Schema.optional(Schema.NullOr(Schema.String)),
  tabViewedIdle: Schema.optional(Schema.Number),
  model: Schema.optional(Model),
  contextWatermark: Schema.optional(MainContextWatermark),
  updates: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, afterID: Schema.optional(Schema.String), time: Schema.Number }))),
})

const Catalog = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
  active: Schema.String,
})

const reservedCommands = new Set(["sidechat", "btw", "btw-clear", "open-side-chat", "opencode-desktop-side-chat.open", "sidechat-new"])
const pageSize = 80
const mainContextKey = "desktop-side-chat-context"

const activityErrors = {
  sending: "Couldn’t send side message",
  sharing: "Couldn’t share side chat",
  updating: "Couldn’t update from main chat",
  stopping: "Couldn’t stop side chat",
}
type Activity = keyof typeof activityErrors

function modelKey(model: ModelRef | undefined) {
  return model ? `${model.providerID}/${model.id}` : ""
}

function canOpen(session: MountedSession | undefined): session is MountedSession {
  return !!session && !session.pending && !session.server.data.session.get(session.id)?.metadata?.desktopSideChatParent
}

async function readConversation(session: MountedSession, id: string, signal: AbortSignal) {
  const messages: SessionMessageInfo[] = []
  let cursor: string | undefined
  do {
    const page = await session.server.client.message.list({
      sessionID: id,
      limit: 100,
      ...(cursor ? { cursor } : { order: "asc" }),
    }, { signal })
    messages.push(...page.data)
    cursor = page.data.length === 100 ? page.cursor.next ?? undefined : undefined
  } while (cursor)
  return conversationLines(messages)
}

export default Plugin.define({
  main(ctx) {
    const { app } = require("electron")
    const { join } = require("node:path")
    const { DatabaseSync } = require("node:sqlite")
    // shortcut: OpenCode 2.3.2 exposes no model-preference API; read its store without writing it.
    ctx.provide(ModelPreferences, {
      read() {
        const db = new DatabaseSync(join(app.getPath("userData"), "drafts.sqlite"), { readOnly: true })
        try {
          const row = db.prepare("SELECT value FROM state WHERE name = ? AND key = ?")
            .get("opencode.global.dat", "model")
          return row?.value ?? "{}"
        } finally {
          db.close()
        }
      },
    })
  },
  stores: {
    thread: Store.session(Thread, { turns: [], draft: "" }),
    chats: Store.session(Catalog, { items: [{ id: "main", title: "Side chat 1" }], active: "main" }),
  },
  setup(ctx) {
    const followupsLive = ctx.use(FollowupsContract)
    const followups = () => {
      const live = followupsLive()
      return live.status === "active" ? live.value : undefined
    }
    const [visible, setVisible] = createSignal(document.visibilityState === "visible")
    const updateVisibility = () => setVisible(document.visibilityState === "visible")
    document.addEventListener("visibilitychange", updateVisibility)
    onCleanup(() => document.removeEventListener("visibilitychange", updateVisibility))
    const [windowActive, setWindowActive] = createSignal(false)
    onCleanup(observeWindowActive(document, window, setWindowActive))

    createEffect(() => {
      for (const id of ctx.servers.list()) {
        const server = ctx.servers.get(id)
        if (server?.connected) onCleanup(installSideChatActivity(server.data, server.client, error => report("Couldn’t load side chat activity", error)))
      }
    })
    const [activities, setActivities] = createSignal(new Map<string, Activity>())
    const [uploads, setUploads] = createSignal(new Map<string, Upload[]>())
    const tabs = new Map<string, PanelTab>()
    const titleAttempted = new Set<string>()
    const panelKey = (id: string) => `${ctx.id}:${id}`
    const editorID = (session: MountedSession, chatID: string) => `oc-side-editor-${session.id}-${chatID}`
    const owner = getOwner()!
    const catalogs = new Map<string, ReturnType<typeof ctx.stores.chats>>()
    const threads = new Map<string, ReturnType<typeof ctx.stores.thread>>()
    function catalogStore(session: MountedSession) {
      let saved = catalogs.get(session.key)
      if (!saved) {
        saved = runWithOwner(owner, () => ctx.stores.chats(session))!
        catalogs.set(session.key, saved)
      }
      return saved
    }
    function threadStore(session: MountedSession, chatID: string) {
      const key = `${session.key}:${chatID}`
      let saved = threads.get(key)
      if (!saved) {
        saved = runWithOwner(owner, () => chatID === "main" ? ctx.stores.thread(session)
          : ctx.storage.store(`thread.${chatID}`, { schema: Thread, initial: { turns: [], draft: "" }, scope: { session } }))!
        threads.set(key, saved)
      }
      return saved
    }

    function tabTitle(session: MountedSession, chatID: string, catalogTitle?: string): string {
      const id = threadStore(session, chatID).value?.sessionID
      const sessionTitle = id ? session.server.data.session.get(id)?.title : undefined
      const savedCatalogTitle = catalogTitle ?? catalogStore(session).value?.items.find(item => item.id === chatID)?.title
      return resolveSideChatTitle({ sessionTitle, catalogTitle: savedCatalogTitle, fallback: "Side chat" })
    }

    function tabStatus(session: MountedSession, chatID: string): SideTabStatus {
      const active = activities().get(`${session.key}:${chatID}`)
      if (active === "sending" || active === "stopping") return "working"
      const thread = threadStore(session, chatID).value
      const id = thread?.sessionID
      if (!id) return "idle"
      const data = session.server.data.session
      const info = data.get(id)
      const running = data.status(id) === "running" ||
        (data.pending.list(id)?.some(item => data.pending.status(id, item.id) === "starting") ?? false)
      const hasActiveWorkers = !running && hasRunningDescendant(data.list() ?? [], id, childID => data.status(childID) === "running")
      return sideTabStatus({ running, hasActiveWorkers, idle: info?.time.idle, viewed: info?.time.viewed, tabViewedIdle: thread.tabViewedIdle })
    }

    function openChat(session: MountedSession, chatID?: string) {
      const catalog = catalogStore(session)
      const id = chatID ?? catalog.value?.active ?? "main"
      ctx.layout.open(panelKey(id), session, { tab: "select" })
    }
    function newChat(session: MountedSession, quote?: DraftQuote) {
      const catalog = catalogStore(session)
      if (!catalog.ready()) {
        report("Side chats are loading", "Try the selection action again in a moment.")
        return
      }
      const id = crypto.randomUUID()
      catalog.update(current => {
        current.items.push({ id, title: `Side chat ${current.items.length + 1}` })
        current.active = id
      })
      if (quote) threadStore(session, id).update(current => { current.quotes = [quote] })
      openChat(session, id)
      return id
    }
    function focusComposer(session: MountedSession, chatID: string) {
      catalogStore(session).update(current => { current.active = chatID })
      let attempts = 0
      const focus = () => {
        if (ctx.signal.aborted || ctx.sessions.current()?.key !== session.key) return
        const editor = document.getElementById(editorID(session, chatID)) as HTMLTextAreaElement | null
        if (editor && !editor.disabled) editor.focus()
        else if (++attempts < 30) requestAnimationFrame(focus)
      }
      requestAnimationFrame(focus)
    }

    function report(title: string, error: unknown) {
      if (ctx.signal.aborted) return
      ctx.toast.show({
        variant: "error",
        title,
        description: error instanceof Error ? error.message : String(error),
      })
    }

    async function perform(key: string, activity: Activity, action: () => Promise<void>) {
      if (activities().has(key)) return
      setActivities(previous => new Map(previous).set(key, activity))
      try {
        await action()
      } catch (error) {
        report(activityErrors[activity], error)
      } finally {
        setActivities(previous => {
          const next = new Map(previous)
          next.delete(key)
          return next
        })
      }
    }

    function updateUploads(key: string, change: (files: Upload[]) => Upload[]) {
      setUploads(previous => {
        const next = new Map(previous)
        const files = change(next.get(key) ?? [])
        if (files.length) next.set(key, files)
        else next.delete(key)
        return next
      })
    }

    function SidePanel(props: { session: MountedSession; screen: PanelProps["screen"]; chatID: string }) {
      const session = props.session
      const server = session.server
      const client = server.client
      const data = server.data
      const ui = ctx.ui
      const chatID = props.chatID
      const key = `${session.key}:${chatID}`
      const saved = threadStore(session, chatID)
      const catalog = catalogStore(session)
      const catalogTitle = () => catalog.value?.items.find(item => item.id === chatID)?.title
      const location = () => session.location ?? { directory: session.directory }
      const sideID = createMemo(() => saved.value?.sessionID)
      const [syncError, setSyncError] = createSignal(false)
      const [refresh, setRefresh] = createSignal(0)
      const [lastSubmitted, setLastSubmitted] = createSignal(0)
      const [messages, setMessages] = createSignal<SessionMessageInfo[]>([])
      const [olderCursor, setOlderCursor] = createSignal<string>()
      const syncedMentions = new Set<string>()
      createEffect(on(messages, items => {
        for (const item of items) {
          if (item.type !== "user") continue
          for (const { id } of sessionMentions(item.text)) {
            if (syncedMentions.has(id) || data.session.get(id) || data.session.missing(id)) continue
            syncedMentions.add(id)
            void data.session.sync(id, { children: false }).catch(() => undefined)
          }
        }
      }))
      let titleRequest: AbortController | undefined
      onCleanup(() => titleRequest?.abort())
      let scroller: HTMLDivElement | undefined
      let transcript: HTMLDivElement | undefined
      let followOutput = true
      function scrollToLatest() {
        followOutput = true
        if (scroller) scroller.scrollTop = scroller.scrollHeight
      }
      onMount(() => {
        const observer = new ResizeObserver(() => {
          if (followOutput) scrollToLatest()
        })
        observer.observe(scroller!)
        observer.observe(transcript!)
        onCleanup(() => observer.disconnect())
      })

      const rows = createMemo(() => [
        ...legacyLines(saved.value?.turns ?? []).map(line => ({ type: "message" as const, id: line.id, line })),
        ...timelineRows(messages(), saved.value?.updates ?? [], sideID() && data.session.status(sideID()!) !== "running" ? data.session.get(sideID()!)?.outcome : undefined),
      ])
      const row = (id: string) => rows().find(item => item.id === id)!
      const [success, setSuccess] = createSignal<string>()
      let successTimer: ReturnType<typeof setTimeout> | undefined
      onCleanup(() => clearTimeout(successTimer))
      function succeeded(action: string) {
        setSuccess(action)
        clearTimeout(successTimer)
        successTimer = setTimeout(() => setSuccess(undefined), 2000)
      }
      const activity = () => activities().get(key)
      const side = () => {
        const id = sideID()
        return id ? data.session.get(id) : undefined
      }
      const lines = createMemo(() => [...legacyLines(saved.value?.turns ?? []), ...conversationLines(messages())])
      const permissions = () => {
        const id = sideID()
        return id ? data.session.permission.list(id) ?? [] : []
      }
      const forms = () => {
        const id = sideID()
        return id ? data.session.form.list(id, location()) ?? [] : []
      }
      const running = () => {
        const id = sideID()
        if (!id) return false
        return data.session.status(id) === "running" || (data.session.pending.list(id)?.some(item =>
          data.session.pending.status(id, item.id) === "starting",
        ) ?? false)
      }
      const [workerIDs, setWorkerIDs] = createSignal<string[]>([])
      const [workerRefresh, setWorkerRefresh] = createSignal(0)
      const workers = () => workerIDs().map(id => data.session.get(id)).filter(Boolean)
      const activeWorkers = () => workers().filter(worker => data.session.status(worker.id) === "running"
        || data.session.permission.list(worker.id)?.length || data.session.form.list(worker.id, worker.location)?.length)
      const working = () => running() || activeWorkers().length > 0
      const offWorkers = data.on("session.created", event => {
        if (event.data.parentID === sideID() || workerIDs().includes(event.data.parentID ?? "")) setWorkerRefresh(value => value + 1)
      })
      onCleanup(offWorkers)
      createEffect(on(() => `${sideID() ?? ""}:${workerRefresh()}:${rows().filter(row => row.type === "worker").map(row => row.id).join(",")}`, () => {
        const id = sideID()
        if (!id) return
        const controller = new AbortController()
        void loadWorkers(data, client, id, controller.signal)
          .then(ids => { setWorkerIDs(ids.slice(1)); return syncActive(data, client, ids, controller.signal) })
          .catch(error => { if (!controller.signal.aborted) report("Couldn’t load side chat workers", error) })
        onCleanup(() => controller.abort())
      }))
      const model = (): ModelRef | undefined => {
        const chosen = saved.value?.model ?? side()?.model
        if (chosen) return chosen
        const main = props.screen.composer.model()
        if (main) return { providerID: main.providerID, id: main.modelID, variant: main.variant }
        return data.session.get(session.id)?.model
      }
      const allModels = () => data.location.model.list(location()) ?? []
      const models = () => allModels().filter(item => item.enabled)
      const usage = createMemo(() => {
        const id = sideID()
        if (!id) return
        return sideChatUsage({
          session: side(), totalCost: data.session.cost(id), messages: messages(),
          models: allModels(), workerCount: workerIDs().length,
        })
      })
      const selectedModel = () => {
        const key = modelKey(model())
        return models().find(item => modelKey(item) === key)
      }
      const providerName = (id: string) =>
        data.location.provider.list(location())?.find(provider => provider.id === id)?.name ?? id
      const modelLabel = () => {
        const current = model()
        return current ? `${providerName(current.providerID)} / ${selectedModel()?.name ?? current.id}` : "Choose model"
      }
      const commands = () => (data.location.command.list(location()) ?? []).filter(item => !reservedCommands.has(item.name.toLowerCase()))
      const composerCommands = () => {
        const list = commands()
        return followups() && !list.some(command => command.name.toLowerCase() === "suggest-next")
          ? [...list, { name: "suggest-next", description: "Suggest next prompts" }]
          : list
      }
      const draftUploads = () => uploads().get(key) ?? []
      const newestError = () => running() ? undefined : latestTurnError(messages())

      createEffect(() => {
        const ref = location()
        void Promise.all([
          data.location.model.sync(ref),
          data.location.provider.sync(ref),
          data.location.command.sync(ref),
        ]).catch(error => report("Couldn’t load side chat controls", error))
      })

      createEffect(() => {
        refresh()
        const id = sideID()
        if (!id) return
        const ref = location()
        void Promise.all([
          data.session.sync(id, { children: false }),
          data.session.pending.sync(id),
          data.session.permission.sync(id),
          data.session.form.sync(id, ref),
        ]).then(() => {
          if (sideID() !== id) return
          if (data.session.missing(id)) {
            saved.update(thread => { delete thread.sessionID })
            report("Side session is unavailable", "The next message will start a new side session.")
          }
          setSyncError(false)
        }).catch(error => {
          if (sideID() !== id) return
          setSyncError(true)
          report("Couldn’t load side chat", error)
        })
      })

      createEffect(on(sideID, () => {
        titleRequest?.abort()
        setMessages([])
        setOlderCursor(undefined)
      }))

      const scopeKey = createMemo(() => {
        const id = sideID()
        return id ? `${server.id}\n${id}` : undefined
      })
      const panelActive = createMemo(() => ctx.sessions.current()?.visit === session.visit &&
        ctx.layout.state(panelKey(chatID), session) === "visible")
      const panelVisible = createMemo(() => visible() && panelActive())
      const quoteScope = createMemo(() => panelActive() ? sideID() ?? chatID : undefined)
      const [pendingQuote, setPendingQuote] = createSignal<QuoteSelection>()
      const [editingQuoteID, setEditingQuoteID] = createSignal<string>()
      createEffect(on(quoteScope, () => {
        setPendingQuote(undefined)
        setEditingQuoteID(undefined)
      }, { defer: true }))
      const viewedIdle = createMemo(() => windowActive() && panelVisible() && saved.ready() && !working()
        ? side()?.time.idle : undefined)
      createEffect(() => {
        const idle = viewedIdle()
        if (idle !== undefined && idle > (saved.value?.tabViewedIdle ?? -1)) {
          saved.update(thread => { thread.tabViewedIdle = markSeenIdle(thread.tabViewedIdle, idle) })
        }
      })
      createEffect(() => {
        const idle = viewedIdle()
        const id = sideID()
        if (id && idle !== undefined && idle > (side()?.time.viewed ?? -1)) {
          void client.session.view({ sessionID: id, idle }).catch(() => undefined)
        }
      })
      const followupsReady = createMemo(() => !!followups()?.enabled() && !!sideID() && saved.ready() &&
        server.connected && !syncError() && !activity() && !working() && !permissions().length && !forms().length)
      const activeScope = createMemo(() => followupsReady() && panelVisible() ? scopeKey() : undefined)
      const currentTurn = createMemo(() => latestTurn(messages()))
      const draft = () => saved.value?.draft ?? ""
      const prediction = createMemo(() => {
        const service = followups()
        const scope = activeScope()
        const turn = currentTurn()
        if (service && scope && turn && saved.value?.dismissedTurnID !== turn.id && !draft().startsWith("!")) {
          return service.get(scope, turn.id)
        }
      })
      const matchingPrediction = createMemo(() => {
        const service = followups()
        if (service) return filterPrediction(prediction(), draft(), (choice, value) => service.matchesDraft(choice, value))
      })
      const autoTurnID = createMemo(() => {
        const turn = currentTurn()
        if (turn && saved.value?.dismissedTurnID !== turn.id && shouldAutoSuggest(messages())) return turn.id
      })

      function requestFollowups(service: FollowupsService, scope: string, turnID: string, force = false) {
        service.request({
          scopeKey: scope,
          turnID,
          messages: withLegacyMessages(saved.value?.turns ?? [], messages()),
          generate: (prompt, model, signal) => client.experimental.generate.text({ prompt, model }, { signal }),
          eligible: () => followups() === service && activeScope() === scope && currentTurn()?.id === turnID,
          force,
        })
      }

      createEffect(on([followups, activeScope], ([service, scope]) => {
        if (service && scope) onCleanup(() => service.cancel(scope))
      }))
      createEffect(on([followups, activeScope, autoTurnID], ([service, scope, turnID]) => {
        if (service && scope && turnID) requestFollowups(service, scope, turnID)
      }))

      function focusDraftEnd() {
        queueMicrotask(() => {
          if (ctx.sessions.current()?.visit !== session.visit) return
          const editor = document.getElementById(editorID(session, chatID)) as HTMLTextAreaElement | null
          if (!editor) return
          editor.focus()
          editor.setSelectionRange(editor.value.length, editor.value.length)
        })
      }

      function acceptFollowup(text: string) {
        const options = matchingPrediction()
        if (draft() !== "" || !options || (options.primary !== text && !options.choices.includes(text))) return
        saved.update(thread => { if (thread.draft === "") thread.draft = text })
        focusDraftEnd()
      }

      function dismissFollowups() {
        const scope = activeScope()
        const turn = currentTurn()
        if (!scope || !turn) return
        saved.update(thread => { thread.dismissedTurnID = turn.id })
        followups()?.cancel(scope)
      }

      function openMessageQuote(text: string, rect: DOMRect) {
        if (text.length > MAX_QUOTE_LENGTH) {
          report("Selection too long", "Select up to 20,000 characters.")
          return
        }
        if (scroller && text.trim()) setPendingQuote({ text, rect, container: scroller })
      }

      function preserveQuoteScroll() {
        // Chip layout changes resize the transcript. Follow only if it is already at the bottom.
        if (scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 1) followOutput = false
      }

      function addQuote(text: string, comment: string) {
        const quote = createDraftQuote(text, comment)
        if (!quote) return
        preserveQuoteScroll()
        saved.update(thread => {
          thread.quotes = [...(thread.quotes ?? []), quote]
        })
        focusDraftEnd()
      }

      function updateQuote(id: string, comment: string) {
        preserveQuoteScroll()
        saved.update(thread => {
          const quote = thread.quotes?.find(item => item.id === id)
          if (quote) quote.comment = comment.trim() || undefined
        })
      }

      function removeQuote(id: string) {
        preserveQuoteScroll()
        saved.update(thread => { thread.quotes = thread.quotes?.filter(item => item.id !== id) })
        if (editingQuoteID() === id) setEditingQuoteID(undefined)
      }

      createEffect(() => {
        const id = sideID()
        const isRunning = running()
        side()?.time.idle
        lastSubmitted()
        refresh()
        if (!id) return
        const sessionID = id
        const controller = new AbortController()
        const signal = controller.signal
        let loading = false
        async function refreshMessages() {
          if (loading) return
          loading = true
          try {
            const page = await client.message.list({ sessionID, limit: pageSize, order: "desc" }, { signal })
            if (signal.aborted) return
            const latest = page.data.toReversed()
            setMessages(previous => {
              if (!previous.length && latest.length === pageSize) setOlderCursor(page.cursor.next ?? undefined)
              const first = latest[0]?.id
              const prefix = first ? previous.findIndex(item => item.id === first) : -1
              return prefix > 0 ? [...previous.slice(0, prefix), ...latest] : latest
            })
          } catch (error) {
            if (!signal.aborted) report("Couldn’t fetch side messages", error)
          } finally {
            loading = false
          }
        }
        void refreshMessages()
        const timer = isRunning ? window.setInterval(() => void refreshMessages(), 500) : undefined
        onCleanup(() => {
          window.clearInterval(timer)
          controller.abort()
        })
      })

      function saveCatalogTitle(title: string) {
        if (catalogTitle() === title) return
        catalog.update(current => {
          const entry = current.items.find(item => item.id === chatID)
          if (entry) entry.title = title
        })
      }

      createEffect(() => {
        const serverTitle = side()?.title?.trim()
        if (serverTitle && !isPlaceholderTitle(serverTitle)) saveCatalogTitle(serverTitle)
      })

      createEffect(() => {
        const id = sideID()
        const active = activity()
        if (!id || !saved.ready() || !server.connected || working() || syncError() ||
            active === "sending" || active === "stopping" ||
            !isPlaceholderTitle(side()?.title) || !isPlaceholderTitle(catalogTitle())) return
        const key = `${server.id}\n${id}`
        if (titleAttempted.has(key)) return
        const source = firstNamingPrompt(messages(), saved.value?.turns)
        if (!source) return
        titleAttempted.add(key)
        const controller = new AbortController()
        titleRequest = controller
        const signal = AbortSignal.any([controller.signal, ctx.signal, AbortSignal.timeout(15_000)])
        const stillUntitled = () => !signal.aborted && sideID() === id &&
          isPlaceholderTitle(data.session.get(id)?.title) && isPlaceholderTitle(catalogTitle())
        void (async () => {
          const current = await client.session.get({ sessionID: id }, { signal })
          if (!stillUntitled()) return
          const serverTitle = current.title?.trim()
          if (serverTitle && !isPlaceholderTitle(serverTitle)) {
            saveCatalogTitle(serverTitle)
            return
          }
          let title = deriveLocalTitle(source)
          let usedLLM = false
          if (!title) {
            const cheapModel = pickTitleModel(models(), current.model ?? model())
            if (cheapModel) {
              usedLLM = true
              const result = await client.experimental.generate.text({ prompt: buildTitlePrompt(source), model: cheapModel }, { signal })
                .catch(() => undefined)
              title = result && parseGeneratedTitle(result.text)
            }
            title ??= fallbackLocalTitle(source)
          }
          if (!title || !stillUntitled()) return
          if (usedLLM) {
            const latest = await client.session.get({ sessionID: id }, { signal })
            if (!stillUntitled()) return
            const latestTitle = latest.title?.trim()
            if (latestTitle && !isPlaceholderTitle(latestTitle)) {
              saveCatalogTitle(latestTitle)
              return
            }
          }
          await client.session.update({ sessionID: id, title }, { signal }).catch(() => undefined)
          if (!signal.aborted && sideID() === id && isPlaceholderTitle(catalogTitle())) {
            const latest = data.session.get(id)?.title?.trim()
            saveCatalogTitle(latest && !isPlaceholderTitle(latest) ? latest : title)
          }
        })().catch(() => undefined).finally(() => {
          if (titleRequest === controller) titleRequest = undefined
        })
      })

      async function loadModelOptions() {
        try {
          const preferences = parseModelPreferences(await ctx.main(ModelPreferences).read({ signal: ctx.signal }))
          return modelOptions(models(), preferences, providerName)
        } catch (error) {
          report("Couldn’t load main chat model shortlist", error)
        }
      }

      function chooseModel(key: string) {
        const selected = models().find(item => modelKey(item) === key)
        if (!selected || key === modelKey(model()) || running() || activity()) return
        saved.update(thread => {
          thread.model = { id: selected.id, providerID: selected.providerID }
        })
      }

      function chooseVariant(variant: string) {
        const current = model()
        if (!current || running() || activity()) return
        if (variant && !selectedModel()?.variants?.some(item => item.id === variant)) return
        saved.update(thread => { thread.model = { ...current, variant: variant || undefined } })
      }

      function addUploads(files: readonly File[]) {
        const accepted = files.filter(file => file.size <= INLINE_BYTES)
        if (accepted.length < files.length) report("Attachment too large", "Choose files up to 20 MB each.")
        updateUploads(key, previous => [
          ...previous,
          ...accepted.map(file => ({ id: crypto.randomUUID(), file })),
        ])
      }

      async function saveMainSnapshot(
        id: string,
        context: Awaited<ReturnType<typeof readMainSnapshot>>["context"],
        signal: AbortSignal,
      ) {
        await client.experimental.session.instructions.entry.put({
          sessionID: id,
          key: mainContextKey,
          value: context,
        }, { signal })
      }

      async function ensureSideSession(thread: typeof Thread.Type, model: ModelRef, signal: AbortSignal) {
        if (thread.sessionID) {
          const existing = await client.session.get({ sessionID: thread.sessionID }, { signal })
          if (existing.agent === "plan") await client.session.switchAgent({ sessionID: thread.sessionID, agent: "build" }, { signal })
          return thread.sessionID
        }
        const { context, watermark } = await readMainSnapshot(client, session.id, thread.turns, signal)
        const created = await client.session.create({
          location: location(),
          model,
          agent: "build",
          metadata: { desktopSideChatParent: session.id, desktopSideChatID: chatID },
        }, { signal })
        data.session.remember(created)
        try {
          await client.session.update({ sessionID: created.id, archived: true }, { signal })
          await saveMainSnapshot(created.id, context, signal)
        } catch (error) {
          await client.session.remove({ sessionID: created.id }, { signal: AbortSignal.timeout(5_000) })
            .catch(() => undefined)
          throw error
        }
        saved.update(current => {
          current.sessionID = created.id
          current.model = model
          current.contextWatermark = watermark
        })
        return created.id
      }

      function updateFromMain() {
        const thread = saved.value
        const id = thread?.sessionID
        if (!id || running() || syncError() || !canOpen(session)) return
        void perform(key, "updating", async () => {
          const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(60_000)])
          const delta = await readMainContextDelta(client, session.id, thread.contextWatermark, signal)
          if (!delta.changed || !delta.text) {
            if (!thread.contextWatermark) saved.update(current => { current.contextWatermark = delta.watermark })
            ctx.toast.show({ title: "Already up to date", description: "No new main chat activity since the last sync." })
            return
          }
          await client.session.synthetic({
            sessionID: id,
            text: delta.text,
            description: "Main chat context updated",
            metadata: { desktopSideChatUpdate: true },
            resume: false,
          }, { signal })
          saved.update(current => {
            current.contextWatermark = delta.watermark
            current.updates = [...(current.updates ?? []), { id: crypto.randomUUID(), afterID: messages().at(-1)?.id, time: Date.now() }]
          })
          succeeded("updating")
        })
      }

      function send() {
        const thread = saved.value
        const attached = draftUploads()
        const text = thread?.draft.trim() ?? ""
        if (!thread || !canOpen(session)) return
        if (text.toLowerCase() === "/suggest-next") {
          const service = followups()
          if (service) {
            const scope = activeScope()
            const turn = currentTurn()
            batch(() => {
              saved.update(current => { if (current.draft === thread.draft) current.draft = "" })
              if (!scope) {
                ctx.toast.show({ title: "Suggestions unavailable", description: "Wait for the reply to finish, then try again." })
              } else if (!turn || !hasAssistantReply(messages())) {
                ctx.toast.show({ title: "No assistant messages in loaded conversation" })
              } else {
                if (thread.dismissedTurnID === turn.id) saved.update(current => { current.dismissedTurnID = null })
                requestFollowups(service, scope, turn.id, true)
              }
            })
            return
          }
        }
        if (running() || syncError() || !(text || thread.mentions?.length || thread.quotes?.length || attached.length)) return

        const slash = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text)
        if (slash && reservedCommands.has(slash[1].toLowerCase())) {
          report("Side chat is already open", "Continue this conversation here.")
          return
        }
        if (slash && !commands().some(command => command.name === slash[1])) {
          report("Command unavailable in side chat", `/${slash[1]} is not a session command here.`)
          return
        }
        if (text.startsWith("!") && (!text.slice(1).trim() || attached.length || thread.mentions?.length || thread.quotes?.length)) {
          report("Shell command unavailable", "Enter a command without attachments.")
          return
        }
        const selected = model()
        const modalities = selectedModel()?.capabilities.input ?? []

        void perform(key, "sending", async () => {
          scrollToLatest()
          const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(120_000)])
          const body = composePromptWithQuotes(slash ? slash[2] ?? "" : text, thread.quotes ?? [])
          const sentQuotes = new Set((thread.quotes ?? []).map(item => item.id))
          const context = mentionPayload(body, thread.mentions ?? [])
          const files = await prepareFiles(session, context.files, attached, modalities, signal)
          const fallback = selected ? undefined : (await client.model.default({ location: location() }, { signal })).data
          const effectiveModel = selected ?? (fallback && { providerID: fallback.providerID, id: fallback.id })
          if (!effectiveModel) throw new Error("Choose an available side chat model.")
          const id = await ensureSideSession(thread, effectiveModel, signal)
          const previousIdle = data.session.get(id)?.time.idle ?? 0
          const sideModel = data.session.get(id)?.model
          if (modelKey(sideModel) !== modelKey(effectiveModel) || sideModel?.variant !== effectiveModel.variant) {
            await client.session.switchModel({ sessionID: id, model: effectiveModel }, { signal })
          }

          if (text.startsWith("!")) {
            if (files.length) throw new Error("Shell commands cannot include attachments.")
            await client.session.shell({ sessionID: id, command: text.slice(1).trim() }, { signal })
          } else if (slash) {
            await client.session.command({ sessionID: id, name: slash[1], text: context.text, files, agents: context.agents, skills: context.skills }, { signal })
          } else {
            await data.session.prompt({ sessionID: id, text: context.text, files, agents: context.agents, skills: context.skills })
          }
          await client.session.update({ sessionID: id, archived: true }, { signal }).catch(() => undefined)
          const sent = new Set(attached.map(file => file.id))
          updateUploads(key, remaining => remaining.filter(file => !sent.has(file.id)))
          saved.update(current => {
            if (current.draft === thread.draft) current.draft = ""
            const sentMentions = new Set((thread.mentions ?? []).map(mentionKey))
            current.mentions = current.mentions?.filter(item => !sentMentions.has(mentionKey(item)))
            current.quotes = current.quotes?.filter(item => !sentQuotes.has(item.id))
            current.tabViewedIdle = markSeenIdle(current.tabViewedIdle, previousIdle)
          })
          setLastSubmitted(Date.now())
        })
      }

      function share() {
        const id = sideID()
        const legacy = legacyLines(saved.value?.turns ?? [])
        if (!id && !legacy.length) return

        void perform(key, "sharing", async () => {
          const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(60_000)])
          const snapshot = id ? [...legacy, ...await readConversation(session, id, signal)] : legacy
          if (snapshot.length === 0) return
          if (ctx.sessions.current()?.visit !== session.visit) {
            report("Main chat changed", "Return to the original main chat and share again.")
            return
          }
          const composer = props.screen.composer
          if (!composer.quotable()) {
            report("Main draft unavailable", "Exit shell mode before adding the side chat.")
            return
          }
          composer.insert(`${composer.text().trim() ? "\n\n" : ""}${shareText(snapshot)}\n\n`)
          composer.focus()
          succeeded("sharing")
        })
      }

      const reply = (requestID: string, decision: "once" | "reject") => {
        const id = sideID()
        if (id) void data.session.permission.reply({ sessionID: id, requestID, decision })
          .catch(error => report("Couldn’t answer permission request", error))
      }

      const skip = (formID: string) => {
        const id = sideID()
        if (id) void data.session.form.cancel({ sessionID: id, formID }, location())
          .catch(error => report("Couldn’t skip the question", error))
      }

      const stop = () => {
        const id = sideID()
        if (!id || activity()) return
        void perform(key, "stopping", async () => {
          await stopSideChat(data, client, id, AbortSignal.any([ctx.signal, AbortSignal.timeout(60_000)]))
          setRefresh(value => value + 1)
        })
      }

      async function loadEarlier() {
        const id = sideID()
        const cursor = olderCursor()
        if (!id || !cursor) return
        try {
          const page = await client.message.list({ sessionID: id, limit: pageSize, cursor }, { signal: ctx.signal })
          if (sideID() !== id || olderCursor() !== cursor) return
          setMessages(previous => [...page.data.toReversed(), ...previous])
          setOlderCursor(page.data.length === pageSize ? page.cursor.next ?? undefined : undefined)
        } catch (error) {
          report("Couldn’t load earlier messages", error)
        }
      }

      function openUsageDetails(info: NonNullable<ReturnType<typeof sideChatUsage>>) {
        ctx.dialogs.open(() => <ui.Dialog title="Side chat usage"><dl class="oc-side-details">
          <For each={info.detailRows}>{row => <><dt>{row[0]}</dt><dd>{row[1]}</dd></>}</For>
        </dl></ui.Dialog>)
      }

      return (
        <section class="oc-side-chat" aria-label="Side chat">
          <header class="oc-side-header oc-side-header-compact">
            <ui.Menu label="Side chats" icon="speech-bubble" placement="bottom-start" items={[
              ...(catalog.value?.items ?? []).map(item => {
                const name = tabTitle(session, item.id, item.title)
                const status = tabStatus(session, item.id)
                return {
                  label: status === "working" ? `${name} · Working` : status === "unread" ? `● ${name}` : name,
                  onSelect: () => openChat(session, item.id),
                }
              }),
              { type: "separator" },
              { label: "New side chat", icon: "plus", onSelect: () => newChat(session) },
            ]} />
            <ui.Tooltip value="New side chat"><ui.IconButton label="New side chat" icon="plus" size="small" onClick={() => newChat(session)} /></ui.Tooltip>
            <span class="oc-side-header-spacer" />
            <Show when={usage()}>{info => (
              <ui.Tooltip placement="bottom" value={
                <div class="oc-side-usage-tooltip">
                  <For each={info().tooltipRows}>{row => <div class="oc-side-usage-row"><span>{row[0]}</span><span>{row[1]}</span></div>}</For>
                  <div class="oc-side-usage-note">Included in main chat total</div>
                </div>
              }>
                <button type="button" class="oc-side-usage" aria-label={info().ariaLabel} onClick={() => openUsageDetails(info())}>
                  {info().label}
                </button>
              </ui.Tooltip>
            )}</Show>
            <ui.Tooltip value={success() === "updating" ? "Main chat context updated" : "Update from main"}>
              <ui.IconButton icon={success() === "updating" ? "check" : "refresh"} label="Update from main" size="small"
                busy={activity() === "updating"} disabled={!sideID() || syncError() || !!activity() || running()} onClick={updateFromMain} />
            </ui.Tooltip>
            <ui.Tooltip value={success() === "sharing" ? "Added to main draft" : "Add side chat to main draft"}>
              <ui.IconButton icon={success() === "sharing" ? "check" : "outline-share"} label="Share with agent" size="small"
                busy={activity() === "sharing"} disabled={!lines().length || !!activity() || running() || !props.screen.composer.quotable()} onClick={share} />
            </ui.Tooltip>
          </header>
          <div class="oc-side-transcript" ref={scroller} aria-label="Side chat transcript" onScroll={() => {
            if (scroller) followOutput = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160
          }}>
            <div ref={transcript}>
              <Show when={olderCursor()}>
                <ui.Button type="button" variant="ghost" size="small" onClick={() => void loadEarlier()}>Load earlier messages</ui.Button>
              </Show>
              <Show when={syncError()}>
                <ui.Button type="button" variant="neutral" size="small" onClick={() => setRefresh(n => n + 1)}>Retry loading side chat</ui.Button>
              </Show>
              <Show when={saved.ready()} fallback={<p role="status">Loading side chat…</p>}>
                <For each={rows().map(item => item.id)}>{id => <>
                  <Show when={row(id).type === "execution" ? row(id) as Extract<ReturnType<typeof rows>[number], { type: "execution" }> : undefined}>{item =>
                    <ExecutionGroup ctx={ctx} entries={item().entries} />
                  }</Show>
                  <Show when={row(id).type === "worker" ? row(id) as Extract<ReturnType<typeof rows>[number], { type: "worker" }> : undefined}>{item =>
                    <WorkerCard ctx={ctx} session={session} worker={item().worker} workers={workers()} disabled={activity() === "stopping"}
                      modelName={(provider, modelID) => models().find(model => model.providerID === provider && model.id === modelID)?.name ?? modelID} />
                  }</Show>
                  <Show when={row(id).type === "update" ? row(id) as Extract<ReturnType<typeof rows>[number], { type: "update" }> : undefined}>{item =>
                    <div class="oc-side-context-update" role="note"><ui.Icon name="refresh" size="small" />
                      <span>Main chat context updated</span><time dateTime={new Date(item().update.time).toISOString()}>{new Date(item().update.time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>
                    </div>
                  }</Show>
                  <Show when={row(id).type === "message" ? row(id) as Extract<ReturnType<typeof rows>[number], { type: "message" }> : undefined}>{item =>
                    <SideMessage ctx={ctx} line={item().line} messages={messages()}
                      modelName={(provider, modelID) => models().find(model => model.providerID === provider && model.id === modelID)?.name ?? modelID}
                      sessionTitle={id => data.session.get(id)?.title}
                      openSession={id => ctx.tabs.open({ server: server.id, id }, { focus: true })}
                      quote={openMessageQuote} />
                  }</Show>
                </>}</For>
                <Show when={activity() === "sending" || activity() === "stopping" || running()}>
                  <p class="oc-side-status" role="status"><ui.Loader /> {activity() === "stopping" ? "Stopping…" : activity() === "sending" ? "Sending…" : "Working…"}</p>
                </Show>
                <Show when={newestError()}>{error => <p class="oc-side-error" role="alert">{error()}</p>}</Show>
              </Show>
            </div>
          </div>
          <Show when={quoteScope()} keyed>
            {_scope => <SideSelectionQuote ctx={ctx} container={() => scroller}
              quote={pendingQuote()} onOpenQuote={setPendingQuote} onQuote={addQuote} />}
          </Show>
          <For each={permissions()}>{request => (
            <div class="oc-side-request">
              <p>Allow <b>{request.action}</b>?</p>
              <p class="oc-side-request-detail">{request.resources.join(", ")}</p>
              <div>
                <ui.Button type="button" size="small" variant="neutral" onClick={() => reply(request.id, "reject")}>Reject</ui.Button>
                <ui.Button type="button" size="small" variant="contrast" onClick={() => reply(request.id, "once")}>Allow once</ui.Button>
              </div>
            </div>
          )}</For>
          <For each={forms()}>{form => (
            <div class="oc-side-request">
              <p>{form.title}</p>
              <div>
                <ui.Button type="button" size="small" variant="neutral" onClick={() => skip(form.id)}>Skip</ui.Button>
                <ui.Button type="button" size="small" variant="contrast"
                  onClick={() => ctx.tabs.open({ server: server.id, id: form.sessionID }, { focus: true })}>Open form in session</ui.Button>
              </div>
            </div>
          )}</For>
          <Show when={activeWorkers().length}>
            <div class="oc-side-worker-status" role="status">
              <span>{activeWorkers().length} background {activeWorkers().length === 1 ? "worker" : "workers"} active</span>
              <ui.Button type="button" variant="ghost" size="small"
                onClick={() => ctx.tabs.open({ server: server.id, id: activeWorkers()[0].id }, { focus: true })}>View worker</ui.Button>
            </div>
          </Show>
          <SideComposer
            ctx={ctx}
            session={session}
            editorID={editorID(session, chatID)}
            draft={draft()}
            mentions={saved.value?.mentions ?? []}
            quotes={saved.value?.quotes ?? []}
            editingQuoteID={editingQuoteID()}
            uploads={draftUploads()}
            modelLabel={modelLabel()}
            modelValue={modelKey(model())}
            model={selectedModel()}
            variantLabel={model()?.variant ?? "Default"}
            loadModelOptions={loadModelOptions}
            commands={composerCommands()}
            disabled={!saved.ready() || syncError() || !!activity()}
            preparing={activity() === "sending" || activity() === "stopping"}
            running={working() || activity() === "stopping"}
            followupPrimary={matchingPrediction()?.primary}
            followupChoices={matchingPrediction()?.choices}
            followupAcceptKeys={followups()?.acceptKeybind()}
            onAcceptFollowup={acceptFollowup}
            onDismissFollowups={dismissFollowups}
            onDraft={value => saved.update(thread => { thread.draft = value })}
            onMention={mention => saved.update(thread => {
              if (!thread.mentions?.some(item => mentionKey(item) === mentionKey(mention))) thread.mentions = [...(thread.mentions ?? []), mention]
            })}
            onRemoveMention={key => saved.update(thread => { thread.mentions = thread.mentions?.filter(item => mentionKey(item) !== key) })}
            onEditQuote={id => setEditingQuoteID(id)}
            onUpdateQuote={updateQuote}
            onRemoveQuote={removeQuote}
            onUpload={addUploads}
            onRemoveUpload={id => updateUploads(key, files => files.filter(file => file.id !== id))}
            onModel={chooseModel}
            onVariant={chooseVariant}
            onSend={send}
            onStop={stop}
          />
        </section>
      )
    }

    installSelectionAction(ctx, canOpen, (session, text, comment) => {
      const quote = createDraftQuote(text, comment)
      return !!quote && !!newChat(session, quote)
    })
    ctx.add(Style, styles)
    ctx.add(Slot, { at: "session.header", render: input => {
      const ui = ctx.ui
      const parent = () => sideChatParent(input.session.server.data.session.get, input.session.id)
      return <Show when={parent()}>{id => <ui.Button type="button" variant="ghost" size="small"
        onClick={() => ctx.tabs.open({ server: input.session.server.id, id: id() }, { focus: true })}>Back to Side Chat</ui.Button>}</Show>
    } })
    ctx.add(Command, (): Command => ({
      id: "open",
      title: "Open side chat",
      description: "Open a conversation about this session",
      keywords: "btw aside",
      slash: { name: "sidechat" },
      enabled: canOpen(ctx.sessions.current()),
      run: () => {
        const session = ctx.sessions.current()
        if (canOpen(session)) openChat(session)
      },
    }))

    ctx.add(Command, (): Command => ({
      id: "new", title: "New side chat", description: "Start an independent side conversation", slash: { name: "sidechat-new" },
      enabled: canOpen(ctx.sessions.current()) && !!ctx.sessions.current() && catalogStore(ctx.sessions.current()!).ready(),
      run() { const session = ctx.sessions.current(); if (canOpen(session)) newChat(session) },
    }))
    ctx.add(MenuItem, (): MenuItem | undefined => {
      const session = ctx.sessions.current()
      if (!canOpen(session)) return
      return { menu: "session.panel", id: "new", title: "New side chat", icon: "speech-bubble", run: () => newChat(session) }
    })

    ctx.add(Panel, {
      id: "main",
      region: "side",
      width: 520,
      focus: input => focusComposer(input.session, input.tab.id),
      enter: input => focusComposer(input.session, input.tab.id),
      list({ open, session }) {
        if (!canOpen(session)) return []
        const items = catalogStore(session).value?.items ?? [{ id: "main", title: "Side chat 1" }]
        return items.filter(item => open.includes(item.id)).map(item => {
          const key = `${session.key}:${item.id}`
          let tab = tabs.get(key)
          if (!tab) {
            tab = {
              id: item.id,
              get title() { return tabTitle(session, item.id) },
              closable: "compact", fallback: true,
              label: state => {
                const name = () => tabTitle(state.session, item.id)
                const status = createMemo(() => tabStatus(state.session, item.id))
                return (
                  <span class="oc-side-tab-label" title={name()}>
                    <Show when={status() === "working"}>
                      <span class="oc-side-tab-working" role="status" aria-label="Working" title="Working">
                        <ctx.ui.Loader size="small" />
                      </span>
                    </Show>
                    <span class="oc-side-tab-title">{name()}</span>
                    <Show when={status() === "unread"}>
                      <span class="oc-side-tab-unread" role="img" aria-label="Unread" title="Unread response" />
                    </Show>
                  </span>
                )
              },
            }
            tabs.set(key, tab)
          }
          return tab
        })
      },
      render: props => (
        <Show when={canOpen(props.session) ? `${props.session.key}:${props.tab.id}` : undefined} keyed>
          {_key => <SidePanel session={props.session} screen={props.screen} chatID={props.tab.id} />}
        </Show>
      ),
    })
  },
})
