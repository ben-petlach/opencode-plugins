import { Ipc } from "@opencode/plugin/gui"
import { Schema } from "effect"

export const Preferences = Schema.Struct({
  thisWorkspace: Schema.Boolean,
  includeTools: Schema.Boolean,
  includeArchived: Schema.Boolean,
  includeSubagents: Schema.Boolean,
  includeSideChats: Schema.Boolean,
})

export const defaultPreferences: typeof Preferences.Type = {
  thisWorkspace: false,
  includeTools: true,
  includeArchived: true,
  includeSubagents: false,
  includeSideChats: false,
}

const Status = Schema.Struct({
  ready: Schema.Boolean,
  indexing: Schema.Boolean,
  lastSyncedAt: Schema.Number,
  error: Schema.optional(Schema.String),
})
const Highlight = Schema.Tuple([Schema.Number, Schema.Number])
const Snippet = Schema.Struct({
  source: Schema.Literals(["title", "user", "assistant", "tool"]),
  text: Schema.String,
  highlights: Schema.Array(Highlight),
  timeCreated: Schema.Number,
})
const Result = Schema.Struct({
  sessionId: Schema.String,
  title: Schema.String,
  directory: Schema.String,
  timeUpdated: Schema.Number,
  isArchived: Schema.Boolean,
  isSubagent: Schema.Boolean,
  isSideChat: Schema.Boolean,
  titleHighlights: Schema.Array(Highlight),
  hitCount: Schema.Number,
  snippets: Schema.Array(Snippet),
  matchedViaFuzzy: Schema.Boolean,
  fuzzyTerms: Schema.Array(Schema.String),
})
const Response = Schema.Struct({
  results: Schema.Array(Result),
  elapsedMs: Schema.Number,
  status: Status,
})

export const SessionSearch = Ipc.define({
  id: "opencode-desktop-session-search.search",
  methods: {
    search: {
      input: Schema.Struct({
        query: Schema.String,
        limit: Schema.optional(Schema.Number),
        scopeDirectory: Schema.optional(Schema.String),
        includeTools: Schema.optional(Schema.Boolean),
        includeArchived: Schema.optional(Schema.Boolean),
        includeSubagents: Schema.optional(Schema.Boolean),
        includeSideChats: Schema.optional(Schema.Boolean),
      }),
      output: Response,
    },
    status: { output: Status },
    reindex: { output: Status },
  },
})

export type FilterPreferences = typeof Preferences.Type
export type DialogResult = typeof Result.Type
export type DialogResponse = typeof Response.Type
