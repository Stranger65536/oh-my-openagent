import type { Plugin } from "@opencode/plugin"
import type { SessionIdle } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { createGoalController } from "../hooks/goal/controller"
import { buildContinuationPrompt } from "../hooks/goal/prompt"
import type { Goal } from "../hooks/goal/types"
import { STOP_CONTINUATION_PATTERN } from "../hooks/keyword-detector/constants"
import { getTranscriptContinuationSkipReason } from "../hooks/shared/idle-continuation-guards"
import { hasInternalInitiatorMarker } from "../shared/internal-initiator-marker"
import { log } from "../shared/logger"
import { isSystemDirective } from "../shared/system-directive"

type StoredMessage = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type StoredUser = Extract<StoredMessage, { type: "user" }>
type TranscriptMessage = Parameters<typeof getTranscriptContinuationSkipReason>[0][number]
type TranscriptInfo = NonNullable<TranscriptMessage["info"]> & {
  finish?: string | boolean
  time?: { created?: number; completed?: number }
}
type TranscriptPart = NonNullable<TranscriptMessage["parts"]>[number] & {
  name?: string
  state?: { status?: string }
}

const MAX_TRACKED_SESSIONS = 256
const MAX_STOP_IDS_PER_SESSION = 64
const HOOK_NAME = "goal-continuation"

function isLiteralStopContinuation(text: string): boolean {
  return !hasInternalInitiatorMarker(text) && !isSystemDirective(text) && STOP_CONTINUATION_PATTERN.test(text)
}

function abortErrorName(type: string): string {
  return /^abort/i.test(type) || type === "MessageAbortedError" ? "MessageAbortedError" : type
}

function toTranscriptMessages(messages: readonly StoredMessage[]): TranscriptMessage[] {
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

function findUnhandledStop(
  goal: Goal,
  messages: readonly StoredMessage[],
  handledStops: ReadonlySet<string> | undefined,
): StoredUser | undefined {
  const goalUpdatedAtMs = goal.updatedAt * 1000
  let latestUser: StoredUser | undefined
  let stopAfterGoal: StoredUser | undefined
  for (const message of messages) {
    if (message.type !== "user") continue
    if (handledStops?.has(String(message.id))) continue
    if (hasInternalInitiatorMarker(message.text) || isSystemDirective(message.text)) continue
    if (message.time.created > goalUpdatedAtMs && isLiteralStopContinuation(message.text)) stopAfterGoal = message
    latestUser = message
  }
  // A trailing literal stop wins even when message timestamps are older than the stored goal.
  if (latestUser !== undefined && isLiteralStopContinuation(latestUser.text)) return latestUser
  return stopAfterGoal
}

function rememberBounded(set: Set<string>, value: string): void {
  set.delete(value)
  set.add(value)
  if (set.size <= MAX_TRACKED_SESSIONS) return
  const oldest = set.values().next().value
  if (oldest !== undefined) set.delete(oldest)
}

export async function registerGoalContinuation(
  ctx: Pick<Plugin.Context, "location" | "session" | "event">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config?.goal?.enabled || config.disabled_hooks?.includes("goal") || ctx.location.workspaceID) return

  const controller = createGoalController({ projectDir: ctx.location.directory })
  const inFlight = new Set<string>()
  const deletedSessions = new Set<string>()
  const handledStops = new Map<string, Set<string>>()
  let active = true
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let watching: Promise<void> | undefined

  function rememberHandledStop(sessionID: string, messageID: string): void {
    let stops = handledStops.get(sessionID)
    if (!stops) {
      stops = new Set()
      handledStops.set(sessionID, stops)
      if (handledStops.size > MAX_TRACKED_SESSIONS) {
        const oldest = handledStops.keys().next().value
        if (oldest !== undefined) handledStops.delete(oldest)
      }
    }
    stops.add(messageID)
    if (stops.size > MAX_STOP_IDS_PER_SESSION) {
      const oldest = stops.values().next().value
      if (oldest !== undefined) stops.delete(oldest)
    }
  }

  function logSkip(sessionID: string, reason: string, extra: Record<string, unknown> = {}): void {
    if (active) log(`[opencode-v2] ${HOOK_NAME} skipped`, { sessionID, reason, ...extra })
  }

  async function handleIdle(sessionID: string, background: SessionIdle["background"]): Promise<void> {
    const goal = controller.getGoal(sessionID)
    if (goal === null || goal.status !== "active") return
    if (goal.sessionID !== sessionID) {
      logSkip(sessionID, "goal-session-mismatch")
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

    const unhandledStop = findUnhandledStop(goal, messages, handledStops.get(sessionID))
    if (unhandledStop !== undefined) {
      try {
        controller.clearGoal(sessionID)
      } catch (error) {
        if (active) log(`[opencode-v2] ${HOOK_NAME} could not clear goal after stored stop prompt`, {
          sessionID,
          messageID: String(unhandledStop.id),
          error: String(error),
        })
      }
      logSkip(sessionID, "stop-continuation")
      return
    }

    const transcriptReason = lastAssistantErrorSkip(messages) ??
      getTranscriptContinuationSkipReason(toTranscriptMessages(messages))
    if (transcriptReason !== undefined) {
      logSkip(sessionID, transcriptReason)
      return
    }

    const latest = controller.getGoal(sessionID)
    if (
      latest === null ||
      latest.status !== "active" ||
      latest.id !== goal.id ||
      latest.sessionID !== sessionID ||
      !active ||
      deletedSessions.has(sessionID)
    ) {
      return
    }

    try {
      await ctx.session.synthetic({
        sessionID,
        text: buildContinuationPrompt(latest),
        metadata: { source: "omo-goal", goalID: latest.id },
        delivery: "queue",
        resume: false,
      })
    } catch (error) {
      if (active) log(`[opencode-v2] ${HOOK_NAME} admission failed`, { sessionID, goalID: latest.id, error: String(error) })
      return
    }
    if (active) log(`[opencode-v2] ${HOOK_NAME} admitted`, { sessionID, goalID: latest.id })
  }

  async function observeSessionDeletion(): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (event.location && (
          event.location.directory !== ctx.location.directory ||
          event.location.workspaceID !== ctx.location.workspaceID
        )) continue
        const sessionID = event.data.sessionID
        if (typeof sessionID !== "string" || sessionID.length === 0) continue
        rememberBounded(deletedSessions, sessionID)
        handledStops.delete(sessionID)
        try {
          controller.clearGoal(sessionID)
        } catch (error) {
          log(`[opencode-v2] ${HOOK_NAME} could not clear goal for deleted session`, { sessionID, error: String(error) })
        }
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
    handledStops.clear()
    stop.abort()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 goal continuation cleanup failed")
  }

  try {
    registrations.push(await ctx.session.hook("prompt", (event) => {
      if (!active) return
      const sessionID = String(event.sessionID)
      if (deletedSessions.has(sessionID) || !isLiteralStopContinuation(event.prompt.text)) return
      try {
        controller.clearGoal(sessionID)
        if (controller.getGoal(sessionID) === null) {
          rememberHandledStop(sessionID, String(event.messageID))
          log(`[opencode-v2] ${HOOK_NAME} cleared goal after literal stop-continuation prompt`, { sessionID })
        } else {
          log(`[opencode-v2] ${HOOK_NAME} goal remains active after stop-continuation prompt`, { sessionID })
        }
      } catch (error) {
        log(`[opencode-v2] ${HOOK_NAME} could not clear goal after stop-continuation prompt`, {
          sessionID,
          error: String(error),
        })
      }
    }))
    registrations.push(await ctx.session.hook("experimental.idle", async (event) => {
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
    }))
    watching = observeSessionDeletion()
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 goal continuation setup and cleanup failed")
    }
    throw error
  }
}
