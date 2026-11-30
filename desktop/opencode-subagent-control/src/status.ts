import type { OpenCodeEvent, SessionInfo, SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"

export const activityTypes = [
  "session.execution.started", "session.execution.succeeded", "session.execution.failed",
  "session.execution.interrupted", "session.status", "session.idle",
] as const

export type ActivityEvent = Extract<OpenCodeEvent, { type: (typeof activityTypes)[number] }>
export type Activity = {
  state: "running" | "idle"
  at: number
  busy?: number
  outcome?: SessionInfo["outcome"]
}

export function recordActivity(event: ActivityEvent, previous?: Activity): Activity {
  if (previous && event.created < previous.at) return previous
  const at = event.created
  switch (event.type) {
    case "session.execution.started": return { state: "running", at, busy: at }
    case "session.execution.succeeded": return { state: "idle", at, outcome: "succeeded" }
    case "session.execution.failed": return { state: "idle", at, outcome: "failed" }
    case "session.execution.interrupted": return { state: "idle", at, outcome: "interrupted" }
    case "session.status":
      if (event.data.status.type !== "idle") {
        return { state: "running", at, busy: previous?.state === "running" ? previous.busy : undefined }
      }
      break
  }
  return { state: "idle", at, outcome: previous?.outcome }
}

function preview(text: string, limit = 160, json = false): string {
  if (!json) text = omitInline(text)
  const head = text.slice(0, limit + 1).replace(/\s+/g, " ").trim()
  return text.length > limit ? `${head.slice(0, limit - 1)}…` : head
}

function omitInline(text: string) {
  // Also handles partial JSON strings from tools that are still streaming their input.
  return text.replace(/(^|[\s"'`=([<{,:])(?:data|blob):[^\s"'`<>\\]+/gi, "$1[inline data omitted]")
}

function describeCall(part: SessionMessageAssistantTool) {
  const { input, status } = part.state
  const inputPreview = typeof input === "string" ? preview(input) :
    preview(JSON.stringify(input, (_key, value) => typeof value === "string" ? omitInline(value) : value) ?? "", 160, true)
  return { callID: part.id, tool: part.name, status, inputPreview }
}

function isActiveTool(part: SessionMessageAssistantTool) {
  const status: string = part.state.status
  return status === "running" || status === "streaming" || status === "pending"
}

export function workerStatus(session: SessionInfo, messages: SessionMessageInfo[], activity: Activity | undefined, maxToolCalls: number) {
  const assistants = messages.filter(message => message.type === "assistant")
  const calls = assistants.flatMap(message => message.content.flatMap(part => part.type === "tool" ?
    [{ part, created: part.time?.created ?? message.time.created }] : []))
    .sort((a, b) => b.created - a.created)
  const activeTools = calls.filter(({ part }) => isActiveTool(part))
    .map(({ part, created }) => ({ ...describeCall(part), created }))
  const recentTools = calls.slice(0, maxToolCalls).map(({ part }) => ({
    ...describeCall(part),
    ...(part.state.status === "error" && { errorPreview: preview(`${part.state.error.type}: ${part.state.error.message}`) }),
  }))
  const lastAssistantText = assistants.toReversed().map(message => message.content
    .flatMap(part => part.type === "text" ? [part.text] : []).join("\n").trim()).find(Boolean)
  const { busy, idle, updated } = session.time
  const persistedRunning = busy !== undefined && (idle === undefined || busy > idle)
  const eventRunning = activity?.state === "running" && activity.at >= (busy ?? -Infinity) && activity.at > (idle ?? -Infinity)
  const eventIdle = activity?.state === "idle" && activity.at >= (busy ?? -Infinity)
  const running = activeTools.length > 0 || messages.some(message => message.type === "shell" && message.status === "running")
    || eventRunning || (persistedRunning && !eventIdle)
  const started = eventRunning ? activity.busy ?? (persistedRunning ? busy : undefined) : busy
  const model = session.model ?? assistants.at(-1)?.model
  return {
    sessionID: session.id, parentID: session.parentID, title: session.title && omitInline(session.title),
    agent: session.agent ?? assistants.at(-1)?.agent,
    model: model && `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`,
    state: running ? "running" as const : "idle" as const,
    outcome: running ? undefined : (eventIdle ? activity.outcome : undefined) ?? session.outcome,
    elapsedMs: running && started !== undefined ? Math.max(0, Date.now() - started) : undefined,
    activeTools, recentTools, lastAssistantText: lastAssistantText && preview(lastAssistantText, 300), updatedAt: updated,
  }
}
