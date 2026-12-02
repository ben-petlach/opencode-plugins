import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { classifySession, extractPart, extractUser, type Source } from "./extract"
import { expandQuery, ftsExpression, fuzzyAlternatives, makeSnippet, matchText, planQuery, type Highlight } from "./query"
import { sourcePlans, type DocumentRow, type SessionRow } from "./source-db"

const schemaVersion = "1"
const pause = () => new Promise<void>(resolve => setImmediate(resolve))

export interface SearchFilters {
  scopeDirectory?: string
  includeTools?: boolean
  includeArchived?: boolean
  includeSubagents?: boolean
  includeSideChats?: boolean
}

export interface SearchRequest extends SearchFilters {
  query: string
  limit?: number
}

export interface IndexStatus {
  ready: boolean
  indexing: boolean
  lastSyncedAt: number
  error?: string
}

interface Snippet {
  source: Source
  text: string
  highlights: Highlight[]
  timeCreated: number
}

export interface SearchResult {
  sessionId: string
  title: string
  directory: string
  timeUpdated: number
  isArchived: boolean
  isSubagent: boolean
  isSideChat: boolean
  titleHighlights: Highlight[]
  hitCount: number
  snippets: Snippet[]
  matchedViaFuzzy: boolean
  fuzzyTerms: string[]
}

export interface SearchResponse {
  results: SearchResult[]
  elapsedMs: number
  status: IndexStatus
}

type IndexSession = Pick<SessionRow, "id" | "time_updated" | "time_archived"> & {
  title: string
  directory: string
  is_subagent: number
  is_sidechat: number
}
type Hit = IndexSession & { source: Source; time_created: number; text: string; fuzzy: number; hits: number }

const createSchema = `
  CREATE TABLE sessions(
    id TEXT PRIMARY KEY, title TEXT NOT NULL, directory TEXT NOT NULL, parent_id TEXT,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER,
    is_subagent INTEGER NOT NULL, is_sidechat INTEGER NOT NULL
  );
  CREATE INDEX sessions_recent ON sessions(time_updated DESC);
  CREATE TABLE docs(
    doc_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    source TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, text TEXT NOT NULL
  );
  CREATE INDEX docs_session ON docs(session_id);
  CREATE VIRTUAL TABLE docs_fts USING fts5(text, content='docs', content_rowid='rowid', tokenize='unicode61');
  CREATE VIRTUAL TABLE docs_vocab USING fts5vocab(docs_fts, row);
  CREATE TRIGGER docs_insert AFTER INSERT ON docs BEGIN
    INSERT INTO docs_fts(rowid, text) VALUES(new.rowid, new.text);
  END;
  CREATE TRIGGER docs_delete AFTER DELETE ON docs BEGIN
    INSERT INTO docs_fts(docs_fts, rowid, text) VALUES('delete', old.rowid, old.text);
  END;
  CREATE TRIGGER docs_text_update AFTER UPDATE OF text ON docs WHEN old.text <> new.text BEGIN
    INSERT INTO docs_fts(docs_fts, rowid, text) VALUES('delete', old.rowid, old.text);
    INSERT INTO docs_fts(rowid, text) VALUES(new.rowid, new.text);
  END;
`

function getMeta(db: DatabaseSync, key: string) {
  return db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value
}

function setMeta(db: DatabaseSync, key: string, value: string | number) {
  db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value))
}

function sessionResult(row: IndexSession): SearchResult {
  return {
    sessionId: row.id, title: row.title, directory: row.directory, timeUpdated: row.time_updated,
    isArchived: row.time_archived != null, isSubagent: !!row.is_subagent, isSideChat: !!row.is_sidechat,
    hitCount: 0, titleHighlights: [], snippets: [], matchedViaFuzzy: false, fuzzyTerms: [],
  }
}

function filters(request: SearchFilters) {
  const where: string[] = []
  const params: SQLInputValue[] = []
  if (request.scopeDirectory) {
    where.push("s.directory = ?")
    params.push(request.scopeDirectory)
  }
  if (request.includeArchived === false) where.push("s.time_archived IS NULL")
  if (!request.includeSubagents) where.push("s.is_subagent = 0")
  if (!request.includeSideChats) where.push("s.is_sidechat = 0")
  return { where: where.length ? where.join(" AND ") : "1", params }
}

export class SessionSearchIndex {
  private readonly writer: DatabaseSync
  private readonly reader: DatabaseSync
  private readonly alternatives = new Map<string, string[]>()
  private pending?: Promise<void>
  private rebuilding = false
  private closed = false
  private ready = false
  private syncedAt = 0
  private checkedAt = 0
  private error?: string

  constructor(private readonly options: {
    Database: typeof DatabaseSync
    sourcePath: string
    indexPath: string
  }) {
    const { Database, sourcePath, indexPath } = options
    if (sourcePath === indexPath || indexPath === ":memory:") throw new Error("Session search requires a separate cache file.")
    this.writer = new Database(indexPath)
    try {
      this.writer.exec("PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
      this.writer.exec("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)")
      if (getMeta(this.writer, "schema_version") !== schemaVersion || getMeta(this.writer, "source_db_path") !== sourcePath) {
        this.writer.exec("BEGIN IMMEDIATE")
        try {
          this.writer.exec(`
            DROP TABLE IF EXISTS docs_vocab; DROP TABLE IF EXISTS docs_fts;
            DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS sessions; DELETE FROM meta;
            ${createSchema}
          `)
          setMeta(this.writer, "schema_version", schemaVersion)
          setMeta(this.writer, "source_db_path", sourcePath)
          this.writer.exec("COMMIT")
        } catch (error) {
          this.writer.exec("ROLLBACK")
          throw error
        }
      }
      this.ready = getMeta(this.writer, "indexed") === "1"
      this.syncedAt = Number(getMeta(this.writer, "last_synced_at") ?? 0)
      this.reader = new Database(indexPath, { readOnly: true })
    } catch (error) {
      this.writer.close()
      throw error
    }
  }

  status(): IndexStatus {
    return { ready: this.ready, indexing: !!this.pending, lastSyncedAt: this.syncedAt, error: this.error }
  }

  refresh() {
    if (!this.pending && Date.now() - this.checkedAt >= 2_000) void this.sync().catch(() => {})
  }

  sync(rebuild = false): Promise<void> {
    if (this.closed) return Promise.reject(new Error("The session search index is closed."))
    if (this.pending && (!rebuild || this.rebuilding)) return this.pending
    this.rebuilding = rebuild
    this.error = undefined
    const previous = this.pending?.catch(() => {}) ?? Promise.resolve()
    const pending = previous.then(() => this.update(rebuild)).catch(error => {
      this.error = error instanceof Error ? error.message : String(error)
      throw error
    }).finally(() => {
      this.checkedAt = Date.now()
      if (this.pending === pending) {
        this.pending = undefined
        this.rebuilding = false
      }
    })
    this.pending = pending
    return pending
  }

  private async update(rebuild: boolean) {
    await pause()
    if (this.closed) return
    const source = new this.options.Database(this.options.sourcePath, { readOnly: true })
    try {
      source.exec("PRAGMA busy_timeout = 3000; BEGIN")
      const plans = sourcePlans(source)
      if (!plans.some(plan => plan.kind === "session")) throw new Error("No supported session table was found in the OpenCode database.")
      const writer = this.writer
      const schema = JSON.stringify(plans)
      const fresh = rebuild || !this.ready || getMeta(writer, "source_schema") !== schema
      writer.exec("BEGIN IMMEDIATE")
      try {
        if (fresh) writer.exec("DELETE FROM sessions")
        const upsertSession = writer.prepare(`
          INSERT INTO sessions(id, title, directory, parent_id, time_created, time_updated, time_archived, is_subagent, is_sidechat)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
            title = excluded.title, directory = excluded.directory, parent_id = excluded.parent_id,
            time_created = excluded.time_created, time_updated = excluded.time_updated,
            time_archived = excluded.time_archived, is_subagent = excluded.is_subagent, is_sidechat = excluded.is_sidechat
        `)
        const upsertDoc = writer.prepare(`
          INSERT INTO docs(doc_id, session_id, source, time_created, time_updated, text)
          VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(doc_id) DO UPDATE SET
            session_id = excluded.session_id, source = excluded.source, time_created = excluded.time_created,
            time_updated = excluded.time_updated, text = excluded.text
          WHERE docs.time_updated <> excluded.time_updated OR docs.text <> excluded.text
            OR docs.session_id <> excluded.session_id OR docs.source <> excluded.source OR docs.time_created <> excluded.time_created
        `)
        const deleteDoc = writer.prepare("DELETE FROM docs WHERE doc_id = ?")
        let processed = 0
        let yieldAt = performance.now() + 16
        for (const plan of plans.filter(plan => plan.kind === "session").concat(plans.filter(plan => plan.kind !== "session"))) {
          const mark = fresh ? 0 : Number(getMeta(writer, plan.marker) ?? 0)
          let latest = mark
          for (const value of source.prepare(plan.changed).iterate(mark)) {
            const row = value as SessionRow | DocumentRow
            latest = Math.max(latest, row.time_updated)
            if ("title" in row) {
              const { isSideChat, isSubagent } = classifySession(row)
              upsertSession.run(row.id, row.title ?? "", row.directory ?? "", row.parent_id,
                row.time_created, row.time_updated, row.time_archived, Number(isSubagent), Number(isSideChat))
              upsertDoc.run(`title:${row.id}`, row.id, "title", row.time_created, row.time_updated,
                [row.title, row.directory].filter(Boolean).join("\n"))
            } else {
              const doc = plan.kind === "message"
                ? { source: "user", text: extractUser(row.data) }
                : extractPart(row.type, row.data, !!row.user_part)
              if (doc?.text) upsertDoc.run(row.id, row.session_id, doc.source, row.time_created, row.time_updated, doc.text)
              else deleteDoc.run(row.id)
            }
            if (++processed % 32 === 0 && performance.now() >= yieldAt) {
              await pause()
              if (this.closed) throw new Error("The session search index is closed.")
              yieldAt = performance.now() + 16
            }
          }
          setMeta(writer, plan.marker, latest)
        }
        if (!fresh) {
          // OpenCode can remove old parts in a revert without advancing their timestamp. Reconcile keys from this snapshot.
          const sourceSessions = new Set<unknown>()
          const sourceDocs = new Set<unknown>()
          for (const plan of plans) {
            for (const row of source.prepare(plan.keys).iterate()) {
              if (plan.kind === "session") {
                sourceSessions.add(row.id)
                sourceDocs.add(`title:${row.id}`)
              } else sourceDocs.add(row.id)
            }
          }
          const deleteSession = writer.prepare("DELETE FROM sessions WHERE id = ?")
          for (const { id } of writer.prepare("SELECT id FROM sessions").all()) {
            if (!sourceSessions.has(id)) deleteSession.run(id)
          }
          for (const { doc_id } of writer.prepare("SELECT doc_id FROM docs").all()) {
            if (!sourceDocs.has(doc_id)) deleteDoc.run(doc_id)
          }
        }
        const now = Date.now()
        setMeta(writer, "source_schema", schema)
        setMeta(writer, "indexed", 1)
        setMeta(writer, "last_synced_at", now)
        writer.exec("COMMIT")
        this.ready = true
        this.error = undefined
        this.syncedAt = now
        this.alternatives.clear()
      } catch (error) {
        writer.exec("ROLLBACK")
        throw error
      }
    } finally {
      source.close()
    }
  }

  search(request: SearchRequest): SearchResponse {
    const start = performance.now()
    const results = this.ready ? this.results(request) : []
    return { results, elapsedMs: performance.now() - start, status: this.status() }
  }

  private results(request: SearchRequest): SearchResult[] {
    const plan = planQuery(request.query)
    const { where, params } = filters(request)
    const limit = Number.isFinite(request.limit) ? Math.max(1, Math.min(100, Math.trunc(request.limit!))) : 40
    if (!plan.length) {
      return (this.reader.prepare(`SELECT s.* FROM sessions s WHERE ${where}
        ORDER BY s.time_updated DESC, s.id LIMIT ?`).all(...params, limit) as IndexSession[]).map(sessionResult)
    }
    const vocab = this.reader.prepare(`
      SELECT term, doc FROM docs_vocab
      WHERE term >= ? AND term < ? AND length(term) BETWEEN ? AND ? LIMIT 2400
    `)
    const expanded = expandQuery(plan, token => {
      const cached = this.alternatives.get(token)
      if (cached) return cached
      const terms = fuzzyAlternatives(token, (prefix, min, max) =>
        vocab.all(prefix, `${prefix}\u{10ffff}`, min, max) as { term: string; doc: number }[])
      if (this.alternatives.size >= 256) this.alternatives.clear()
      this.alternatives.set(token, terms)
      return terms
    })
    const exact = ftsExpression(plan)
    const relaxed = ftsExpression(expanded)
    const fuzzy = exact !== relaxed
    const matches = this.reader.prepare(`
      WITH matched AS MATERIALIZED (
        SELECT rowid, bm25(docs_fts) AS relevance FROM docs_fts WHERE docs_fts MATCH ?
      ), ${fuzzy ? `direct AS MATERIALIZED (SELECT rowid FROM docs_fts WHERE docs_fts MATCH ?),` : ""}
      scored AS (
        SELECT d.rowid, d.session_id, d.time_created, s.time_updated, ${fuzzy ? "direct.rowid IS NULL" : "0"} AS fuzzy,
          (CASE d.source WHEN 'title' THEN 8 WHEN 'tool' THEN 0 ELSE 4 END)
          ${fuzzy ? "+ (CASE WHEN direct.rowid IS NULL THEN 0 ELSE 2 END)" : ""}
          + 2.0 * -matched.relevance / (1.0 - matched.relevance) AS score
        FROM matched JOIN docs d ON d.rowid = matched.rowid JOIN sessions s ON s.id = d.session_id
        ${fuzzy ? "LEFT JOIN direct ON direct.rowid = matched.rowid" : ""}
        WHERE ${where} ${request.includeTools === false ? "AND d.source <> 'tool'" : ""}
      ), ranked AS MATERIALIZED (
        SELECT *, COUNT(*) OVER (PARTITION BY session_id) AS hits,
          MIN(fuzzy) OVER (PARTITION BY session_id) AS session_fuzzy,
          ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY score DESC, time_created DESC, rowid) AS snippet
        FROM scored
      ), top AS (
        SELECT session_id, session_fuzzy, score FROM ranked WHERE snippet = 1
        ORDER BY session_fuzzy ASC, time_updated DESC, score DESC, session_id LIMIT ?
      )
      SELECT s.*, d.source, d.time_created, d.text, ranked.hits, ranked.fuzzy
      FROM top JOIN ranked USING(session_id) JOIN sessions s ON s.id = top.session_id
      JOIN docs d ON d.rowid = ranked.rowid WHERE ranked.snippet <= 2
      ORDER BY top.session_fuzzy ASC, s.time_updated DESC, top.score DESC, s.id, ranked.snippet
    `).all(...(fuzzy ? [relaxed, exact] : [exact]), ...params, limit) as Hit[]
    const results = new Map<string, SearchResult>()
    for (const hit of matches) {
      let result = results.get(hit.id)
      if (!result) {
        result = sessionResult(hit)
        result.hitCount = hit.hits
        result.titleHighlights = matchText(result.title, expanded).highlights
        results.set(hit.id, result)
      }
      const { text, highlights, fuzzyTerms } = makeSnippet(hit.text, expanded)
      result.snippets.push({ source: hit.source, text, highlights, timeCreated: hit.time_created })
      if (hit.fuzzy) {
        result.matchedViaFuzzy = true
        result.fuzzyTerms = [...new Set([...result.fuzzyTerms, ...fuzzyTerms])]
      }
    }
    return [...results.values()]
  }

  async close() {
    this.closed = true
    await this.pending?.catch(() => {})
    this.reader.close()
    this.writer.close()
  }
}
