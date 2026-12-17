import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import { TRUNCATION_MESSAGE } from "../hooks/anthropic-context-window-limit-recovery/storage-paths"
import { calculatePruningTarget, estimateRequestTokens, type ContextMessage } from "./context-window-pruning-policy"

export const PRUNING_NOTICE = TRUNCATION_MESSAGE

type ContextPart = ContextMessage["content"][number]
type CandidateKind = "text" | "tool-result-text" | "tool-result-content"
type Candidate = {
  readonly kind: CandidateKind
  readonly messageIndex: number
  readonly partIndex: number
  readonly blockIndex?: number
  readonly size: number
}

export type AggressivePruningResult = {
  readonly messages: ContextMessage[]
  readonly changed: boolean
  readonly truncatedCount: number
  readonly bytesRemoved: number
  readonly targetBytesToRemove: number
  readonly estimatedTokens: number
  readonly maxTokens: number
  readonly sufficient: boolean
}

function isTruncatable(value: unknown): value is string {
  return typeof value === "string" && value !== PRUNING_NOTICE && value.length > PRUNING_NOTICE.length
}

function collectCandidates(messages: readonly ContextMessage[]): Candidate[] {
  const candidates: Candidate[] = []
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex]
    if (!isPlainRecord(message) || !Array.isArray(message.content)) continue
    const isToolMessage = message.role === "tool"
    for (let partIndex = 0; partIndex < message.content.length; partIndex += 1) {
      const part = message.content[partIndex]
      if (!isPlainRecord(part)) continue
      if (isToolMessage && part.type === "text" && isTruncatable(part.text)) {
        candidates.push({ kind: "text", messageIndex, partIndex, size: part.text.length })
      } else if (part.type === "tool-result" && isPlainRecord(part.result)) {
        if (part.result.type === "text" && isTruncatable(part.result.value)) {
          candidates.push({ kind: "tool-result-text", messageIndex, partIndex, size: part.result.value.length })
        } else if (part.result.type === "content" && Array.isArray(part.result.value)) {
          for (let blockIndex = 0; blockIndex < part.result.value.length; blockIndex += 1) {
            const block = part.result.value[blockIndex]
            if (isPlainRecord(block) && block.type === "text" && isTruncatable(block.text)) {
              candidates.push({
                kind: "tool-result-content",
                messageIndex,
                partIndex,
                blockIndex,
                size: block.text.length,
              })
            }
          }
        }
      }
    }
  }
  return candidates.sort(
    (a, b) =>
      b.size - a.size ||
      a.messageIndex - b.messageIndex ||
      a.partIndex - b.partIndex ||
      (a.blockIndex ?? 0) - (b.blockIndex ?? 0),
  )
}

function candidateKey(candidate: Candidate): string {
  return `${candidate.messageIndex}:${candidate.partIndex}:${candidate.blockIndex ?? "p"}`
}

function unchangedPruning(
  messages: readonly ContextMessage[],
  estimatedTokens: number,
  maxTokens: number,
  targetBytesToRemove: number,
  sufficient: boolean,
): AggressivePruningResult {
  return {
    messages: messages as ContextMessage[],
    changed: false,
    truncatedCount: 0,
    bytesRemoved: 0,
    targetBytesToRemove,
    estimatedTokens,
    maxTokens,
    sufficient,
  }
}

function replacePart(
  part: unknown,
  partIndex: number,
  messageIndex: number,
  selected: Map<string, Candidate>,
): { part: ContextPart; changed: boolean } {
  const direct = selected.get(`${messageIndex}:${partIndex}:p`)
  if (direct?.kind === "text") {
    return { part: { ...(part as Record<string, unknown>), text: PRUNING_NOTICE } as ContextPart, changed: true }
  }
  if (direct?.kind === "tool-result-text" && isPlainRecord(part) && isPlainRecord(part.result)) {
    return { part: { ...part, result: { ...part.result, value: PRUNING_NOTICE } } as ContextPart, changed: true }
  }
  if (!isPlainRecord(part) || part.type !== "tool-result" || !isPlainRecord(part.result)) {
    return { part: part as ContextPart, changed: false }
  }
  if (part.result.type !== "content" || !Array.isArray(part.result.value)) {
    return { part: part as ContextPart, changed: false }
  }
  let blockChanged = false
  const nextBlocks = part.result.value.map((block, blockIndex) => {
    if (!selected.has(`${messageIndex}:${partIndex}:${blockIndex}`)) return block
    blockChanged = true
    return isPlainRecord(block) ? { ...block, text: PRUNING_NOTICE } : block
  })
  if (!blockChanged) return { part: part as ContextPart, changed: false }
  return { part: { ...part, result: { ...part.result, value: nextBlocks } } as ContextPart, changed: true }
}

// shortcut: request-time aggressive pruning replaces oversized outgoing tool-result payloads with the V1 notice; persisted tool parts and V1 summarize retry loops stay unsupported.
export function pruneAggressiveOutputs(params: {
  system: readonly unknown[]
  messages: readonly ContextMessage[]
  tools?: unknown
  maxTokens: number
}): AggressivePruningResult {
  const { system, messages, tools, maxTokens } = params
  const estimatedTokens = estimateRequestTokens(system, messages, tools)
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    return unchangedPruning(messages, estimatedTokens, maxTokens, 0, false)
  }
  if (estimatedTokens <= maxTokens) return unchangedPruning(messages, estimatedTokens, maxTokens, 0, true)
  const target = calculatePruningTarget(estimatedTokens, maxTokens)
  if (target.targetBytesToRemove <= 0) return unchangedPruning(messages, estimatedTokens, maxTokens, 0, true)
  const selected = new Map<string, Candidate>()
  let bytesRemoved = 0
  for (const candidate of collectCandidates(messages)) {
    if (bytesRemoved >= target.targetBytesToRemove) break
    selected.set(candidateKey(candidate), candidate)
    bytesRemoved += candidate.size
  }
  if (selected.size === 0) {
    return unchangedPruning(messages, estimatedTokens, maxTokens, target.targetBytesToRemove, false)
  }
  const nextMessages = messages.map((message, messageIndex) => {
    if (!isPlainRecord(message) || !Array.isArray(message.content)) return message
    let messageChanged = false
    const nextContent = message.content.map((part, partIndex) => {
      const replaced = replacePart(part, partIndex, messageIndex, selected)
      if (replaced.changed) messageChanged = true
      return replaced.part
    })
    return messageChanged ? ({ ...message, content: nextContent } as ContextMessage) : message
  })
  return {
    messages: nextMessages,
    changed: true,
    truncatedCount: selected.size,
    bytesRemoved,
    targetBytesToRemove: target.targetBytesToRemove,
    estimatedTokens,
    maxTokens,
    sufficient: bytesRemoved >= target.targetBytesToRemove,
  }
}
