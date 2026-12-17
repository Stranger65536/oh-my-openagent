import { PLACEHOLDER_TEXT } from "../hooks/anthropic-context-window-limit-recovery/message-builder"
import type { ContextMessage } from "./context-window-pruning-policy"

export const EMPTY_PLACEHOLDER = PLACEHOLDER_TEXT

type ContextPart = ContextMessage["content"][number]

export type EmptyContentResult = {
  readonly messages: ContextMessage[]
  readonly changed: boolean
  readonly removedMessages: number
  readonly repairedMessages: number
  readonly replacedTextParts: number
  readonly injectedTextParts: number
}

function isBlankTextPart(part: unknown): part is Record<string, unknown> & { type: "text" } {
  return (
    typeof part === "object" &&
    part !== null &&
    !Array.isArray(part) &&
    (part as { type?: unknown }).type === "text" &&
    ((part as { text?: unknown }).text === undefined ||
      typeof (part as { text?: unknown }).text !== "string" ||
      (part as { text: string }).text.trim().length === 0)
  )
}

function isEmptyAssistantContent(content: readonly unknown[]): boolean {
  return (
    content.length === 0 ||
    content.every((part) => {
      if (typeof part !== "object" || part === null || Array.isArray(part)) return false
      const record = part as { type?: unknown; text?: unknown }
      return record.type === "text" && (record.text === undefined || record.text === "")
    })
  )
}

function contentOf(message: ContextMessage): unknown[] | undefined {
  const content = (message as { readonly content?: unknown }).content
  return Array.isArray(content) ? content : undefined
}

// shortcut: request-time empty-message repair only rewrites the outgoing draft; V1 persisted part rewrites are not available on public V2 APIs.
export function sanitizeEmptyContent(messages: readonly ContextMessage[]): EmptyContentResult {
  if (!Array.isArray(messages)) {
    return {
      messages: [],
      changed: false,
      removedMessages: 0,
      repairedMessages: 0,
      replacedTextParts: 0,
      injectedTextParts: 0,
    }
  }
  const next: ContextMessage[] = []
  let changed = false
  let removedMessages = 0
  let repairedMessages = 0
  let replacedTextParts = 0
  let injectedTextParts = 0
  const repairTextParts = (content: unknown[]): { content: ContextPart[]; changed: boolean } => {
    let partChanged = false
    const nextContent = content.map((part) => {
      if (!isBlankTextPart(part)) return part as ContextPart
      replacedTextParts += 1
      partChanged = true
      return { ...part, text: EMPTY_PLACEHOLDER } as ContextPart
    })
    return { content: nextContent, changed: partChanged }
  }
  for (const message of messages) {
    const content = contentOf(message)
    if (!content) {
      next.push(message)
      continue
    }
    if (message.role === "assistant") {
      if (isEmptyAssistantContent(content)) {
        removedMessages += 1
        changed = true
        continue
      }
      const repaired = repairTextParts(content)
      if (repaired.changed) {
        changed = true
        repairedMessages += 1
        next.push({ ...message, content: repaired.content } as ContextMessage)
      } else next.push(message)
      continue
    }
    if (message.role === "user") {
      const repaired = repairTextParts(content)
      let nextContent = repaired.content
      let injected = false
      if (nextContent.length === 0) {
        nextContent = [{ type: "text", text: EMPTY_PLACEHOLDER } as ContextPart]
        injectedTextParts += 1
        injected = true
      }
      if (repaired.changed || injected) {
        changed = true
        repairedMessages += 1
        next.push({ ...message, content: nextContent } as ContextMessage)
      } else next.push(message)
      continue
    }
    if (message.role === "tool") {
      if (content.length === 0) {
        removedMessages += 1
        changed = true
        continue
      }
      next.push(message)
      continue
    }
    next.push(message)
  }
  return {
    messages: changed ? next : (messages as ContextMessage[]),
    changed,
    removedMessages,
    repairedMessages,
    replacedTextParts,
    injectedTextParts,
  }
}
