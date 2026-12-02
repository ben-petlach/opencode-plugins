import assert from "node:assert/strict"
import { test } from "node:test"
import type { ModelInfo, ModelRef, SessionInfo, SessionMessageInfo, TokenUsageInfo } from "@opencode/client"
import { formatCostCompact, formatCostExact, formatTokensCompact, latestContextUsage, shouldShowCost, sideChatUsage } from "../src/usage.ts"

const ref = { providerID: "provider", id: "model" }
const go = { ...ref, providerID: "opencode-go" }
const tokens = { input: 2_000, output: 1_000, reasoning: 500, cache: { read: 20_000, write: 500 } }
const free = { input: 0, output: 0, cache: { read: 0, write: 0 } }
const freeTokens = { ...free, input: 850, reasoning: 0 }

function model(extra: Partial<ModelInfo> = {}): ModelInfo {
  return { ...ref, modelID: ref.id, name: "Model", enabled: false, status: "deprecated", time: { released: 0 },
    capabilities: { tools: false, input: [], output: [] }, variants: [], cost: [], limit: { context: 200_000, output: 0 }, ...extra }
}

function reply(id: string, usage?: TokenUsageInfo, model: ModelRef = ref): SessionMessageInfo {
  return { id, type: "assistant", agent: "build", model, content: [], time: { created: 1 }, tokens: usage }
}

function compact(id: string, status: "running" | "completed"): SessionMessageInfo {
  return { id, type: "compaction", status, reason: "auto", summary: "", time: { created: 1 } }
}

const session: SessionInfo = { id: "side", projectID: "project", location: { directory: "/tmp" },
  time: { created: 1, updated: 1 }, cost: 0.002, model: ref, tokens: { ...tokens, input: 12_000 } }

test("context uses the latest measured assistant step and the exact provider and model, even when disabled", () => {
  const messages = [reply("older", { ...tokens, input: 30_000 }), reply("latest", tokens), reply("pending")]
  const models = [model({ providerID: "other", limit: { context: 1_000, output: 0 } }), model()]
  assert.deepEqual(latestContextUsage(messages, models), { total: 24_000, limit: 200_000, percent: 12, tokens, model: ref })
  assert.equal(latestContextUsage(messages, [model({ limit: { context: 17_000, output: 0 } })])?.percent, 141)
  for (const missingLimit of [[], [model({ limit: { context: 0, output: 0 } })]]) {
    assert.deepEqual(latestContextUsage(messages, missingLimit), { total: 24_000, limit: undefined, percent: undefined, tokens, model: ref })
  }
})

test("completed compaction resets context while running compaction leaves it available", () => {
  const messages = [reply("before", tokens), compact("running", "running")]
  assert.equal(latestContextUsage(messages, [])?.total, 24_000)
  messages.push(compact("completed", "completed"), reply("pending"))
  assert.equal(latestContextUsage(messages, []), undefined)
  messages.push(reply("after", { ...tokens, input: 3_000 }))
  assert.equal(latestContextUsage(messages, [])?.total, 25_000)
})

test("revert excludes the boundary and later messages, or hides context when the boundary is not loaded", () => {
  const messages = [reply("before", tokens), reply("boundary", freeTokens), compact("completed", "completed"), reply("after", freeTokens)]
  assert.equal(latestContextUsage(messages, [], "boundary")?.total, 24_000)
  assert.equal(latestContextUsage(messages, [], "before"), undefined)
  assert.equal(latestContextUsage(messages, [], "missing"), undefined)
  assert.equal(latestContextUsage([reply("pending")], []), undefined)
  assert.equal(latestContextUsage([], []), undefined)
})

test("cost visibility honors positive totals, the session model, Go, and any paid pricing tier", () => {
  assert.equal(shouldShowCost({ cost: 0.001, sessionModel: go, models: [] }), true)
  assert.equal(shouldShowCost({ cost: 0, sessionModel: go, lastModel: ref, models: [] }), false)
  assert.equal(shouldShowCost({ cost: 0, lastModel: go, models: [] }), false)
  assert.equal(shouldShowCost({ cost: 0, sessionModel: ref, lastModel: go, models: [] }), true)
  assert.equal(shouldShowCost({ cost: 0, sessionModel: ref, models: [model({ cost: [free] })] }), false)
  assert.equal(shouldShowCost({ cost: 0, sessionModel: ref, models: [model()] }), false)
  for (const paid of [{ ...free, input: 1 }, { ...free, output: 1 }, { ...free, cache: { read: 1, write: 0 } },
    { ...free, cache: { read: 0, write: 1 } }]) {
    assert.equal(shouldShowCost({ cost: 0, sessionModel: ref, models: [model({ cost: [free, paid] })] }), true)
  }
})

test("compact and exact formatting keep sub-cent costs legible", () => {
  assert.deepEqual([850, 12_000, 1_300_000].map(formatTokensCompact), ["850", "12k", "1.3m"])
  const costs = [-1, 0, 0.00009, 0.0001, 0.00089, 0.001, 0.0041, 0.01, 0.125, 1, 1234.5]
  assert.deepEqual(costs.map(formatCostCompact),
    ["$0.00", "$0.00", "<$0.0001", "$0.0001", "$0.0009", "$0.001", "$0.004", "$0.01", "$0.13", "$1.00", "$1,234.50"])
  assert.deepEqual(costs.map(formatCostExact),
    ["$0.00", "$0.00", "$0.00009", "$0.00010", "$0.00089", "$0.00100", "$0.00410", "$0.0100", "$0.1250", "$1.00", "$1,234.50"])
})

test("the readout presents context, per-turn usage, side and worker costs, and cumulative tokens", () => {
  const usage = sideChatUsage({ session, totalCost: 0.006, messages: [reply("latest", tokens)], models: [model()], workerCount: 2 })
  assert.ok(usage)
  assert.equal(usage.label, "24k (12%) · $0.006")
  assert.equal(usage.ariaLabel, "Side chat usage: 24,000 of 200,000 context tokens (12%); $0.00600 total cost")
  assert.deepEqual([usage.totalCost, usage.ownCost, usage.workerCost], [0.006, 0.002, 0.004])
  assert.deepEqual(Object.fromEntries(usage.tooltipRows), {
    Context: "24,000 / 200,000 (12%)", Input: "2,000", "Cache read": "20,000", "Cache write": "500",
    Output: "1,000", Reasoning: "500", Cost: "$0.00600", "Side / workers": "$0.00200 / $0.00400",
  })
  assert.deepEqual(Object.fromEntries(usage.detailRows), {
    Context: "24,000 / 200,000 (12%)", "Context limit": "200,000 tokens", "Input tokens": "2,000",
    "Cache read tokens": "20,000", "Cache write tokens": "500", "Output tokens": "1,000", "Reasoning tokens": "500",
    "Side chat cost": "$0.00200", "Workers cost": "$0.00400", "Total cost (rolled into main chat)": "$0.00600",
    "Cumulative side chat tokens": "34,000",
  })
})

test("unused chats have no readout; context-only and cost-only chats still have useful details", () => {
  const empty = { totalCost: 0, messages: [], models: [], workerCount: 0 }
  assert.equal(sideChatUsage(empty), undefined)
  const contextOnly = sideChatUsage({ ...empty, workerCount: 1, messages: [reply("latest", freeTokens, go)] })
  assert.ok(contextOnly)
  assert.equal(contextOnly.showCost, false)
  assert.equal(contextOnly.label, "850")
  assert.deepEqual(contextOnly.tooltipRows, [["Context", "850 tokens"], ["Input", "850"], ["Output", "0"]])
  assert.equal(Object.fromEntries(contextOnly.detailRows)["Workers cost"], "$0.00")
  assert.equal(Object.fromEntries(contextOnly.detailRows)["Reasoning tokens"], "0")
  assert.equal(Object.fromEntries(contextOnly.detailRows)["Context limit"], undefined)

  const costOnly = sideChatUsage({ ...empty, session: { ...session, revert: { messageID: "missing" } },
    totalCost: 0.001, messages: [reply("latest", tokens)] })
  assert.ok(costOnly)
  assert.equal(costOnly.label, "$0.001")
  assert.equal(costOnly.workerCost, 0)
  assert.deepEqual(costOnly.tooltipRows, [["Cost", "$0.00100"]])
})
