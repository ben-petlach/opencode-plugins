import assert from "node:assert/strict"
import { test } from "node:test"
import { editDistance, expandQuery, ftsExpression, fuzzyAlternatives, makeSnippet, matchText, planQuery } from "../src/query"

const googleId = "1MYaPkD0UtZGLjJDclxijrs9zOENC3dX0aHbb9HrGgfc"
const notionId = "9acca8ddfd6e439594d6abc850210481"

test("recognizes Google resources and ignores Sheets tracking parameters", () => {
  for (const url of [
    `https://docs.google.com/spreadsheets/d/${googleId}/edit?gid=0&usp=sharing&ouid=12345678901234567890#gid=0`,
    `https://docs.google.com/document/d/${googleId}/edit`,
    `https://docs.google.com/presentation/d/${googleId}/view`,
    `https://drive.google.com/file/d/${googleId}/view`,
    `https://drive.google.com/open?id=${googleId}`,
    `https://example.com/object/${googleId}?view=full`,
  ]) {
    assert.equal(ftsExpression(planQuery(url)), `"${googleId.toLowerCase()}"`)
  }
  assert.equal(ftsExpression(planQuery(`https://docs.google.com/document/d/abc-123/edit`)), '"abc 123"')
})

test("recognizes compact and dashed Notion IDs and GitHub shorthand references", () => {
  const plan = planQuery(`https://my-team.notion.site/My-page-${notionId}?pvs=4`)
  assert.equal(ftsExpression(plan), `("${notionId}" OR "9acca8dd fd6e 4395 94d6 abc850210481")`)
  assert.deepEqual(matchText("UUID 9acca8dd-fd6e-4395-94d6-abc850210481", plan).highlights, [[5, 41]])
  const github = planQuery("https://github.com/the-org/my_repo/pull/123/files?foo=bar")
  assert.equal(ftsExpression(github), '("the org my repo pull 123" OR "the org my repo 123")')
  assert.deepEqual(matchText("see the-org/my_repo#123", github).highlights, [[4, 23]])
})

test("quotes arbitrary punctuation and uses prefix matching on words", () => {
  assert.equal(ftsExpression(planQuery('foo:bar "sales outr" -() *')), '"foo"* AND "bar"* AND "sales"* AND "outr"*')
  assert.equal(ftsExpression(planQuery('((((::! "*"))')), "")
  assert.equal(ftsExpression(planQuery("a NEAR b")), '"a" AND "near"* AND "b"')
})

test("matches a misspelling, first-character error and transposition with bounded vocabulary", () => {
  const vocabulary = (prefix: string, min: number, max: number) => ["partcenus", "partcensuz", "partcenter", "partnership"]
    .filter(term => term.startsWith(prefix) && term.length >= min && term.length <= max)
    .map(term => ({ term, doc: 1 }))
  assert.equal(editDistance("partcensus", "partcenssu"), 1)
  assert.ok(fuzzyAlternatives("partcensus", vocabulary).includes("partcenus"))
  assert.ok(fuzzyAlternatives("xartcensuz", vocabulary).includes("partcensuz"))
  assert.ok(fuzzyAlternatives("partcensuzz", vocabulary).includes("partcensuz"))
  assert.deepEqual(fuzzyAlternatives("part", vocabulary), [])
  const url = planQuery(`https://docs.google.com/spreadsheets/d/${googleId}/edit`)
  assert.equal(ftsExpression(expandQuery(url, () => ["alternate"])), ftsExpression(url))
})

test("snippets normalize whitespace and retain highlight offsets for both exact and fuzzy terms", () => {
  const plan = expandQuery(planQuery("PartCensus café"), word => word === "partcensus" ? ["partcenus"] : [])
  const snippet = makeSnippet(`${"unrelated context \n".repeat(22)}PartCenus\tcafe\u0301  🚀  ${" more context".repeat(36)}`, plan)
  assert.ok(snippet.text.startsWith("…"))
  assert.ok(snippet.text.endsWith("…"))
  assert.ok(snippet.text.length <= 172)
  assert.deepEqual(snippet.highlights.map(([start, end]) => snippet.text.slice(start, end)), ["PartCenus", "cafe\u0301"])
  assert.deepEqual(snippet.fuzzyTerms, ["PartCenus"])
  const prefix = matchText("Sales outreach", planQuery("sales outr"))
  assert.deepEqual(prefix.highlights, [[0, 5], [6, 10]])
})
