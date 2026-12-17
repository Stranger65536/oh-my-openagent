import type { Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { sanitizeMessageHistory } from "./message-history-sanitize"

export { sanitizeMessageHistory }

type ContextEvent = SessionHooks["context"]
export type ContextMessage = ContextEvent["messages"][number]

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
