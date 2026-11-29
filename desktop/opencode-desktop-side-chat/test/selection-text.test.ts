import assert from "node:assert/strict"
import { test } from "node:test"
import { mentionPayload } from "../src/mentions.ts"
import { composePromptWithQuotes, createDraftQuote, formatQuoteBlock, quoteSnippet, MAX_QUOTE_LENGTH } from "../src/selection-text.ts"

test("draft quotes preserve the selection and accept an optional comment", () => {
  const text = "  selected\r\n    text"
  const quote = createDraftQuote(text, "  Why? \n")!
  assert.deepEqual(quote, { id: quote.id, text, comment: "Why?" })
  assert.ok(quote.id)
  assert.equal(createDraftQuote(text, " \n ")?.comment, undefined)
})

test("blank and oversized selections cannot create a draft quote", () => {
  assert.equal(createDraftQuote(" \n ", "A comment alone"), undefined)
  assert.equal(createDraftQuote("a".repeat(MAX_QUOTE_LENGTH + 1), ""), undefined)
  assert.ok(createDraftQuote("a".repeat(MAX_QUOTE_LENGTH), ""))
})

test("selected commands and multiline code remain quoted in the outgoing prompt", () => {
  const quote = createDraftQuote("/sidechat-new\n```js\nconst a = 1\n```", "")!
  assert.equal(composePromptWithQuotes("Explain this.", [quote]), "> /sidechat-new\n> ```js\n> const a = 1\n> ```\n\nExplain this.")
})

test("formatQuoteBlock quotes each line and normalizes Windows line breaks", () => {
  assert.equal(formatQuoteBlock({ text: "selected" }), "> selected")
  assert.equal(formatQuoteBlock({ text: "first\n\n  third" }), "> first\n> \n>   third")
  assert.equal(formatQuoteBlock({ text: "  first\r\n    second" }), ">   first\n>     second")
})

test("formatQuoteBlock keeps an annotation separate from its quote and ignores a blank comment", () => {
  assert.equal(formatQuoteBlock({ text: "selected", comment: "  Why?\nCan we simplify? \n" }),
    "> selected\n\nWhy?\nCan we simplify?")
  assert.equal(formatQuoteBlock({ text: "selected", comment: " \t\r\n " }), "> selected")
})

test("formatQuoteBlock enforces the limit on the original selected text", () => {
  assert.equal(formatQuoteBlock({ text: "", comment: "A comment alone" }), undefined)
  assert.equal(formatQuoteBlock({ text: " \n\t" }), undefined)
  assert.equal(formatQuoteBlock({ text: `${"x".repeat(MAX_QUOTE_LENGTH)} ` }), undefined)
  assert.equal(formatQuoteBlock({ text: "x".repeat(MAX_QUOTE_LENGTH) }), `> ${"x".repeat(MAX_QUOTE_LENGTH)}`)
})

test("composePromptWithQuotes sends a trimmed draft or a standalone annotation", () => {
  assert.equal(composePromptWithQuotes(" \nPlease check this. ", []), "Please check this.")
  assert.equal(composePromptWithQuotes(" \n", []), "")
  assert.equal(composePromptWithQuotes("", [{ text: "selected", comment: "What does this mean?" }]),
    "> selected\n\nWhat does this mean?")
})

test("composePromptWithQuotes lets a prompt follow one uncommented quote naturally", () => {
  assert.equal(composePromptWithQuotes("  What does this mean? ", [{ text: "selected" }]),
    "> selected\n\nWhat does this mean?")
  assert.equal(composePromptWithQuotes("  What does this mean? ", [{ text: "selected", comment: " \n " }]),
    "> selected\n\nWhat does this mean?")
})

test("composePromptWithQuotes separates annotated quotes from the trailing prompt", () => {
  assert.equal(composePromptWithQuotes("Compare them.", [
    { text: "First passage", comment: "Can we use this?" },
    { text: "Second\npassage", comment: "Does this conflict?" },
  ]), "> First passage\n\nCan we use this?\n\n---\n\n> Second\n> passage\n\nDoes this conflict?\n\n---\n\nCompare them.")
  assert.equal(composePromptWithQuotes("Please expand.", [{ text: "First", comment: "For context." }]),
    "> First\n\nFor context.\n\n---\n\nPlease expand.")
})

test("composePromptWithQuotes ignores invalid quotes when choosing separators", () => {
  const invalid = [{ text: " ", comment: "Ignore me" }, { text: "x".repeat(MAX_QUOTE_LENGTH + 1) }]
  assert.equal(composePromptWithQuotes("  draft  ", invalid), "draft")
  assert.equal(composePromptWithQuotes("draft", [...invalid, { text: "valid" }]), "> valid\n\ndraft")
})

test("quote snippets collapse whitespace and keep the ellipsis within the limit", () => {
  assert.equal(quoteSnippet(" first \r\n\t second  "), "first second")
  assert.equal(quoteSnippet("first second", 12), "first second")
  assert.equal(quoteSnippet("first second", 9), "first se…")
  assert.equal(quoteSnippet("x".repeat(73)), `${"x".repeat(71)}…`)
})

test("mentions appended to annotations span the exact text that is sent", () => {
  const body = composePromptWithQuotes("  Compare the references. ", [
    { text: "First passage 🔍", comment: "Check this." },
    { text: "Second passage" },
  ])
  const payload = mentionPayload(body, [
    { type: "file", value: "src/example.ts", label: "example.ts" },
    { type: "agent", value: "review", label: "review" },
    { type: "skill", value: "lookup", label: "lookup" },
  ])
  assert.equal(payload.text, `${body}\n\n@example.ts @review @lookup`)
  let start = body.length + 2
  for (const [span, text] of [
    [payload.files[0].mention, "@example.ts"],
    [payload.agents[0].mention, "@review"],
    [payload.skills[0].mention, "@lookup"],
  ] as const) {
    const end = start + text.length
    assert.deepEqual(span, { start, end, text })
    assert.equal(payload.text.slice(start, end), text)
    start = end + 1
  }
})
