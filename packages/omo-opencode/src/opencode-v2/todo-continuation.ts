import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { SessionIdle } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { DEFAULT_SKIP_AGENTS, CONTINUATION_PROMPT } from "../hooks/todo-continuation-enforcer/constants"
import { getAgentConfigKey } from "../shared/agent-display-names"
import { log } from "../shared/logger"
import {
  getContinuationTranscriptSkipReason,
  isLiteralStopContinuation,
  rememberBounded,
  type StoredMessage,
  type StoredUser,
} from "./continuation-guards"
import { extractNativeTodos, formatTodoLines, visibleMessagesBeforeRevert, type NativeTodo } from "./native-todos"

const MAX_TRACKED_SESSIONS = 256
const HOOK_NAME = "todo-continuation"

function lastAssistantAgentSkip(messages: readonly StoredMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.type !== "assistant") continue
    if (typeof message.agent !== "string") return false
    const agentKey = getAgentConfigKey(message.agent)
    return DEFAULT_SKIP_AGENTS.some((agent) => getAgentConfigKey(agent) === agentKey)
  }
  return false
}

function findStoredStopAfterLatestTodo(messages: readonly StoredMessage[]): StoredUser | undefined {
  let todoIndex = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.type !== "assistant") continue
    if (
      message.content.some(
        (part) => part.type === "tool" && part.name === "todowrite" && part.state.status === "completed",
      )
    ) {
      todoIndex = index
      break
    }
  }
  if (todoIndex < 0) return undefined
  for (let index = todoIndex + 1; index < messages.length; index++) {
    const message = messages[index]
    if (message.type !== "user") continue
    if (isLiteralStopContinuation(message.text)) return message
  }
  return undefined
}

function revertBoundaryFrom(session: unknown): string | undefined {
  if (!isPlainRecord(session) || !isPlainRecord(session.revert) || typeof session.revert.messageID !== "string") {
    return undefined
  }
  return session.revert.messageID
}

export function buildTodoContinuationPrompt(todos: readonly NativeTodo[]): string {
  const incomplete = todos.filter((todo) => todo.status === "pending" || todo.status === "in_progress")
  const { lines, omitted } = formatTodoLines(incomplete, { includePriority: false })
  if (omitted > 0) lines.push(`- (${omitted} more todos omitted)`)
  return `${CONTINUATION_PROMPT}

[Status: ${todos.length - incomplete.length}/${todos.length} completed, ${incomplete.length} remaining]

Remaining tasks:
${lines.join("\n")}`
}

export async function registerTodoContinuation(
  ctx: Pick<Plugin.Context, "location" | "session" | "event">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("todo-continuation-enforcer") || ctx.location.workspaceID) return

  const inFlight = new Set<string>()
  const deletedSessions = new Set<string>()
  const stoppedSessions = new Set<string>()
  let active = true
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let watching: Promise<void> | undefined

  function logSkip(sessionID: string, reason: string, extra: Record<string, unknown> = {}): void {
    if (active) log(`[opencode-v2] ${HOOK_NAME} skipped`, { sessionID, reason, ...extra })
  }

  async function handleIdle(sessionID: string, background: SessionIdle["background"]): Promise<void> {
    if (stoppedSessions.has(sessionID)) {
      logSkip(sessionID, "stop-continuation")
      return
    }
    if (background.some((work) => work.sessionID === sessionID)) {
      logSkip(sessionID, "background")
      return
    }

    let session: Awaited<ReturnType<Plugin.Context["session"]["get"]>>
    try {
      session = await ctx.session.get({ sessionID })
    } catch (error) {
      logSkip(sessionID, "session-fetch-failed", { error: String(error) })
      return
    }
    if (!active || deletedSessions.has(sessionID)) return
    if (session.id !== sessionID) {
      logSkip(sessionID, "session-mismatch")
      return
    }
    if (session.parentID !== undefined) {
      logSkip(sessionID, "child-session")
      return
    }

    let messages: StoredMessage[]
    try {
      messages = await ctx.session.context({ sessionID })
    } catch (error) {
      logSkip(sessionID, "messages-fetch-failed", { error: String(error) })
      return
    }
    if (!active || deletedSessions.has(sessionID)) return

    const visibleMessages = visibleMessagesBeforeRevert(messages, revertBoundaryFrom(session))
    if (visibleMessages === undefined) {
      logSkip(sessionID, "todo-read-failed", { stage: "revert-boundary" })
      return
    }

    const storedStop = findStoredStopAfterLatestTodo(visibleMessages)
    if (storedStop !== undefined) {
      rememberBounded(stoppedSessions, sessionID, MAX_TRACKED_SESSIONS)
      logSkip(sessionID, "stop-continuation", { messageID: String(storedStop.id) })
      return
    }

    const transcriptReason = getContinuationTranscriptSkipReason(visibleMessages)
    if (transcriptReason !== undefined) {
      logSkip(sessionID, transcriptReason)
      return
    }
    if (lastAssistantAgentSkip(visibleMessages)) {
      logSkip(sessionID, "skip-agent")
      return
    }

    let failed = false
    const todos = extractNativeTodos(visibleMessages, undefined, (stage, type) => {
      failed = true
      logSkip(sessionID, "todo-read-failed", { stage, errorType: type })
    })
    if (!active || deletedSessions.has(sessionID) || stoppedSessions.has(sessionID)) return
    if (failed) return
    if (!todos || todos.length === 0) {
      logSkip(sessionID, "no-todos")
      return
    }
    const incompleteCount = todos.filter((todo) => todo.status === "pending" || todo.status === "in_progress").length
    if (incompleteCount === 0) {
      logSkip(sessionID, "no-incomplete-todos")
      return
    }

    try {
      await ctx.session.synthetic({
        sessionID,
        text: buildTodoContinuationPrompt(todos),
        metadata: { source: "omo-todo", totalCount: todos.length, incompleteCount },
        delivery: "queue",
        resume: false,
      })
    } catch (error) {
      if (active) log(`[opencode-v2] ${HOOK_NAME} admission failed`, { sessionID, error: String(error) })
      return
    }
    if (active) log(`[opencode-v2] ${HOOK_NAME} admitted`, { sessionID, totalCount: todos.length, incompleteCount })
  }

  async function observeSessionDeletion(): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (
          event.location &&
          (event.location.directory !== ctx.location.directory ||
            event.location.workspaceID !== ctx.location.workspaceID)
        )
          continue
        const sessionID = event.data.sessionID
        if (typeof sessionID !== "string" || sessionID.length === 0) continue
        rememberBounded(deletedSessions, sessionID, MAX_TRACKED_SESSIONS)
        stoppedSessions.delete(sessionID)
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log(`[opencode-v2] ${HOOK_NAME} could not observe session deletion`, { error: String(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    active = false
    inFlight.clear()
    deletedSessions.clear()
    stoppedSessions.clear()
    stop.abort()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 todo continuation cleanup failed")
  }

  try {
    registrations.push(
      await ctx.session.hook("prompt", (event) => {
        if (!active) return
        const sessionID = String(event.sessionID)
        if (deletedSessions.has(sessionID)) return
        const text = event.prompt?.text
        if (typeof text !== "string" || !isLiteralStopContinuation(text)) return
        rememberBounded(stoppedSessions, sessionID, MAX_TRACKED_SESSIONS)
        log(`[opencode-v2] ${HOOK_NAME} stopped session after literal stop-continuation prompt`, { sessionID })
      }),
    )
    registrations.push(
      await ctx.session.hook("experimental.idle", async (event) => {
        if (!active) return
        const sessionID = String(event.sessionID)
        if (deletedSessions.has(sessionID) || inFlight.has(sessionID)) return
        inFlight.add(sessionID)
        try {
          await handleIdle(sessionID, event.background)
        } catch (error) {
          if (active) log(`[opencode-v2] ${HOOK_NAME} idle handler failed`, { sessionID, error: String(error) })
        } finally {
          inFlight.delete(sessionID)
        }
      }),
    )
    watching = observeSessionDeletion()
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 todo continuation setup and cleanup failed")
    }
    throw error
  }
}
