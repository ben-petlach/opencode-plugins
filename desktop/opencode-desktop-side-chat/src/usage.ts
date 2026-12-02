import type { ModelInfo, ModelRef, SessionInfo, SessionMessageInfo, TokenUsageInfo } from "@opencode/client"

function tokenTotal(tokens: TokenUsageInfo) {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
}

export function latestContextUsage(messages: readonly SessionMessageInfo[], models: readonly ModelInfo[], revertMessageID?: string) {
  const end = revertMessageID === undefined ? messages.length : messages.findIndex(message => message.id === revertMessageID)
  if (end === -1) return
  for (let index = end - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.type === "compaction" && message.status === "completed") return
    if (message.type !== "assistant" || message.tokens === undefined) continue
    const { tokens, model } = message
    const total = tokenTotal(tokens)
    const modelInfo = models.find(item => item.providerID === model.providerID && item.id === model.id)
    const limit = modelInfo && modelInfo.limit.context > 0 ? modelInfo.limit.context : undefined
    const percent = limit === undefined ? undefined : Math.round((total / limit) * 100)
    return { total, limit, percent, tokens, model }
  }
}

export function shouldShowCost(input: { cost: number; sessionModel?: ModelRef; lastModel?: ModelRef; models: readonly ModelInfo[] }) {
  if (input.cost > 0) return true
  const ref = input.sessionModel ?? input.lastModel
  if (ref?.providerID === "opencode-go") return false
  const model = ref && input.models.find(item => item.providerID === ref.providerID && item.id === ref.id)
  return !model || model.cost.some(cost => cost.input > 0 || cost.output > 0 || cost.cache.read > 0 || cost.cache.write > 0)
}

export function formatTokensCompact(count: number) {
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: count >= 1_000_000 ? 1 : 0,
  }).format(count).toLowerCase()
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })

export function formatCostCompact(cost: number) {
  if (cost <= 0) return "$0.00"
  if (cost < 0.0001) return "<$0.0001"
  if (cost < 0.001) return `$${cost.toFixed(4)}`
  if (cost < 0.01) return `$${cost.toFixed(3)}`
  return usd.format(cost)
}

export function formatCostExact(cost: number) {
  if (cost <= 0) return "$0.00"
  if (cost < 0.01) return `$${cost.toFixed(5)}`
  if (cost < 1) return `$${cost.toFixed(4)}`
  return usd.format(cost)
}

export function sideChatUsage(input: {
  session?: SessionInfo
  totalCost: number
  messages: readonly SessionMessageInfo[]
  models: readonly ModelInfo[]
  workerCount: number
}) {
  const { session, totalCost, messages, models, workerCount } = input
  const context = latestContextUsage(messages, models, session?.revert?.messageID)
  if (!context && totalCost <= 0) return
  const ownCost = session?.cost ?? 0
  const workerCost = Math.max(0, totalCost - ownCost)
  const showCost = shouldShowCost({ cost: totalCost, sessionModel: session?.model, lastModel: context?.model, models })
  const tooltipRows: [string, string][] = []
  const detailRows: [string, string][] = []
  const label: string[] = []
  const aria: string[] = []

  if (context) {
    const { total, limit, percent, tokens } = context
    const count = total.toLocaleString("en-US")
    const limitText = limit?.toLocaleString("en-US")
    const proportion = percent === undefined ? "" : ` (${percent}%)`
    const contextRow: [string, string] = ["Context", limitText ? `${count} / ${limitText}${proportion}` : `${count} tokens`]
    label.push(`${formatTokensCompact(total)}${proportion}`)
    aria.push(`${count}${limitText ? ` of ${limitText}` : ""} context tokens${proportion}`)
    tooltipRows.push(contextRow)
    detailRows.push(contextRow)
    if (limitText) detailRows.push(["Context limit", `${limitText} tokens`])

    const breakdown = { Input: tokens.input, "Cache read": tokens.cache.read, "Cache write": tokens.cache.write,
      Output: tokens.output, Reasoning: tokens.reasoning }
    for (const [name, amount] of Object.entries(breakdown)) {
      const value = amount.toLocaleString("en-US")
      if (amount > 0 || name === "Input" || name === "Output") tooltipRows.push([name, value])
      detailRows.push([`${name} tokens`, value])
    }
  }

  const exactCost = formatCostExact(totalCost)
  if (showCost) {
    label.push(formatCostCompact(totalCost))
    aria.push(`${exactCost} total cost`)
    tooltipRows.push(["Cost", exactCost])
    if (workerCost > 0) tooltipRows.push(["Side / workers", `${formatCostExact(ownCost)} / ${formatCostExact(workerCost)}`])
  }
  detailRows.push(["Side chat cost", formatCostExact(ownCost)])
  if (workerCount > 0 || workerCost > 0) detailRows.push(["Workers cost", formatCostExact(workerCost)])
  detailRows.push(["Total cost (rolled into main chat)", exactCost])
  if (session?.tokens) detailRows.push(["Cumulative side chat tokens", tokenTotal(session.tokens).toLocaleString("en-US")])

  return { context, totalCost, ownCost, workerCost, showCost, label: label.join(" · "), tooltipRows, detailRows,
    ariaLabel: `Side chat usage: ${aria.join("; ")}` }
}
