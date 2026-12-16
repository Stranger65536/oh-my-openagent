import type { Plugin } from "@opencode/plugin"
import { STOP_CONTINUATION_PATTERN } from "../hooks/keyword-detector/constants"
import { getTranscriptContinuationSkipReason } from "../hooks/shared/idle-continuation-guards"
import { hasInternalInitiatorMarker } from "../shared/internal-initiator-marker"
import { isSystemDirective } from "../shared/system-directive"

export type StoredMessage = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
export type StoredUser = Extract<StoredMessage, { type: "user" }>

type TranscriptMessage = Parameters<typeof getTranscriptContinuationSkipReason>[0][number]
type TranscriptInfo = NonNullable<TranscriptMessage["info"]> & {
  finish?: string | boolean
  time?: { created?: number; completed?: number }
}
type TranscriptPart = NonNullable<TranscriptMessage["parts"]>[number] & {
  name?: string
  state?: { status?: string }
}

export function isLiteralStopContinuation(text: string): boolean {
  return !hasInternalInitiatorMarker(text) && !isSystemDirective(text) && STOP_CONTINUATION_PATTERN.test(text)
}

function abortErrorName(type: string): string {
  return /^abort/i.test(type) || type === "MessageAbortedError" ? "MessageAbortedError" : type
}

export function toTranscriptMessages(messages: readonly StoredMessage[]): TranscriptMessage[] {
  const result: TranscriptMessage[] = []
  for (const message of messages) {
    if (message.type === "user" || message.type === "synthetic") {
      result.push({
        info: { role: "user" },
        parts: [{ type: "text", text: message.text, ...(message.type === "synthetic" ? { synthetic: true } : {}) }],
      })
      continue
    }
    if (message.type === "system") {
      result.push({ info: { role: "system" }, parts: [{ type: "text", text: message.text }] })
      continue
    }
    if (message.type !== "assistant") continue
    const parts: TranscriptPart[] = message.content.map((part) => {
      if (part.type === "tool") return { type: "tool", name: part.name, state: { status: part.state.status } }
      if (part.type === "text") return { type: "text", text: part.text }
      return { type: part.type }
    })
    const info: TranscriptInfo = {
      role: "assistant",
      ...(message.finish === undefined ? {} : { finish: message.finish }),
      ...(message.error === undefined ? {} : { error: { name: abortErrorName(message.error.type), data: message.error } }),
      time: {
        created: message.time.created,
        ...(message.time.completed === undefined ? {} : { completed: message.time.completed }),
      },
    }
    result.push({ info, parts })
  }
  return result
}

function lastAssistantErrorSkip(messages: readonly StoredMessage[]): "last-assistant-error" | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.type !== "assistant") continue
    return message.error !== undefined || message.finish === "error" ? "last-assistant-error" : undefined
  }
  return undefined
}

export function getContinuationTranscriptSkipReason(messages: readonly StoredMessage[]): string | undefined {
  return lastAssistantErrorSkip(messages) ?? getTranscriptContinuationSkipReason(toTranscriptMessages(messages))
}

export function rememberBounded(set: Set<string>, value: string, maxSize: number): void {
  set.delete(value)
  set.add(value)
  if (set.size <= maxSize) return
  const oldest = set.values().next().value
  if (oldest !== undefined) set.delete(oldest)
}
