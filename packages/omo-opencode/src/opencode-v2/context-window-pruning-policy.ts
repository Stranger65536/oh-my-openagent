import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { SessionRequestMessage } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { TRUNCATE_CONFIG } from "../hooks/anthropic-context-window-limit-recovery/types"

export const CONTEXT_WINDOW_PRUNING_HOOK = "anthropic-context-window-limit-recovery"
export const PRUNING_TARGET_TOKEN_RATIO = TRUNCATE_CONFIG.targetTokenRatio
export const PRUNING_CHARS_PER_TOKEN = TRUNCATE_CONFIG.charsPerToken
export const MEDIA_TOKEN_ESTIMATE = 1_500
const MEDIA_CHARS_ESTIMATE = MEDIA_TOKEN_ESTIMATE * PRUNING_CHARS_PER_TOKEN

export type ContextMessage = SessionRequestMessage

export type PruningTarget = {
  readonly targetTokens: number
  readonly tokensToReduce: number
  readonly targetBytesToRemove: number
}

export function shouldRegisterContextWindowPruning(
  config: OhMyOpenCodeConfig | undefined,
  workspaceID: string | undefined,
): boolean {
  if (!config || workspaceID !== undefined) return false
  if (config.disabled_hooks !== undefined && !Array.isArray(config.disabled_hooks)) return false
  return !config.disabled_hooks?.includes(CONTEXT_WINDOW_PRUNING_HOOK)
}

export function calculatePruningTarget(currentTokens: number, maxTokens: number): PruningTarget {
  const targetTokens = Math.floor(maxTokens * PRUNING_TARGET_TOKEN_RATIO)
  const tokensToReduce = currentTokens - targetTokens
  return { targetTokens, tokensToReduce, targetBytesToRemove: tokensToReduce * PRUNING_CHARS_PER_TOKEN }
}

export { resolveModelContextLimit as modelContextLimit } from "./model-context-limit"

function serializedChars(value: unknown): number {
  if (typeof value === "string") return value.length
  if (value === undefined || value === null) return 0
  try {
    const serialized = JSON.stringify(value)
    return typeof serialized === "string" ? serialized.length : 0
  } catch {
    return 0
  }
}

function partChars(part: unknown): number {
  if (!isPlainRecord(part)) return 0
  switch (part.type) {
    case "text":
    case "reasoning":
      return typeof part.text === "string" ? part.text.length : 0
    case "media":
    case "file":
      return MEDIA_CHARS_ESTIMATE
    case "tool-call":
      return (typeof part.name === "string" ? part.name.length : 0) + serializedChars(part.input)
    case "tool-result": {
      if (!isPlainRecord(part.result)) return 0
      if (part.result.type === "text") return serializedChars(part.result.value)
      if (part.result.type === "content" && Array.isArray(part.result.value)) {
        return part.result.value.reduce((sum: number, block: unknown) => {
          if (!isPlainRecord(block)) return sum
          if (block.type === "text" && typeof block.text === "string") return sum + block.text.length
          if (block.type === "media" || block.type === "file" || block.type === "image")
            return sum + MEDIA_CHARS_ESTIMATE
          return sum
        }, 0)
      }
      if (part.result.type === "json" || part.result.type === "error") return serializedChars(part.result.value)
      return 0
    }
    case "compaction":
      return typeof part.text === "string" ? part.text.length : 0
    default:
      return 0
  }
}

export function estimateRequestTokens(
  system: readonly unknown[],
  messages: readonly ContextMessage[],
  tools?: unknown,
): number {
  let chars = serializedChars(tools)
  if (Array.isArray(system)) {
    for (const part of system) {
      if (isPlainRecord(part) && typeof part.text === "string") chars += part.text.length
    }
  }
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!isPlainRecord(message) || !Array.isArray(message.content)) continue
      for (const part of message.content) chars += partChars(part)
    }
  }
  return chars === 0 ? 0 : Math.ceil(chars / PRUNING_CHARS_PER_TOKEN)
}
