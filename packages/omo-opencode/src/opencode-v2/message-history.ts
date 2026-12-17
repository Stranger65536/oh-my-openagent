import type { Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"

type ContextEvent = SessionHooks["context"]
type ContextMessage = ContextEvent["messages"][number]
type AssistantMessage = Extract<ContextMessage, { role: "assistant" }>
type ToolMessage = Extract<ContextMessage, { role: "tool" }>
type AssistantPart = AssistantMessage["content"][number]
type ToolPart = ToolMessage["content"][number]

export type UnpairedToolCallIssue = {
  readonly callID: string
  readonly name: string
  readonly messageIndex: number
  readonly messageID?: string
}
export type OrphanToolResultIssue = {
  readonly callID: string
  readonly name: string
  readonly messageIndex: number
}
export type EmptyAssistantMessageIssue = {
  readonly messageID?: string
  readonly messageIndex: number
}
export type MessageHistoryIssues = {
  readonly unpairedToolCalls: UnpairedToolCallIssue[]
  readonly orphanToolResults: OrphanToolResultIssue[]
  readonly emptyAssistantMessages: EmptyAssistantMessageIssue[]
}
export type MessageHistoryResult = {
  readonly messages: ContextMessage[]
  readonly issues: MessageHistoryIssues
  readonly changed: boolean
}

const HOOK_NAME = "tool-pair-validator"

function isToolCall(part: AssistantPart): part is Extract<AssistantPart, { type: "tool-call" }> {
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

// shortcut: V2 preview removes unpaired calls/results instead of fabricating V1's interrupted error tool result; upgrade if the public host API exposes a non-fabricated settlement path.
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
          if (isToolCall(part) && part.providerExecuted !== true && !resultIDs.has(part.id)) {
            issues.unpairedToolCalls.push({
              callID: part.id,
              name: part.name,
              messageIndex: index,
              ...(message.id === undefined ? {} : { messageID: message.id }),
            })
            changed = true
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

function logIssues(
  message: string,
  event: ContextEvent,
  issues: MessageHistoryIssues,
  extra: Record<string, unknown> = {},
) {
  log(message, {
    hook: HOOK_NAME,
    sessionID: event.sessionID,
    ...extra,
    unpairedToolCalls: issues.unpairedToolCalls.map(({ callID, name }) => ({ callID, name })),
    orphanToolResults: issues.orphanToolResults.map(({ callID, name }) => ({ callID, name })),
    emptyAssistantMessages: issues.emptyAssistantMessages.map(({ messageID }) => messageID ?? null),
  })
}

export async function registerMessageHistoryValidation(
  ctx: Pick<Plugin.Context, "session">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME)) return

  let active = true
  const registration = await ctx.session.hook("context", async (event) => {
    if (!active) return
    try {
      let session: Awaited<ReturnType<Plugin.Context["session"]["get"]>>
      try {
        session = await ctx.session.get({ sessionID: event.sessionID })
      } catch (error) {
        if (active) {
          log("[opencode-v2] message history session lookup failed; leaving history unchanged", {
            hook: HOOK_NAME,
            sessionID: event.sessionID,
            errorType: errorType(error),
          })
        }
        return
      }
      if (!active) return
      if (!session || typeof session !== "object") {
        log("[opencode-v2] message history session lookup returned no session; leaving history unchanged", {
          hook: HOOK_NAME,
          sessionID: event.sessionID,
        })
        return
      }

      const parentID = session.parentID
      const isChild = typeof parentID === "string" && parentID.length > 0
      const result = sanitizeMessageHistory(event.messages)
      if (!result.changed) return
      if (isChild) {
        logIssues("[opencode-v2] message history child session diagnosed without repair", event, result.issues, {
          outcome: "diagnosed-child",
          parentID,
        })
        return
      }
      event.messages = result.messages
      logIssues("[opencode-v2] message history sanitized", event, result.issues, {
        outcome: "repaired",
      })
    } catch (error) {
      if (active) {
        log("[opencode-v2] message history validation failed; leaving history unchanged", {
          hook: HOOK_NAME,
          sessionID: event.sessionID,
          errorType: errorType(error),
        })
      }
    }
  })

  return async () => {
    active = false
    await registration.dispose()
  }
}
