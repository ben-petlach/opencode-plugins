import type { AgentInfo, FileListOutput, ReferenceInfo, SessionInfo, SessionPromptInput, SkillInfo } from "@opencode/client"
import { Schema } from "effect"
import fuzzysort from "fuzzysort"

export const ContextMention = Schema.Struct({
  type: Schema.Literals(["file", "skill", "agent", "session"]),
  value: Schema.String,
  label: Schema.String,
})
// Strings are file mentions saved by earlier versions.
export type Mention = string | typeof ContextMention.Type
export type MentionOption = { value: string; label: string; description?: string; group: string; mention: Mention }
export const mentionKey = (mention: Mention) => typeof mention === "string" ? `file:${mention}` : `${mention.type}:${mention.value}`
export const mentionLabel = (mention: Mention) => typeof mention === "string" ? mention : mention.label

export type MentionTrigger = { kind: "mention" | "command"; start: number; end: number; query: string }

export function findTrigger(value: string, caret: number, mentionOpen = false): MentionTrigger | undefined {
  const before = value.slice(0, caret)
  const mention = (mentionOpen ? /(?:^|\s)@((?:[^\s@]+(?: [^\s@]+)* ?)?)$/ : /(?:^|\s)@([^\s@]*)$/).exec(before)
  if (mention) {
    const start = before.length - mention[1].length - 1
    const rest = /^[^\s@]*/.exec(value.slice(caret))?.[0] ?? ""
    return { kind: "mention", start, end: caret + rest.length, query: mention[1] }
  }
  const command = /^\s*\/([^\s/]*)$/.exec(before)
  if (command && !/\S/.test(value.slice(caret))) {
    return { kind: "command", start: before.lastIndexOf("/"), end: caret, query: command[1] }
  }
}

export function mentionSearchWord(query: string) {
  return query.toLowerCase().split(" ")[0] ?? ""
}

export function rankSessionTitle(title: string, query: string): 0 | 1 | 2 | undefined {
  const normalizedTitle = title.toLowerCase()
  const normalizedQuery = query.toLowerCase()
  if (normalizedTitle === normalizedQuery) return 0
  const words = normalizedQuery.split(" ")
  const titleWords = normalizedTitle.split(/\s+/).filter(Boolean)
  const start = titleWords.findIndex((_, start) => words.every((word, index) => titleWords[start + index]?.startsWith(word)))
  return start === 0 ? 1 : start > 0 ? 2 : undefined
}

export function sessionMentions(text: string) {
  return Array.from(text.matchAll(/(?<![\w/:@-])(?:@session:)?(ses_[A-Za-z0-9]{26})(?![\w/-])/g), match =>
    ({ id: match[1], text: match[0], start: match.index, end: match.index + match[0].length }))
}

export function mentionOptions(query: string, input: {
  references: readonly ReferenceInfo[]
  skills: readonly SkillInfo[]
  agents: readonly AgentInfo[]
  sessions: readonly SessionInfo[]
  files: readonly Pick<FileListOutput["data"][number], "path" | "type">[]
  currentID: string
  directory: string
  projectID?: string
  openSessionIDs?: ReadonlySet<string>
}) {
  const option = (type: typeof ContextMention.Type["type"], value: string, label: string, group: string, description?: string): MentionOption =>
    ({ value: `${type}:${value}`, label: type === "file" && group === "Files and folders" ? label : `@${label}`, description, group, mention: { type, value, label } })
  const chats = input.sessions.flatMap(session => {
    if (session.parentID || session.time.archived || session.metadata?.desktopSideChatParent || session.id === input.currentID) return []
    const local = (!input.projectID && !input.directory) || (!!input.projectID && session.projectID === input.projectID) ||
      session.location.directory === input.directory
    if (!query && !local) return []
    const title = session.title ?? "New session"
    const rank = query ? rankSessionTitle(title, query) : 0
    return rank === undefined ? [] : [{ session, title, local, rank, open: input.openSessionIDs?.has(session.id) ?? false }]
  }).sort((a, b) => Number(b.local) - Number(a.local) || a.rank - b.rank || Number(b.open) - Number(a.open) ||
    b.session.time.updated - a.session.time.updated)
    .slice(0, 5)
    .map(({ session, title }) => option("session", session.id, title, "Chats", session.location.directory))
  if (/\s/.test(query)) return chats

  const fixedNonSessions = [
    ...input.skills.map(skill => option("skill", skill.id, skill.id, "Skills", skill.description)),
    ...input.agents.filter(agent => !agent.hidden && agent.mode !== "primary")
      .map(agent => option("agent", agent.name, agent.name, "Agents", agent.description)),
    ...input.references.filter(reference => !reference.hidden)
      .map(reference => option("file", reference.path, reference.name, "References", reference.description ??
        (reference.source.type === "git" ? reference.source.repository : reference.source.path))),
  ]
  const ranked = query ? fuzzysort.go(query, fixedNonSessions, { keys: ["label"] }).map(result => result.obj) : fixedNonSessions
  return ["Skills", "Agents", "Chats", "References"].flatMap(group => group === "Chats" ? chats : ranked.filter(item => item.group === group)).concat(
    input.files.map(file => option("file", file.path, file.path, "Files and folders", file.type === "directory" ? "Folder" : undefined)),
  )
}

export function mentionPayload(text: string, mentions: readonly Mention[]) {
  type Span = { start: number; end: number; text: string }
  const files: { path: string; name: string; mention?: Span }[] = []
  const agents: NonNullable<SessionPromptInput["agents"]>[number][] = []
  const skills: NonNullable<SessionPromptInput["skills"]>[number][] = []
  let output = text
  let first = true
  for (const item of new Map(mentions.map(item => [mentionKey(item), item])).values()) {
    if (typeof item === "string") { files.push({ path: item, name: item }); continue }
    output += output ? first ? "\n\n" : " " : ""
    first = false
    const value = item.type === "session" ? `@session:${item.value}` : `@${item.label}`
    const mention = { start: output.length, end: output.length + value.length, text: value }
    output += value
    if (item.type === "file") files.push({ path: item.value, name: item.label, mention })
    if (item.type === "agent") agents.push({ name: item.value, mention })
    if (item.type === "skill") skills.push({ id: item.value, mention })
  }
  return { text: output, files, agents, skills }
}
