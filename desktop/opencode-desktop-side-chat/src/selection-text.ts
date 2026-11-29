// Match OpenCode's quote length limit. Reject rather than silently shorten selected text.
export const MAX_QUOTE_LENGTH = 20_000

export type DraftQuote = {
  id: string
  text: string
  comment?: string
}

export function createDraftQuote(text: string, comment: string): DraftQuote | undefined {
  if (!text.trim() || text.length > MAX_QUOTE_LENGTH) return undefined
  return { id: crypto.randomUUID(), text, comment: comment.trim() || undefined }
}

export function formatQuoteBlock(quote: Pick<DraftQuote, "text" | "comment">): string | undefined {
  const { text } = quote
  if (!text.trim() || text.length > MAX_QUOTE_LENGTH) return undefined
  const block = text.split(/\r?\n/).map(line => `> ${line}`).join("\n")
  const comment = quote.comment?.trim()
  return comment ? `${block}\n\n${comment}` : block
}

export function composePromptWithQuotes(draft: string, quotes: readonly Pick<DraftQuote, "text" | "comment">[]): string {
  const text = draft.trim()
  const blocks = quotes.flatMap(quote => {
    const block = formatQuoteBlock(quote)
    return block === undefined ? [] : [{ block, hasComment: !!quote.comment?.trim() }]
  })
  if (!blocks.length) return text
  if (blocks.length === 1 && !blocks[0].hasComment && text) return `${blocks[0].block}\n\n${text}`
  return [...blocks.map(item => item.block), ...(text ? [text] : [])].join("\n\n---\n\n")
}

export function quoteSnippet(text: string, max = 72): string {
  const snippet = text.replace(/\s+/g, " ").trim()
  if (max <= 0) return ""
  return snippet.length > max ? `${snippet.slice(0, max - 1)}…` : snippet
}
