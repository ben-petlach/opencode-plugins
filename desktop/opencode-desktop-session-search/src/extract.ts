export type Source = "title" | "user" | "assistant" | "tool"

export const toolTextLimit = 32_000
const blob = /data:[^\s"',;]*;base64,[A-Za-z0-9+/_=-]+|(?:[A-Za-z0-9+/_-]{1024,}={0,2})/gi
const searchableLink = /(?:https?:\/\/|file:\/\/)[^\s<>"'`\\]+|\b[A-Za-z0-9_-]{16,256}\b/g

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function string(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function parse(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return object(value)
  try { return object(JSON.parse(value)) } catch { return {} }
}

function withoutBlobs(text: string) {
  return text.replace(blob, " ")
}

function attachmentText(values: unknown) {
  if (!Array.isArray(values)) return []
  return values.slice(0, 40).flatMap(value => {
    const { name, filename, path, url, source } = object(value)
    return [name, filename, path, url, object(source).path]
      .filter((value): value is string => typeof value === "string" && value.length <= 2048)
      .map(withoutBlobs)
  })
}

export function classifySession(row: { parent_id?: string | null; time_archived?: number | null; metadata?: unknown }) {
  const metadata = parse(row.metadata)
  return {
    isSubagent: row.parent_id != null && row.parent_id !== "",
    isArchived: row.time_archived != null,
    isSideChat: Boolean(metadata.desktopSideChatParent || object(metadata.sidechat).parentID),
  }
}

// Keep both ends of long tool payloads and rescue links/IDs from any omitted middle.
function limitToolText(text: string, limit: number) {
  if (text.length <= limit) return text
  const middleBudget = Math.min(4096, Math.floor(limit / 6))
  const edge = Math.floor((limit - middleBudget - 2) / 2)
  const middle = text.slice(edge, -edge)
  const references = new Set<string>()
  let used = 0
  for (const [reference] of middle.matchAll(searchableLink)) {
    if (reference.length > 2048 || references.has(reference)) continue
    if (!reference.includes("://") && !/[0-9_-]/.test(reference)) continue
    if (used + reference.length + 1 > middleBudget) break
    references.add(reference)
    used += reference.length + 1
  }
  return [text.slice(0, edge), [...references].join("\n"), text.slice(-edge)].join("\n")
}

function flatten(value: unknown, depth = 0): string {
  if (typeof value === "string") return withoutBlobs(value)
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (depth === 8 || !value) return ""
  if (Array.isArray(value)) return value.map(item => flatten(item, depth + 1)).join("\n")
  return Object.entries(object(value)).map(([key, item]) => `${key}: ${flatten(item, depth + 1)}`).join("\n")
}

function toolContent(value: unknown): string {
  if (!Array.isArray(value)) return flatten(value)
  return value.map(item => {
    const entry = object(item)
    if (entry.type === "text") return withoutBlobs(string(entry.text))
    if ("type" in entry) return attachmentText([entry]).join(" ")
    return flatten(item)
  }).join("\n")
}

export function extractUser(value: unknown): string {
  const data = parse(value)
  const metadata = object(data.metadata)
  return [
    withoutBlobs(string(metadata.displayText) || string(data.text)),
    ...attachmentText(data.files),
    ...attachmentText(data.attachments),
    ...attachmentText(metadata.attachments),
  ].filter(Boolean).join("\n").trim()
}

export function extractPart(type: string, value: unknown, userPart = false): { source: Source; text: string } | undefined {
  if (type !== "text" && type !== "tool" && !(userPart && type === "file")) return
  const data = parse(value)
  if (type === "text" || type === "file") {
    const text = type === "file" ? attachmentText([data]).join(" ") : withoutBlobs(string(data.text))
    return { source: userPart ? "user" : "assistant", text: text.trim() }
  }
  const state = object(data.state)
  const name = string(data.name) || string(data.tool)
  const input = limitToolText(flatten(state.input), 10_000)
  const output = limitToolText([toolContent(state.content), flatten(state.output), flatten(state.error)]
    .filter(Boolean).join("\n"), toolTextLimit - 128 - input.length)
  const text = [name.slice(0, 125), input, output].filter(Boolean).join("\n").trim()
  return { source: "tool", text }
}
