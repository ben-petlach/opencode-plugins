import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test, type TestContext } from "node:test"
import { SessionSearchIndex } from "../src/indexer"

const now = 1_790_000_000_000
const sheet = "1MYaPkD0UtZGLjJDclxijrs9zOENC3dX0aHbb9HrGgfc"
const sheetUrl = `https://docs.google.com/spreadsheets/d/${sheet}/edit?gid=0#gid=0`

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "opencode-session-search-"))
  const sourcePath = join(directory, "opencode.db")
  const indexPath = join(directory, "index.sqlite")
  const source = new DatabaseSync(sourcePath)
  const open = (path = sourcePath) => new SessionSearchIndex({ Database: DatabaseSync, sourcePath: path, indexPath })
  t.after(() => { source.close(); rmSync(directory, { recursive: true }) })
  return { source, indexPath, directory, open }
}

function modern(source: DatabaseSync) {
  source.exec(`
    CREATE TABLE session_v2(
      id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT, time_created INTEGER,
      time_updated INTEGER, time_archived INTEGER, metadata TEXT
    );
    CREATE TABLE session_message(
      id TEXT PRIMARY KEY, session_id TEXT REFERENCES session_v2(id) ON DELETE CASCADE, type TEXT,
      time_created INTEGER, time_updated INTEGER, data TEXT
    );
    CREATE TABLE session_part(
      message_id TEXT REFERENCES session_message(id) ON DELETE CASCADE, session_id TEXT, ordinal INTEGER, type TEXT,
      time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY(message_id, ordinal)
    );
  `)
  const insertSession = source.prepare("INSERT INTO session_v2 VALUES(?, ?, ?, ?, ?, ?, ?, ?)")
  const insertMessage = source.prepare("INSERT INTO session_message VALUES(?, ?, ?, ?, ?, ?)")
  const insertPart = source.prepare("INSERT INTO session_part VALUES(?, ?, ?, ?, ?, ?, ?)")
  return {
    session(id: string, title: string, options: {
      directory?: string; parent?: string; updated?: number; archived?: boolean; metadata?: object
    } = {}) {
      insertSession.run(id, options.directory ?? "/workspace/main", title, options.parent ?? null, now,
        options.updated ?? now, options.archived ? now : null, JSON.stringify(options.metadata ?? {}))
    },
    message(id: string, sessionId: string, data: object, type = "user", updated = now) {
      insertMessage.run(id, sessionId, type, now, updated, JSON.stringify(data))
    },
    part(messageId: string, sessionId: string, ordinal: number, type: string, data: object, updated = now) {
      insertPart.run(messageId, sessionId, ordinal, type, now, updated, JSON.stringify(data))
    },
  }
}

test("incremental sync includes same-timestamp edits, additions and removals without duplicate docs", async t => {
  const { source, indexPath, open } = fixture(t)
  const data = modern(source)
  data.session("alpha", "Initial heading")
  data.message("user", "alpha", { text: "Old blue pebble" })
  data.message("assistant", "alpha", {}, "assistant")
  data.part("assistant", "alpha", 0, "text", { text: "First answer" })
  data.part("assistant", "alpha", 1, "reasoning", { text: "Unsearchable reasoning" })
  const index = open()
  try {
    assert.equal(index.status().ready, false)
    const initial = index.sync()
    assert.strictEqual(index.sync(), initial)
    assert.equal(index.search({ query: "" }).status.indexing, true)
    await initial
    assert.equal(index.status().ready, true)
    assert.equal(index.search({ query: "unsearchable" }).results.length, 0)
    assert.equal(index.search({ query: "blue pebble" }).results[0]?.snippets[0]?.source, "user")

    source.exec(`
      UPDATE session_v2 SET title = 'Revised heading' WHERE id = 'alpha';
      UPDATE session_message SET data = '{"text":"Green quartz"}' WHERE id = 'user';
      DELETE FROM session_part WHERE ordinal = 0;
    `)
    data.part("assistant", "alpha", 2, "text", { text: "Green quartz after edit" })
    data.message("new", "alpha", { metadata: { displayText: "Green quartz as displayed" } }, "user", now + 1)
    await index.sync()
    await index.sync()
    const result = index.search({ query: "green quartz" }).results[0]
    assert.equal(result?.title, "Revised heading")
    assert.equal(result.hitCount, 3)
    assert.equal(result.snippets.length, 2)
    assert.deepEqual(result.snippets[0].highlights.map(([a, b]) => result.snippets[0].text.slice(a, b)), ["Green", "quartz"])
    for (const query of ["initial heading", "blue pebble", "first answer"]) assert.equal(index.search({ query }).results.length, 0)

    const cache = new DatabaseSync(indexPath)
    try {
      assert.equal(cache.prepare("SELECT COUNT(*) AS n FROM docs").get()?.n, 4)
      cache.exec("INSERT INTO docs_fts(docs_fts, rank) VALUES('integrity-check', 1)")
    } finally { cache.close() }

    source.exec("DELETE FROM session_v2 WHERE id = 'alpha'")
    await index.sync()
    assert.deepEqual(index.search({ query: "" }).results, [])
    assert.deepEqual(index.search({ query: "green quartz" }).results, [])
  } finally { await index.close() }
})

test("ranks matching sessions by recency, breaks ties by relevance, and honors filters", async t => {
  const { source, open } = fixture(t)
  const data = modern(source)
  data.session("title", "Nebula sales outreach")
  data.session("user", "Prospect research", { updated: now + 1000 })
  data.session("tool", "Account lookup", { directory: "/workspace/other", updated: now + 2000 })
  data.session("archived", "Closed Nebula", { archived: true, updated: now + 3000 })
  data.session("subagent", "Nebula subtask", { parent: "title", updated: now + 4000 })
  data.session("sidechat", "Nebula tangent", { metadata: { desktopSideChatParent: "title" }, updated: now + 5000 })
  data.message("title-user-message", "title", { text: "Nebula outreach" })
  data.message("title-tool-message", "title", {}, "assistant")
  data.part("title-tool-message", "title", 0, "tool", { name: "lookup", state: { output: "Nebula" } })
  data.message("user-message", "user", { text: "Nebula outreach" })
  data.message("tool-message", "tool", {}, "assistant")
  data.part("tool-message", "tool", 0, "tool", { name: "lookup", state: { output: "Nebula" } })
  const index = open()
  try {
    await index.sync()
    const search = (overrides = {}) => index.search({ query: "Nebul", ...overrides }).results.map(result => result.sessionId)
    assert.deepEqual(search({ includeArchived: false }), ["tool", "user", "title"])
    assert.deepEqual(search({ includeArchived: false, limit: 2 }), ["tool", "user"])
    const title = index.search({ query: "Nebul" }).results.find(result => result.sessionId === "title")
    assert.equal(title?.hitCount, 3)
    assert.deepEqual(title?.snippets.map(snippet => snippet.source), ["title", "user"])
    assert.ok(search().includes("archived"))
    assert.ok(!search().includes("subagent"))
    assert.ok(!search().includes("sidechat"))
    assert.ok(search({ includeSubagents: true }).includes("subagent"))
    assert.ok(search({ includeSideChats: true }).includes("sidechat"))
    assert.ok(!search({ includeTools: false }).includes("tool"))
    assert.deepEqual(search({ scopeDirectory: "/workspace/other" }), ["tool"])
    assert.deepEqual(search({ query: "/workspace/other" }), ["tool"])
    assert.deepEqual(search({ query: "sales outr" }), ["title"])
    assert.deepEqual(search({ query: "Nebul:*** (())" }), search())
    assert.deepEqual(search({ query: "", limit: 2 }), ["archived", "tool"])

    source.prepare("UPDATE session_v2 SET time_updated = ? WHERE id IN ('title', 'user', 'tool')").run(now + 6000)
    await index.sync()
    assert.deepEqual(search({ includeArchived: false }), ["title", "user", "tool"])
    assert.deepEqual(search({ includeArchived: false, limit: 2 }), ["title", "user"])
  } finally { await index.close() }
})

test("searches URLs as canonical IDs and returns exact and fuzzy sessions together", async t => {
  const { source, open } = fixture(t)
  const data = modern(source)
  data.session("website", "PartCensus website")
  data.session("mixed", "PartCenus notes", { updated: now + 1000 })
  data.session("older-fuzzy", "PartCenus reference", { updated: now + 2000 })
  data.session("sales", "Sales outreach tracking system", { updated: now + 3000 })
  data.session("filters", "EMS and OEM search filters")
  data.session("archived", "Filtering a sheet locally", { archived: true, metadata: { sidechat: { parentID: "sales" } } })
  data.message("mixed-user", "mixed", { text: "PartCensus" })
  data.message("sales-results", "sales", {}, "assistant")
  data.message("filter-results", "filters", {}, "assistant")
  data.message("archived-results", "archived", {}, "assistant")
  data.part("sales-results", "sales", 0, "tool", {
    name: "load_sheet", state: { input: { name: "PartCenus" }, content: [{ type: "text", text: `Sheet ID ${sheet}` }] },
  })
  data.part("filter-results", "filters", 0, "tool", {
    name: "load_sheet", state: { output: `${"text ".repeat(20_000)} https://drive.google.com/open?id=${sheet}` },
  })
  data.part("archived-results", "archived", 0, "text", { text: `Open ${sheetUrl}` })
  const index = open()
  try {
    await index.sync()
    const fuzzy = index.search({ query: "PartCensus" }).results
    assert.deepEqual(fuzzy.map(result => result.sessionId), ["mixed", "website", "sales", "older-fuzzy"])
    assert.deepEqual(index.search({ query: "PartCensus", limit: 3 }).results.map(result => result.sessionId), ["mixed", "website", "sales"])
    const [mixed, website, sales] = fuzzy
    assert.deepEqual(mixed.snippets.map(snippet => snippet.source), ["title", "user"])
    assert.deepEqual(website.titleHighlights, [[0, 10]])
    assert.equal(website.matchedViaFuzzy, false)
    assert.equal(sales.matchedViaFuzzy, true)
    assert.deepEqual(sales.fuzzyTerms, ["PartCenus"])
    assert.equal(sales.snippets[0].highlights.map(([a, b]) => sales.snippets[0].text.slice(a, b))[0], "PartCenus")
    assert.ok(index.search({ query: "XartCenus" }).results.some(result => result.sessionId === "sales"))
    const sheets = (overrides = {}) => index.search({ query: sheetUrl, ...overrides }).results
    assert.deepEqual(sheets().map(result => result.sessionId).sort(), ["filters", "sales"])
    assert.deepEqual(sheets({ includeSideChats: true }).map(result => result.sessionId).sort(), ["archived", "filters", "sales"])
    const toolOff = sheets({ includeSideChats: true, includeTools: false })
    assert.deepEqual(toolOff.map(result => result.sessionId), ["archived"])
    assert.ok(toolOff[0].isArchived)
    assert.ok(toolOff[0].isSideChat)
    assert.equal(toolOff[0].snippets[0].highlights.map(([a, b]) => toolOff[0].snippets[0].text.slice(a, b))[0], sheet)
  } finally { await index.close() }
})

test("reads unique legacy sessions with sparse schemas while preferring modern copies", async t => {
  const { source, open } = fixture(t)
  modern(source).session("duplicate", "Current title")
  source.exec(`
    CREATE TABLE session(id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
    INSERT INTO session VALUES ('duplicate', 'Stale title'), ('old', 'Legacy chat');
    INSERT INTO message VALUES ('prompt', 'old', '{"role":"user"}'), ('bad', 'old', 'broken JSON');
    INSERT INTO part VALUES
      ('a','prompt','old','{"type":"text","text":"Question from the legacy user"}'),
      ('b','bad','old','{"type":"text","text":"Legacy assistant response"}'),
      ('c','prompt','old','{"type":"file","filename":"legacy-receipt.md"}'),
      ('d','bad','old','broken JSON');
  `)
  const index = open()
  try {
    await index.sync()
    assert.deepEqual(index.search({ query: "" }).results.map(result => result.title), ["Current title", "Legacy chat"])
    assert.equal(index.search({ query: "stale title" }).results.length, 0)
    assert.equal(index.search({ query: "question legacy" }).results[0].snippets[0].source, "user")
    assert.equal(index.search({ query: "assistant response" }).results[0].snippets[0].source, "assistant")
    assert.equal(index.search({ query: "legacy-receipt" }).results[0].snippets[0].source, "user")
  } finally { await index.close() }
})

test("rebuilds for schema version or a different source and keeps a saved cache readable during manual rebuild", async t => {
  const { source, indexPath, directory, open } = fixture(t)
  modern(source).session("alpha", "First database")
  const index = open()
  await index.sync()
  try {
    const rebuild = index.sync(true)
    assert.equal(index.status().indexing, true)
    assert.equal(index.search({ query: "" }).results[0].title, "First database")
    await rebuild
  } finally { await index.close() }

  const oldCache = new DatabaseSync(indexPath)
  oldCache.exec("UPDATE meta SET value = 'old' WHERE key = 'schema_version'")
  oldCache.close()
  const versioned = open()
  try {
    assert.equal(versioned.status().ready, false)
    await versioned.sync()
    assert.equal(versioned.search({ query: "" }).results[0].title, "First database")
  } finally { await versioned.close() }

  const sourcePath = join(directory, "another.db")
  const another = new DatabaseSync(sourcePath)
  modern(another).session("beta", "Different database")
  another.close()
  const redirected = open(sourcePath)
  try {
    assert.equal(redirected.status().ready, false)
    await redirected.sync()
    assert.deepEqual(redirected.search({ query: "" }).results.map(result => result.title), ["Different database"])
  } finally { await redirected.close() }
})
