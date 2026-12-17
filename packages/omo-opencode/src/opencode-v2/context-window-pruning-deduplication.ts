import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { OhMyOpenCodeConfig } from "../config"
import type { ContextMessage } from "./context-window-pruning-policy"
import { PRUNING_NOTICE } from "./context-window-pruning-truncation"

type ContextPart = ContextMessage["content"][number]

export type DeduplicationPlan = {
  readonly protectedTools: ReadonlySet<string>
}

export type DeduplicationResult = {
  readonly messages: ContextMessage[]
  readonly changed: boolean
  readonly prunedCalls: number
  readonly prunedOutputs: number
}

export function resolveContextWindowDeduplication(config: OhMyOpenCodeConfig | undefined): DeduplicationPlan | null {
  const pruning = config?.experimental?.dynamic_context_pruning
  if (!pruning?.enabled) return null
  if (pruning.strategies?.deduplication?.enabled === false) return null
  return { protectedTools: new Set(pruning.protected_tools ?? []) }
}

function sortObject(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(sortObject)
  const record = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) sorted[key] = sortObject(record[key])
  return sorted
}

export function createDeduplicationSignature(toolName: string, input: unknown): string {
  return `${toolName}::${JSON.stringify(sortObject(input))}`
}

function collectPrunedCallIDs(
  messages: readonly ContextMessage[],
  protectedTools: ReadonlySet<string>,
): { pruneIDs: Set<string>; prunedCalls: number } {
  const signatures = new Map<string, string[]>()
  for (const message of messages) {
    if (!isPlainRecord(message) || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (!isPlainRecord(part) || part.type !== "tool-call") continue
      if (part.providerExecuted === true) continue
      if (typeof part.id !== "string" || part.id.length === 0) continue
      if (typeof part.name !== "string" || part.name.length === 0) continue
      if (protectedTools.has(part.name)) continue
      const signature = createDeduplicationSignature(part.name, part.input)
      const calls = signatures.get(signature)
      if (calls) calls.push(part.id)
      else signatures.set(signature, [part.id])
    }
  }
  const pruneIDs = new Set<string>()
  let prunedCalls = 0
  for (const calls of signatures.values()) {
    if (calls.length <= 1) continue
    for (const callID of calls.slice(0, -1)) {
      pruneIDs.add(callID)
      prunedCalls += 1
    }
  }
  return { pruneIDs, prunedCalls }
}

function hasReplaceableOutput(result: unknown): boolean {
  if (!isPlainRecord(result)) return false
  switch (result.type) {
    case "text":
      if (result.value === PRUNING_NOTICE) return false
      return typeof result.value === "string"
        ? result.value.length > 0
        : result.value !== undefined && result.value !== null
    case "content":
      return Array.isArray(result.value) && result.value.length > 0
    case "json":
    case "error":
      return result.value !== undefined && result.value !== null && result.value !== ""
    default:
      return false
  }
}

// shortcut: V2 rewrites outgoing request drafts only; V1 persisted tool-part truncation during token-limit
// recovery is unavailable on request-time public hooks. V1 implements only deduplication, so schema-only
// turn_protection, supersede_writes, purge_errors, and notification stay unported.
export function deduplicateToolOutputs(
  messages: readonly ContextMessage[],
  protectedTools: ReadonlySet<string>,
): DeduplicationResult {
  const { pruneIDs, prunedCalls } = collectPrunedCallIDs(messages, protectedTools)
  if (pruneIDs.size === 0) {
    return { messages: messages as ContextMessage[], changed: false, prunedCalls: 0, prunedOutputs: 0 }
  }
  let changed = false
  let prunedOutputs = 0
  const next = messages.map((message) => {
    if (!isPlainRecord(message) || !Array.isArray(message.content)) return message
    let messageChanged = false
    const content = message.content.map((part) => {
      if (!isPlainRecord(part) || part.type !== "tool-result") return part
      if (part.providerExecuted === true) return part
      if (typeof part.id !== "string" || !pruneIDs.has(part.id)) return part
      if (!hasReplaceableOutput(part.result)) return part
      changed = true
      messageChanged = true
      prunedOutputs += 1
      return { ...part, result: { type: "text", value: PRUNING_NOTICE } } as ContextPart
    })
    return messageChanged ? ({ ...message, content } as ContextMessage) : message
  })
  return {
    messages: changed ? (next as ContextMessage[]) : (messages as ContextMessage[]),
    changed,
    prunedCalls,
    prunedOutputs,
  }
}
