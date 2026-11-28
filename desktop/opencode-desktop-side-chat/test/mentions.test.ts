import assert from "node:assert/strict"
import { test } from "node:test"
import { Schema } from "effect"
import type { AgentInfo, ReferenceInfo, SessionInfo, SkillInfo } from "@opencode/client"
import type { MountedSession } from "@opencode/plugin/gui"
import { ContextMention, findTrigger, mentionKey, mentionLabel, mentionOptions, mentionPayload, mentionSearchWord,
  rankSessionTitle, sessionMentions, type Mention } from "../src/mentions.ts"
import { prepareFiles } from "../src/attachments.ts"

const skill = (id: string) => ({ id, name: id, description: "Skill description" }) as SkillInfo
const reference = (name: string, hidden = false) => ({ name, hidden, path: `/refs/${name}`, source: { type: "local", path: `/refs/${name}` } }) as ReferenceInfo
const agent = (name: string, mode = "subagent", hidden = false) => ({ name, mode, hidden }) as AgentInfo
const chat = (id: string, title: string, directory = "/project") => ({ id, title, location: { directory }, time: { updated: 1 } }) as SessionInfo
const sessionID = "ses_0123456789AbCdEfGhIjKlMnOp"
const input = () => ({
  skills: [skill("slack--slack-search"), skill("slack--slack-messaging"), skill("other")],
  references: [reference("Slack"), reference("Slack-hidden", true)],
  agents: [agent("slack-review"), agent("slack-primary", "primary"), agent("slack-hidden", "subagent", true)],
  sessions: [chat("main", "Slack main"), chat("other", "Slack review")],
  files: Array.from({ length: 12 }, (_, i) => ({ path: `file-${i}`, type: "file" as const })),
  currentID: "main", directory: "/project",
})

test("findTrigger accepts single-word mentions and consumes the token after the caret", () => {
  assert.deepEqual(findTrigger("@", 1), { kind: "mention", start: 0, end: 1, query: "" })
  assert.deepEqual(findTrigger("See @Enlyte next", 7), { kind: "mention", start: 4, end: 11, query: "En" })
  assert.equal(findTrigger("a@Enlyte", 8), undefined)
})

test("findTrigger accepts single spaces in an open mention, including a trailing space", () => {
  assert.deepEqual(findTrigger("@Enlyte review", 14, true), { kind: "mention", start: 0, end: 14, query: "Enlyte review" })
  assert.deepEqual(findTrigger("See @Enlyte review next", 14, true), { kind: "mention", start: 4, end: 18, query: "Enlyte re" })
  assert.deepEqual(findTrigger("@Enlyte ", 8, true), { kind: "mention", start: 0, end: 8, query: "Enlyte " })
  assert.equal(findTrigger("@Enlyte review", 14, false), undefined)
  assert.equal(findTrigger("@Enlyte ", 8, false), undefined)
  assert.equal(findTrigger("@Enlyte  review", 15, true), undefined)
  assert.equal(findTrigger("@Enlyte  ", 9, true), undefined)
})

test("findTrigger keeps slash commands at the start and rejects arguments", () => {
  assert.deepEqual(findTrigger("  /review ", 9, true), { kind: "command", start: 2, end: 9, query: "review" })
  assert.equal(findTrigger("/review notes", 7), undefined)
  assert.equal(findTrigger("see /review", 11), undefined)
})

test("mentionSearchWord uses only the lowercase first word", () => {
  assert.equal(mentionSearchWord("Enlyte REVIEW"), "enlyte")
  assert.equal(mentionSearchWord("HOME "), "home")
  assert.equal(mentionSearchWord(""), "")
})

test("rankSessionTitle prefers exact, then consecutive word prefixes at the start, then later", () => {
  assert.equal(rankSessionTitle("Enlyte Review", "ENLYTE review"), 0)
  assert.equal(rankSessionTitle("Enlyte \tReview notes", "enly rev"), 1)
  assert.equal(rankSessionTitle("Weekly Enlyte Review", "enly rev"), 2)
  assert.equal(rankSessionTitle("HOME", "HOME "), undefined)
  assert.equal(rankSessionTitle("HOME page", "HOME "), 1)
  assert.equal(rankSessionTitle("Enlyte Weekly Review", "enly rev"), undefined)
  assert.equal(rankSessionTitle("OpenCode Preview", "code prev"), undefined)
})

test("@Slack offers matching native skills, references, agents and chats alongside files", () => {
  const options = mentionOptions("SLACK", input())
  assert.deepEqual(options.slice(0, 5).map(option => option.label), [
    "@slack--slack-search", "@slack--slack-messaging", "@slack-review", "@Slack review", "@Slack",
  ])
  assert.equal(options.filter(option => option.group === "Files and folders").length, 12)
  assert.equal(options.find(option => option.label === "@Slack")?.mention.value, "/refs/Slack")
  assert.ok(!options.some(option => /hidden|primary|@other$|Slack main/.test(option.label)))
})

test("bare @ scopes recent chats locally and excludes archived, child and side-chat sessions", () => {
  const source = input()
  source.sessions.push({ ...chat("worktree", "Worktree", "/worktree"), projectID: "project" },
    { ...chat("remote", "Remote", "/elsewhere"), projectID: "remote-project" },
    { ...chat("archived", "Archived"), time: { updated: 2, archived: 3 } },
    { ...chat("child", "Child"), parentID: "main" },
    { ...chat("side", "Side chat"), metadata: { desktopSideChatParent: "main" } })
  assert.deepEqual(mentionOptions("", { ...source, projectID: "project" }).filter(option => option.group === "Chats").map(option => option.value),
    ["session:other", "session:worktree"])
  assert.equal(mentionOptions("remote", source).find(option => option.group === "Chats")?.mention.value, "remote")
})

test("spaced mention queries search chats exclusively", () => {
  const source = input()
  source.skills.push(skill("Slack review"))
  source.references.push(reference("Slack review"))
  source.agents.push(agent("Slack review"))
  assert.deepEqual(mentionOptions("Slack review", source).map(option => [option.group, option.value]), [["Chats", "session:other"]])
  assert.deepEqual(mentionOptions("Slack hello", source), [])
})

test("mentionOptions ranks matches before taking five, with open tabs ahead of recency within a rank", () => {
  const source = {
    ...input(),
    sessions: [
      ...Array.from({ length: 7 }, (_, index) => ({ ...chat(`later-${index}`, "Weekly Enlyte Review"), time: { updated: 100 + index } })),
      { ...chat("newer-prefix", "Enlyte Review Notes"), time: { updated: 10 } },
      { ...chat("older-prefix", "Enlyte Review Tickets"), time: { updated: 5 } },
      { ...chat("open-prefix", "Enlyte Review Actions", "/worktree"), projectID: "project" },
      chat("exact", "Enlyte Review"),
    ],
    projectID: "project",
    openSessionIDs: new Set(["open-prefix", "later-6"]),
  }
  assert.deepEqual(mentionOptions("enlyte review", source).map(option => option.value), [
    "session:exact", "session:open-prefix", "session:newer-prefix", "session:older-prefix", "session:later-6",
  ])
})

test("single-word queries keep ranked chats in order without re-ranking via fuzzysort", () => {
  const source = {
    ...input(),
    sessions: [chat("remote-exact", "Review", "/elsewhere"), chat("directory-prefix", "Review Notes"),
      { ...chat("project-later", "Weekly Review", "/worktree"), projectID: "project" }],
    projectID: "project",
    openSessionIDs: new Set(["remote-exact", "project-later"]),
  }
  assert.deepEqual(mentionOptions("review", source).filter(option => option.group === "Chats").map(option => option.value), [
    "session:directory-prefix", "session:project-later", "session:remote-exact",
  ])
})

test("sessionMentions returns exact offsets for prefixed and bare session IDs", () => {
  const other = "ses_ZyxWvUtSrQpOnMlKjIhGfEdCbA"
  const mention = `@session:${sessionID}`
  const text = `See ${mention} and (${other}).`
  const secondStart = 4 + mention.length + " and (".length
  assert.deepEqual(sessionMentions(text), [
    { id: sessionID, text: mention, start: 4, end: 4 + mention.length },
    { id: other, text: other, start: secondStart, end: secondStart + other.length },
  ])
})

test("sessionMentions ignores invalid IDs and IDs embedded in words, paths, or other mentions", () => {
  assert.deepEqual(sessionMentions([
    "ses_123", `${sessionID}A`, `${sessionID}-backup`, `${sessionID}/notes`, `x${sessionID}`,
    `/${sessionID}`, `@${sessionID}`, `x@session:${sessionID}`, `@session:${sessionID.slice(0, -1)}_`,
  ].join(" ")), [])
})

test("old drafts remain valid and file deduplication also recognizes new file mentions", () => {
  const decode = Schema.decodeUnknownSync(Schema.Array(Schema.Union([Schema.String, ContextMention])))
  const draft = decode(["old.txt", { type: "skill", value: "slack--slack-search", label: "slack--slack-search" }])
  assert.equal(mentionLabel(draft[0]), "old.txt")
  assert.equal(mentionKey("old.txt"), mentionKey({ type: "file", value: "old.txt", label: "old.txt" }))
  const payload = mentionPayload("Keep this draft", ["old.txt", "old.txt"])
  assert.equal(payload.text, "Keep this draft")
  assert.deepEqual(payload.files, [{ path: "old.txt", name: "old.txt" }])
})

test("mentions reach native request fields with exact text offsets and encoded paths", async () => {
  const mentions: Mention[] = ["legacy.txt",
    { type: "file", value: "/references/Slack guide", label: "Slack" },
    { type: "skill", value: "slack--slack-search", label: "slack--slack-search" },
    { type: "agent", value: "review", label: "review" },
    { type: "session", value: sessionID, label: "Earlier discussion" }]
  const payload = mentionPayload("Please check this", mentions)
  assert.equal(payload.text, `Please check this\n\n@Slack @slack--slack-search @review @session:${sessionID}`)
  assert.deepEqual(sessionMentions(payload.text).map(match => match.id), [sessionID])
  assert.equal(payload.skills[0].id, "slack--slack-search")
  assert.equal(payload.agents[0].name, "review")
  for (const item of [...payload.files, ...payload.skills, ...payload.agents]) {
    if (item.mention) assert.equal(payload.text.slice(item.mention.start, item.mention.end), item.mention.text)
  }
  const files = await prepareFiles({ directory: "/project", server: {} } as MountedSession,
    payload.files, [], [], new AbortController().signal)
  assert.deepEqual(files.map(file => [file.uri, file.name]), [
    ["file:///project/legacy.txt", "legacy.txt"], ["file:///references/Slack%20guide", "Slack"],
  ])
  assert.deepEqual(files[1].mention, payload.files[1].mention)
  assert.equal(mentionPayload("", [mentions[2]]).text, "@slack--slack-search")
})
