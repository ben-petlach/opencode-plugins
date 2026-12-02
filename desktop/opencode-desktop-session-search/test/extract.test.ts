import assert from "node:assert/strict"
import { test } from "node:test"
import { classifySession, extractPart, extractUser, toolTextLimit } from "../src/extract"

test("uses displayed user text and lightweight attachment names, paths and URLs", () => {
  const data = {
    text: "Raw prompt",
    files: [{ name: "dashboard.png", data: "base64 contents" }],
    metadata: {
      displayText: "What the user wrote",
      attachments: [{ filename: "leads.csv", url: "https://files.example/leads.csv", path: "/workspace/leads.csv" }],
    },
  }
  const text = extractUser(JSON.stringify(data))
  assert.match(text, /^What the user wrote/)
  assert.match(text, /dashboard\.png/)
  assert.match(text, /https:\/\/files\.example\/leads\.csv/)
  assert.match(text, /\/workspace\/leads\.csv/)
  assert.doesNotMatch(text, /Raw prompt|base64 contents/)
  assert.equal(extractUser({ text: "Fallback" }), "Fallback")
  assert.equal(extractUser("{bad json"), "")
})

test("indexes assistant and legacy user text while skipping reasoning", () => {
  assert.deepEqual(extractPart("text", '{"text":"  Assistant reply  "}'), { source: "assistant", text: "Assistant reply" })
  assert.deepEqual(extractPart("text", { text: "Legacy prompt" }, true), { source: "user", text: "Legacy prompt" })
  assert.deepEqual(extractPart("file", { filename: "brief.md", url: "file:///workspace/brief.md" }, true), {
    source: "user", text: "brief.md file:///workspace/brief.md",
  })
  assert.equal(extractPart("reasoning", { text: "Private reasoning", reasoningEncryptedContent: "blob" }), undefined)
})

test("flattens tool inputs, typed content and structured output and errors", () => {
  const result = extractPart("tool", {
    name: "fetch",
    state: {
      input: { args: { source: "/workspace/source.ts" }, flags: [true, 9] },
      content: [{ type: "text", text: "Matched document" }, { type: "image", data: "inline image" }],
      output: { payload: ["https://files.example/file", { resource: "s3://example/item" }] },
      error: { message: "Unexpected response" },
    },
  })
  assert.equal(result?.source, "tool")
  for (const value of ["fetch", "/workspace/source.ts", "true", "9", "Matched document", "https://files.example/file", "s3://example/item", "Unexpected response"]) {
    assert.ok(result.text.includes(value), value)
  }
  assert.ok(!result.text.includes("inline image"))
  assert.equal(extractPart("tool", { tool: "legacy", state: { output: "plain output" } })?.text, "legacy\nplain output")
})

test("removes binary payloads and preserves links and identifiers in shortened tool output", () => {
  const url = "https://docs.google.com/document/d/1QVjsf69PR5D__-4Ro5xEo4DVjvYG9Rf/view"
  const binary = "aB0/".repeat(14_000)
  const rawBlob = "aB1+".repeat(50_000)
  const result = extractPart("tool", {
    name: "lookup",
    state: {
      input: { image: `data:image/png;base64,${binary}`, target: "/cwd/test.ts" },
      output: `start ${rawBlob} ${"long output ".repeat(1500)} ${url} ${"truncated ".repeat(2800)} last`,
    },
  })
  assert.ok(result)
  assert.ok(result.text.length <= toolTextLimit)
  assert.match(result.text, /\/cwd\/test\.ts/)
  assert.ok(result.text.includes(url))
  assert.match(result.text, /last$/)
  assert.doesNotMatch(result.text, /data:image|aB0\/aB0|aB1\+aB1/)
})

test("classifies archive, parent and both Side Chat metadata forms independently", () => {
  assert.deepEqual(classifySession({ parent_id: "", metadata: "{" }), {
    isArchived: false, isSubagent: false, isSideChat: false,
  })
  assert.deepEqual(classifySession({
    parent_id: "worker-parent", time_archived: 0, metadata: '{"sidechat":{"parentID":"chat-parent"}}',
  }), { isArchived: true, isSubagent: true, isSideChat: true })
  assert.equal(classifySession({ metadata: { desktopSideChatParent: "chat-parent" } }).isSideChat, true)
})
