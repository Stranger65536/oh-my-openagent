import { INTERRUPTED_TOOL_ERROR } from "../hooks/tool-pair-validator/tool-result-repair"
import type { ContextMessage, MessageHistoryIssues, MessageHistoryResult } from "./message-history"

type AssistantMessage = Extract<ContextMessage, { role: "assistant" }>
type ToolMessage = Extract<ContextMessage, { role: "tool" }>
type AssistantPart = AssistantMessage["content"][number]
type ToolPart = ToolMessage["content"][number]
type ToolCallPart = Extract<AssistantPart, { type: "tool-call" }>

function isToolCall(part: AssistantPart): part is ToolCallPart {
  return part.type === "tool-call"
}

function isToolResultPart(
  part: AssistantPart | ToolPart,
): part is Extract<AssistantPart | ToolPart, { type: "tool-result" }> {
  return part.type === "tool-result"
}

function isEmptyAssistantContent(content: readonly AssistantPart[]): boolean {
  return content.length === 0 || content.every((part) => part.type === "text" && part.text.length === 0)
}

function interruptedToolResult(call: ToolCallPart): ToolPart {
  return {
    type: "tool-result",
    id: call.id,
    name: call.name,
    ...(call.namespace === undefined ? {} : { namespace: call.namespace }),
    result: { type: "error", value: INTERRUPTED_TOOL_ERROR },
    providerExecuted: false,
  }
}

// shortcut: request-time settlement pairs unpaired calls in the outgoing request only; V1's persisted tool-state rewrite needs a stored session write API.
export function sanitizeMessageHistory(messages: ContextMessage[]): MessageHistoryResult {
  const next: ContextMessage[] = []
  const issues: MessageHistoryIssues = { unpairedToolCalls: [], orphanToolResults: [], emptyAssistantMessages: [] }
  let changed = false
  let index = 0

  while (index < messages.length) {
    const message = messages[index]
    if (message.role === "assistant") {
      let blockEnd = index + 1
      while (blockEnd < messages.length && messages[blockEnd].role === "tool") blockEnd += 1
      const resultIDs = new Set<string>()
      for (let toolIndex = index + 1; toolIndex < blockEnd; toolIndex += 1) {
        const toolMessage = messages[toolIndex] as ToolMessage
        for (const part of toolMessage.content) {
          if (isToolResultPart(part) && part.providerExecuted !== true) resultIDs.add(part.id)
        }
      }
      const callIDs = new Set<string>()
      for (const part of message.content) {
        if (isToolCall(part) && part.providerExecuted !== true) callIDs.add(part.id)
      }

      const settledParts: ToolPart[] = []
      const originallyEmpty = isEmptyAssistantContent(message.content)
      if (originallyEmpty) {
        issues.emptyAssistantMessages.push({
          messageIndex: index,
          ...(message.id === undefined ? {} : { messageID: message.id }),
        })
        changed = true
      } else {
        const kept: AssistantPart[] = []
        for (const part of message.content) {
          if (isToolCall(part) && part.providerExecuted !== true) {
            if (!resultIDs.has(part.id)) {
              issues.unpairedToolCalls.push({
                callID: part.id,
                name: part.name,
                messageIndex: index,
                ...(message.id === undefined ? {} : { messageID: message.id }),
              })
              settledParts.push(interruptedToolResult(part))
              changed = true
            }
            kept.push(part)
            continue
          }
          if (isToolResultPart(part) && part.providerExecuted !== true) {
            issues.orphanToolResults.push({ callID: part.id, name: part.name, messageIndex: index })
            changed = true
            continue
          }
          kept.push(part)
        }
        if (kept.length === 0 || isEmptyAssistantContent(kept)) {
          changed = true
        } else if (kept.length !== message.content.length) {
          next.push({ ...message, content: kept })
        } else {
          next.push(message)
        }
      }

      for (let toolIndex = index + 1; toolIndex < blockEnd; toolIndex += 1) {
        const toolMessage = messages[toolIndex] as ToolMessage
        const kept: ToolPart[] = []
        for (const part of toolMessage.content) {
          if (isToolResultPart(part) && part.providerExecuted !== true && !callIDs.has(part.id)) {
            issues.orphanToolResults.push({ callID: part.id, name: part.name, messageIndex: toolIndex })
            changed = true
            continue
          }
          kept.push(part)
        }
        if (kept.length === 0) {
          if (toolMessage.content.length === 0) {
            next.push(toolMessage)
          } else {
            changed = true
          }
        } else if (kept.length !== toolMessage.content.length) {
          next.push({ ...toolMessage, content: kept })
        } else {
          next.push(toolMessage)
        }
      }
      if (settledParts.length > 0) {
        next.push({ role: "tool", content: settledParts })
      }
      index = blockEnd
      continue
    }

    if (message.role === "tool") {
      const kept: ToolPart[] = []
      for (const part of message.content) {
        if (isToolResultPart(part) && part.providerExecuted !== true) {
          issues.orphanToolResults.push({ callID: part.id, name: part.name, messageIndex: index })
          changed = true
          continue
        }
        kept.push(part)
      }
      if (kept.length === 0) {
        if (message.content.length === 0) {
          next.push(message)
        } else {
          changed = true
        }
      } else if (kept.length !== message.content.length) {
        next.push({ ...message, content: kept })
      } else {
        next.push(message)
      }
      index += 1
      continue
    }

    next.push(message)
    index += 1
  }

  return { messages: changed ? next : messages, issues, changed }
}
