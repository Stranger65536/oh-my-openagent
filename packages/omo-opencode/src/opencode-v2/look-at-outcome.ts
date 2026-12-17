import type { Plugin } from "@opencode/plugin"
import { extractLatestAssistantOutcome } from "../tools/look-at/assistant-message-extractor"

type ContextMessage = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type AssistantMessage = Extract<ContextMessage, { type: "assistant" }>
type IdleMessage = Extract<ContextMessage, { type: "idle" }>
type LegacyMessage = {
  info: { role: string; time: { created: number } }
  parts: Array<Record<string, unknown>>
}

function legacyParts(message: AssistantMessage): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = message.content.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text }
    if (part.type === "reasoning") return { type: "reasoning", text: part.text }
    return { type: part.type }
  })
  if (message.error) parts.push({ type: "error", error: message.error.message || message.error.type })
  return parts
}

export interface LookAtContextOutcome {
  text: string | null
  error: string | null
  hasAssistant: boolean
  completed: boolean
}

export function extractLookAtContextOutcome(messages: readonly ContextMessage[]): LookAtContextOutcome {
  const legacy: LegacyMessage[] = []
  for (const message of messages) {
    if (message.type === "user") {
      legacy.push({
        info: { role: "user", time: { created: message.time.created } },
        parts: [{ type: "text", text: message.text }],
      })
    } else if (message.type === "assistant") {
      legacy.push({
        info: { role: "assistant", time: { created: message.time.created } },
        parts: legacyParts(message),
      })
    }
  }
  const outcome = extractLatestAssistantOutcome(legacy)
  const idle = [...messages].reverse().find((message): message is IdleMessage => message.type === "idle")
  const idleError = idle?.error
    ? idle.error.message || idle.error.type
    : idle?.outcome === "failed"
      ? "session failed"
      : idle?.outcome === "interrupted"
        ? "session interrupted"
        : null
  return {
    text: outcome.text,
    error: outcome.errorName ?? idleError,
    hasAssistant: outcome.hasAssistant,
    completed: outcome.completed,
  }
}
