import type { DatabaseSync } from "node:sqlite"

export type SessionRow = {
  id: string
  directory: string | null
  title: string | null
  parent_id: string | null
  time_created: number
  time_updated: number
  time_archived: number | null
  metadata: string | null
}

export type DocumentRow = {
  id: string
  session_id: string
  type: string
  data: string
  time_created: number
  time_updated: number
  user_part: number
}

type ReadPlan = {
  kind: "session" | "message" | "part"
  marker: string
  changed: string
  keys: string
}

export function sourcePlans(db: DatabaseSync): ReadPlan[] {
  const columns = (table: string) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)))
  const modernSessions = columns("session_v2")
  const plans: ReadPlan[] = []
  for (const legacy of [false, true]) {
    const session = legacy ? "session" : "session_v2"
    const message = legacy ? "message" : "session_message"
    const part = legacy ? "part" : "session_part"
    const sessionColumns = legacy ? columns(session) : modernSessions
    const messageColumns = columns(message)
    const partColumns = columns(part)
    if (!sessionColumns.has("id")) continue
    const partition = legacy && modernSessions.has("id")
      ? "NOT EXISTS (SELECT 1 FROM session_v2 modern WHERE modern.id = s.id)"
      : "1"
    const add = (kind: ReadPlan["kind"], fields: string, from: string, where: string, id: string, updated: string) => {
      plans.push({
        kind, marker: `last_sync_${kind}${legacy ? "_legacy" : ""}`,
        changed: `SELECT ${id} AS id, ${fields} FROM ${from} WHERE ${partition} AND ${where} AND ${updated} >= ?`,
        keys: `SELECT ${id} AS id FROM ${from} WHERE ${partition} AND ${where}`,
      })
    }
    const column = (available: Set<string>, alias: string, name: string, fallback = "NULL") =>
      available.has(name) ? `${alias}.${name}` : fallback
    const times = (available: Set<string>, alias: string) => {
      const created = `COALESCE(${column(available, alias, "time_created")}, 0)`
      const updated = `COALESCE(${column(available, alias, "time_updated")}, ${created})`
      return { updated, sql: `${created} AS time_created, ${updated} AS time_updated` }
    }
    const sessionTime = times(sessionColumns, "s")
    const fields = ["directory", "title", "parent_id", "time_archived", "metadata"].map(name =>
      `${column(sessionColumns, "s", name)} AS ${name}`)
    add("session", [sessionTime.sql, ...fields].join(", "), `${session} s`, "s.id IS NOT NULL", "s.id", sessionTime.updated)

    const jsonString = (alias: string, key: string) => `CASE WHEN json_valid(${alias}.data) THEN json_extract(${alias}.data, '$.${key}') END`
    const messageType = column(messageColumns, "m", "type", jsonString("m", legacy ? "role" : "type"))
    const messageTime = times(messageColumns, "m")
    if (["session_id", "id", "data"].every(name => messageColumns.has(name))) {
      add("message", `m.session_id, m.data, ${messageType} AS type, ${messageTime.sql}, 0 AS user_part`,
        `${message} m JOIN ${session} s ON m.session_id = s.id`, `${messageType} = 'user' AND m.id IS NOT NULL`,
        `'message:${message}:' || m.id`, messageTime.updated)
    }

    const partId = partColumns.has("id") ? "p.id" : partColumns.has("message_id") && partColumns.has("ordinal")
      ? "p.message_id || ':' || p.ordinal" : undefined
    if (!partId || !partColumns.has("session_id") || !partColumns.has("data")) continue
    const partTime = times(partColumns, "p")
    const partType = column(partColumns, "p", "type", jsonString("p", "type"))
    const hasMessage = legacy && partColumns.has("message_id") && messageColumns.has("id") && messageColumns.has("data")
    const userPart = hasMessage ? `COALESCE(${messageType} = 'user', 0)` : "0"
    const partFilter = `(${partType} IN ('text', 'tool')${hasMessage ? ` OR (${partType} = 'file' AND ${userPart})` : ""})`
    add("part", `p.session_id, p.data, ${partType} AS type, ${partTime.sql}, ${userPart} AS user_part`,
      `${part} p JOIN ${session} s ON p.session_id = s.id${hasMessage ? ` LEFT JOIN ${message} m ON p.message_id = m.id` : ""}`,
      `${partFilter} AND (${partId}) IS NOT NULL`, `'part:${part}:' || (${partId})`, partTime.updated)
  }
  return plans
}
