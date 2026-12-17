import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Result } from "@opencode/plugin/promise/tool"
import {
  CHARS_PER_TOKEN_ESTIMATE,
  CONTEXT_WINDOW_TRUNCATION_NOTICE,
  truncateToTokenLimit,
} from "../shared/token-limit-truncator"

export const CONTEXT_WINDOW_EXHAUSTED_MESSAGE = "[Output suppressed - context window exhausted]"
export const CONTEXT_USAGE_TIMEOUT_MS = 5_000

export type ModelRef = { readonly providerID: string; readonly id: string }

export type ContextWindowUsage = {
  readonly usedTokens: number
  readonly remainingTokens: number
  readonly usagePercentage: number
}

export type MeasuredAssistant = {
  readonly usedTokens: number
  readonly model?: ModelRef
}

function finitePositive(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

export function readModelRef(value: unknown): ModelRef | undefined {
  if (!isPlainRecord(value)) return undefined
  if (typeof value.providerID !== "string" || value.providerID.length === 0) return undefined
  if (typeof value.id !== "string" || value.id.length === 0) return undefined
  return { providerID: value.providerID, id: value.id }
}

function readUsedTokens(value: unknown): number | undefined {
  if (!isPlainRecord(value)) return undefined
  const cache = isPlainRecord(value.cache) ? value.cache : undefined
  const fields = [value.input, value.output, cache?.read, cache?.write]
  if (!fields.some((field) => typeof field === "number" && Number.isFinite(field))) return undefined
  return (
    finitePositive(value.input) +
    finitePositive(value.output) +
    finitePositive(cache?.read) +
    finitePositive(cache?.write)
  )
}

export function latestMeasuredAssistant(messages: readonly unknown[]): MeasuredAssistant | undefined {
  if (!Array.isArray(messages)) return undefined
  // The active assistant step has no tokens during its tool hooks; keep scanning past it.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!isPlainRecord(message) || message.type !== "assistant") continue
    const usedTokens = readUsedTokens(message.tokens)
    if (usedTokens === undefined) continue
    const model = readModelRef(message.model)
    return model ? { usedTokens, model } : { usedTokens }
  }
  return undefined
}

export { resolveModelContextLimit as resolveContextLimit } from "./model-context-limit"

export function computeContextWindowUsage(usedTokens: number, contextLimit: number): ContextWindowUsage | undefined {
  if (!Number.isFinite(contextLimit) || contextLimit <= 0) return undefined
  const safeUsed = finitePositive(usedTokens)
  return {
    usedTokens: safeUsed,
    remainingTokens: contextLimit - safeUsed,
    usagePercentage: safeUsed / contextLimit,
  }
}

export function effectiveOutputTokenLimit(targetMaxTokens: number, usage: ContextWindowUsage | undefined): number {
  if (!usage) return targetMaxTokens
  return Math.min(usage.remainingTokens * 0.5, targetMaxTokens)
}

export function resultText(content: Result["content"]): string | undefined {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return undefined
  let found = false
  let text = ""
  for (const part of content) {
    if (part.type !== "text") continue
    found = true
    text += part.text
  }
  return found ? text : undefined
}

export function truncateResultContent(content: Result["content"], maxTokens: number): Result["content"] {
  if (content === undefined) return content
  const text =
    typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("")
  const maxChars = maxTokens * CHARS_PER_TOKEN_ESTIMATE
  if (text.length <= maxChars || CONTEXT_WINDOW_TRUNCATION_NOTICE.test(text)) return content

  const { result } = truncateToTokenLimit(text, maxTokens)
  const notice = CONTEXT_WINDOW_TRUNCATION_NOTICE.exec(result)
  if (!notice) return content

  // The V1 formatter may retain oversized header lines or split a surrogate pair.
  const cut = Math.max(0, Math.min(notice.index, maxChars - notice[0].length))
  const prefix = result.slice(0, cut).replace(/[\uD800-\uDBFF]$/, "")
  if (typeof content === "string") return prefix + notice[0]

  const parts: (typeof content)[number][] = []
  let remaining = prefix.length
  let suffix = notice[0]
  for (const part of content) {
    if (part.type !== "text") {
      parts.push(part)
    } else if (part.text.length <= remaining) {
      parts.push(part)
      remaining -= part.text.length
    } else if (suffix) {
      parts.push({ ...part, text: part.text.slice(0, remaining) + suffix })
      remaining = 0
      suffix = ""
    }
  }
  return parts
}

export function suppressResultContent(content: Result["content"]): Result["content"] {
  if (typeof content === "string") return CONTEXT_WINDOW_EXHAUSTED_MESSAGE
  if (!Array.isArray(content)) return content
  const parts: (typeof content)[number][] = []
  let inserted = false
  for (const part of content) {
    if (part.type !== "text") {
      parts.push(part)
    } else if (!inserted) {
      parts.push({ ...part, text: CONTEXT_WINDOW_EXHAUSTED_MESSAGE })
      inserted = true
    }
  }
  return inserted ? parts : content
}
