const word = /[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\p{M}]*/gu
const opaqueId = /^[A-Za-z0-9_-]{16,256}$/
const googleId = /^[A-Za-z0-9_-]{1,256}$/
const notionId = /([a-f0-9]{8})-?([a-f0-9]{4})-?([a-f0-9]{4})-?([a-f0-9]{4})-?([a-f0-9]{12})$/i
const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
const trackingParams = new Set(["gid", "usp", "ouid", "view", "edit"])

type Term = { words: string[]; prefix?: boolean; fuzzy?: string }
export type QueryPlan = Term[][]
export type Highlight = [number, number]
export type Vocabulary = (prefix: string, minLength: number, maxLength: number) => { term: string; doc: number }[]

function normalize(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
}

function words(text: string) {
  return Array.from(text.matchAll(word), match => normalize(match[0]))
}

function phrases(...texts: string[]): QueryPlan {
  return [texts.map(text => ({ words: words(text) })).filter(term => term.words.length)]
}

function decode(text: string) {
  try { return decodeURIComponent(text) } catch { return text }
}

function urlQuery(url: URL): QueryPlan {
  const host = url.hostname.toLowerCase()
  const path = url.pathname.split("/").filter(Boolean).map(decode)
  if (/^(docs|drive)\.google\.com$/.test(host)) {
    const position = path.indexOf("d")
    const id = path[position + (path[position + 1] === "e" ? 2 : 1)]
    if (position >= 0 && id && googleId.test(id)) return phrases(id)
    const parameter = url.searchParams.get("id")
    if (parameter && googleId.test(parameter)) return phrases(parameter)
  }
  if (host === "github.com" || host === "www.github.com") {
    const [owner, repo, section, number] = path
    if (owner && repo) {
      const repository = `${owner}/${repo}`
      if ((section === "issues" || section === "pull") && /^\d+$/.test(number ?? "")) {
        return phrases(`${repository}/${section}/${number}`, `${repository}#${number}`)
      }
      return phrases(repository)
    }
  }
  if (/(^|\.)notion\.(so|site)$/.test(host)) {
    const id = path.at(-1)?.match(notionId) ?? url.searchParams.get("p")?.match(notionId)
    if (id) return phrases(id.slice(1).join(""), id.slice(1).join("-"))
  }
  const id = path.findLast(segment => opaqueId.test(segment))
    ?? [...url.searchParams].find(([key, value]) => !trackingParams.has(key.toLowerCase()) && opaqueId.test(value))?.[1]
  return id ? phrases(id) : words([host, ...path].join(" ")).slice(0, 12).map(word => [{ words: [word] }])
}

function looksOpaque(text: string) {
  return opaqueId.test(text) && /[0-9_-]/.test(text)
}

export function planQuery(raw: string): QueryPlan {
  const text = raw.trim().slice(0, 2048)
  const url = text.match(/^<?(https?:\/\/[^\s<>]+)>?$/i)?.[1]
  if (url) {
    try { return urlQuery(new URL(url)) } catch { /* An incomplete URL is searchable as text. */ }
  }
  if (looksOpaque(text)) return phrases(text)
  return [...new Set(words(text))].slice(0, 12).map(word => [{
    words: [word], prefix: word.length >= 3 && !looksOpaque(word),
  }])
}

export function ftsExpression(plan: QueryPlan) {
  return plan.filter(group => group.length).map(group => {
    const choices = group.map(term => `"${term.words.join(" ")}"${term.prefix ? "*" : ""}`)
    return choices.length === 1 ? choices[0] : `(${choices.join(" OR ")})`
  }).join(" AND ")
}

// Optimal string alignment distance, including adjacent transpositions.
export function editDistance(left: string, right: string) {
  let beforePrevious: number[] = []
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let i = 1; i <= left.length; i++) {
    const current = [i]
    for (let j = 1; j <= right.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + Number(left[i - 1] !== right[j - 1]))
      if (i > 1 && j > 1 && left[i - 2] === right[j - 1] && left[i - 1] === right[j - 2]) {
        current[j] = Math.min(current[j], beforePrevious[j - 2] + 1)
      }
    }
    beforePrevious = previous
    previous = current
  }
  return previous[right.length]
}

export function fuzzyAlternatives(token: string, vocabulary: Vocabulary): string[] {
  if (token.length < 5 || token.length > 64) return []
  const maxDistance = token.length < 8 ? 1 : 2
  const seen = new Set<string>()
  const candidates: { term: string; doc: number; distance: number }[] = []
  function lookup(prefix: string) {
    for (const candidate of vocabulary(prefix, token.length - maxDistance, token.length + maxDistance)) {
      if (seen.has(candidate.term) || candidate.term.startsWith(token) || !/^[\p{L}\p{N}\p{Co}\p{M}]+$/u.test(candidate.term)) continue
      seen.add(candidate.term)
      const distance = editDistance(token, candidate.term)
      if (distance <= maxDistance) candidates.push({ ...candidate, distance })
    }
  }
  const prefix = token.slice(0, 2)
  lookup(prefix)
  if (!candidates.some(candidate => candidate.distance === 1)) {
    // Probe bounded vocabulary ranges for changes near the start, rather than scanning the vocabulary.
    const prefixes = new Set([token.slice(1, 3), token[1] + token[0], token[0] + token.slice(2, 4)])
    for (const char of alphabet) {
      prefixes.add(char + token.slice(1, 3))
      prefixes.add(char + prefix)
      prefixes.add(token[0] + char + token.slice(2, 4))
      prefixes.add(token[0] + char + token.slice(1, 3))
    }
    prefixes.delete(prefix)
    for (const prefix of prefixes) lookup(prefix)
  }
  return candidates.sort((a, b) => a.distance - b.distance || b.doc - a.doc || a.term.localeCompare(b.term))
    .slice(0, 8).map(candidate => candidate.term)
}

export function expandQuery(plan: QueryPlan, alternatives: (token: string) => readonly string[]): QueryPlan {
  return plan.map(group => group.flatMap(term => [
    term,
    ...(term.prefix ? alternatives(term.words[0]).map(word => ({ words: [word], fuzzy: word })) : []),
  ]))
}

export function matchText(text: string, plan: QueryPlan) {
  const tokens = Array.from(text.matchAll(word), match => ({
    start: match.index, end: match.index + match[0].length, word: normalize(match[0]),
  }))
  const highlights: Highlight[] = []
  const fuzzyTerms = new Set<string>()
  const terms = plan.flat()
  for (const [index, token] of tokens.entries()) {
    for (const term of terms) {
      if (!term.words.every((word, offset) => {
        const candidate = tokens[index + offset]?.word
        return term.prefix ? candidate?.startsWith(word) : candidate === word
      })) continue
      const end = term.prefix
        ? token.start + (wordPrefixLength(text.slice(token.start, token.end), term.words[0].length))
        : tokens[index + term.words.length - 1].end
      const previous = highlights.at(-1)
      if (previous && token.start < previous[1]) previous[1] = Math.max(previous[1], end)
      else highlights.push([token.start, end])
      if (term.fuzzy) fuzzyTerms.add(text.slice(token.start, end))
    }
  }
  return { highlights, fuzzyTerms: [...fuzzyTerms] }
}

function wordPrefixLength(text: string, target: number) {
  // The decomposed combining marks belong with their preceding character.
  let end = 0
  for (const [segment] of text.matchAll(/.\p{M}*/gu)) {
    end += segment.length
    if (normalize(text.slice(0, end)).length >= target) break
  }
  return end
}

export function makeSnippet(value: string, plan: QueryPlan, limit = 172) {
  const clean = value.replace(/\s+/gu, " ").trim()
  const { highlights, fuzzyTerms } = matchText(clean, plan)
  const match = highlights[0]?.[0] ?? 0
  let start = clean.length > limit ? Math.max(0, Math.min(match - 45, clean.length - limit + 1)) : 0
  const boundary = clean.indexOf(" ", start)
  if (start && boundary >= start && boundary < Math.min(start + 14, match)) start = boundary + 1
  const leading = start ? "…" : ""
  let end = Math.min(clean.length, start + limit - leading.length)
  if (end < clean.length) {
    const boundary = clean.lastIndexOf(" ", --end)
    if (boundary >= end - 12) end = boundary
  }
  const text = leading + clean.slice(start, end) + (end < clean.length ? "…" : "")
  return {
    text,
    highlights: highlights.filter(([a, b]) => a < end && b > start)
      .map(([a, b]): Highlight => [Math.max(0, a - start) + leading.length, Math.min(end, b) - start + leading.length]),
    fuzzyTerms,
  }
}
