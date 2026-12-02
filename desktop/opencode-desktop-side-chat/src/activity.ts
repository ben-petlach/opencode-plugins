import type { OpenCodeClient, SessionInfo } from "@opencode/client"
import type { Data } from "@opencode/client/solid"
import { createMemo } from "solid-js"
import { loadWorkers, syncActive } from "./workers.ts"

type DesktopSessions = Data["session"] & {
  known?: Data["session"]["list"]
  apply?: (infos: readonly SessionInfo[], options?: { reloads: true }) => SessionInfo[]
}

function isSideChatRoot(info: SessionInfo | undefined): info is SessionInfo {
  const parentID = info?.metadata?.desktopSideChatParent
  return !!info && !info.parentID && typeof parentID === "string" && parentID !== "" && parentID !== info.id
}

// Desktop has no activity hook; adapt its native root, session-summary and viewed APIs.
export function installSideChatActivity(data: Data, client: OpenCodeClient, report: (error: unknown) => void) {
  const session = data.session as DesktopSessions
  const original = { root: session.root, get: session.get, list: session.list, known: session.known, apply: session.apply, cost: session.cost, view: client.session.view }
  const controller = new AbortController()
  const parentRoot = (sessionID: string) => {
    const id = original.root(sessionID)
    const parentID = original.get(id)?.metadata?.desktopSideChatParent
    return typeof parentID === "string" && parentID && parentID !== id ? original.root(parentID) : id
  }
  const isActive = (sessionID: string) =>
    data.session.status(sessionID) === "running" ||
    (data.session.pending.list(sessionID)?.some(item => item.type !== "synthetic") ?? false)
  // Native Working uses the parent root, while idle unread state uses the side chat's own root.
  const root = (sessionID: string) => isActive(sessionID) ? parentRoot(sessionID) : original.root(sessionID)
  const groups = createMemo(() => {
    const result = new Map<string, SessionInfo[]>()
    for (const info of original.list()) {
      const parent = parentRoot(info.id)
      if (parent === original.root(info.id)) continue
      const list = result.get(parent) ?? []
      list.push(info)
      result.set(parent, list)
    }
    return result
  })
  function project(info: SessionInfo) {
    const sides = groups().get(info.id)
    if (!sides?.length) return info
    const members = [info, ...sides]
    const last = members.reduce((latest, item) => (item.time.idle ?? -1) > (latest.time.idle ?? -1) ? item : latest)
    const running = members.filter(item => data.session.status(item.id) === "running")
    const starts = running.flatMap(item => item.time.busy !== undefined && (item.time.idle === undefined || item.time.busy >= item.time.idle) ? [item.time.busy] : [])
    const unread = members.some(item => item.time.idle !== undefined && item.time.idle > (item.time.viewed ?? -1))
    const idle = last.time.idle
    return { ...info, outcome: last.outcome, time: { ...info.time,
      updated: Math.max(info.time.updated, ...sides.map(item => item.time.idle ?? 0)),
      busy: running.length ? starts.length ? Math.min(...starts) : undefined : last.time.busy,
      idle: running.length ? undefined : idle,
      viewed: idle === undefined ? info.time.viewed : unread ? Math.min(info.time.viewed ?? 0, idle - 1) : Math.max(info.time.viewed ?? 0, idle),
    } }
  }
  const get = (id: string) => { const info = original.get(id); return info ? project(info) : info }
  const list = () => original.list().map(project)
  const known = original.known ? () => original.known!().map(project) : undefined
  const apply = original.apply ? (infos: readonly SessionInfo[], options?: { reloads: true }) => original.apply!(infos, options).map(project) : undefined
  const cost = (sessionID: string) => {
    const base = original.cost(sessionID)
    const info = original.get(sessionID)
    if (!info || info.parentID) return base
    const sides = groups().get(sessionID)
    if (!sides?.length) return base
    // Native root costs already include their workers.
    let total = base
    for (const side of sides) {
      if (!side.parentID) total += original.cost(side.id)
    }
    return total
  }
  const view: OpenCodeClient["session"]["view"] = async (input, options) => {
    const sides = groups().get(input.sessionID)
    if (!sides?.length) return original.view(input, options)
    const parent = original.get(input.sessionID)
    const observed = [...(parent ? [parent] : []), ...sides].flatMap(info =>
      info.time.idle !== undefined && info.time.idle <= input.idle && info.time.idle > (info.time.viewed ?? -1)
        ? [{ sessionID: info.id, idle: info.time.idle }] : [],
    )
    await Promise.all(observed.map(async item => {
      await original.view(item, options)
      data.session.invalidate(item.sessionID)
      await data.session.sync(item.sessionID, { children: false })
    }))
  }
  session.root = root
  session.get = get
  session.list = list
  session.cost = cost
  if (known) session.known = known
  if (apply) session.apply = apply
  client.session.view = view

  const archiving = new Set<string>()
  async function archiveSideChat(sessionID: string) {
    if (controller.signal.aborted || archiving.has(sessionID)) return
    archiving.add(sessionID)
    try {
      await client.session.update({ sessionID, archived: true }, { signal: controller.signal })
      if (controller.signal.aborted) return
      data.session.invalidate(sessionID)
      await data.session.sync(sessionID, { children: false })
    } catch (error) {
      if (!controller.signal.aborted) report(error)
    } finally {
      archiving.delete(sessionID)
    }
  }
  const offUnarchived = data.on("session.unarchived", event => {
    const info = original.get(event.data.sessionID)
    if (isSideChatRoot(info)) void archiveSideChat(info.id)
  })

  // Remember side history after a reload and hide sessions that were automatically unarchived.
  void (async () => {
    const infos = new Map<string, SessionInfo>()
    for (const archived of [true, false]) {
      let cursor: string | undefined
      do {
        const page = await client.session.list({ archived, parentID: null, limit: 200, ...(cursor ? { cursor } : { order: "desc" }) }, { signal: controller.signal })
        if (controller.signal.aborted) return
        for (const info of page.data) infos.set(info.id, info)
        cursor = page.cursor.next ?? undefined
      } while (cursor)
    }
    const sides = [...infos.values()].filter(isSideChatRoot)
    sides.forEach(data.session.remember)
    for (const side of sides) {
      if (controller.signal.aborted) return
      if (side.time.archived === undefined) await archiveSideChat(side.id)
    }
    if (controller.signal.aborted) return
    const family = new Set<string>()
    for (const side of sides) {
      for (const id of await loadWorkers(data, client, side.id, controller.signal)) family.add(id)
    }
    if (family.size) await syncActive(data, client, [...family], controller.signal)
    for (const id of new Set(sides.map(info => info.metadata!.desktopSideChatParent as string))) {
      if (controller.signal.aborted) return
      const info = infos.get(id)
      if (!original.get(id) && info) data.session.remember(info)
      // Re-read the parent so native computations mounted before plugin activation adopt the summary lookup.
      data.session.invalidate(id)
      await data.session.sync(id, { children: false })
    }
  })().catch(error => { if (!controller.signal.aborted) report(error) })

  return () => {
    controller.abort()
    offUnarchived()
    if (session.root === root) session.root = original.root
    if (session.get === get) session.get = original.get
    if (session.list === list) session.list = original.list
    if (session.cost === cost) session.cost = original.cost
    if (known && session.known === known) session.known = original.known
    if (apply && session.apply === apply) session.apply = original.apply
    if (client.session.view === view) client.session.view = original.view
  }
}
