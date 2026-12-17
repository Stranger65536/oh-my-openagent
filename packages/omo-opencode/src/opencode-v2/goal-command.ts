import type { Plugin } from "@opencode/plugin"
import type { SessionPrompt } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { AUTO_SLASH_COMMAND_TAG_CLOSE, AUTO_SLASH_COMMAND_TAG_OPEN } from "../hooks/auto-slash-command/constants"
import { createProcessedCommandStore } from "../hooks/auto-slash-command/processed-command-store"
import { parseGoalCommand } from "../hooks/goal/command-arguments"
import { createGoalController, type GoalController } from "../hooks/goal/controller"
import { MAX_OBJECTIVE_LENGTH } from "../hooks/goal/validation"
import { STOP_CONTINUATION_PATTERN } from "../hooks/keyword-detector/constants"
import { hasInternalInitiatorMarker } from "../shared/internal-initiator-marker"
import { log } from "../shared/logger"
import { isSystemDirective } from "../shared/system-directive"
import { rememberBounded } from "./continuation-guards"

const LOG_PREFIX = "[opencode-v2] goal-command"
const MAX_TRACKED_SESSIONS = 256
const GOAL_COMMAND_PATTERN = /^\/goal(?:\s+([\s\S]*))?$/i

function applyGoalCommand(controller: GoalController, sessionID: string, rawArgs: string): void {
  const parsed = parseGoalCommand(rawArgs)
  switch (parsed.kind) {
    case "setObjective":
      controller.setGoal(sessionID, parsed.objective)
      log(`${LOG_PREFIX} goal set`, { sessionID })
      break
    case "setStatus":
      if (parsed.status === "paused") {
        controller.pauseGoal(sessionID)
        log(`${LOG_PREFIX} goal paused`, { sessionID })
      } else {
        controller.resumeGoal(sessionID)
        log(`${LOG_PREFIX} goal resumed`, { sessionID })
      }
      break
    case "clear":
      controller.clearGoal(sessionID)
      log(`${LOG_PREFIX} goal cleared`, { sessionID })
      break
    case "show":
      break
  }
}

export async function registerGoalCommand(
  ctx: Pick<Plugin.Context, "location" | "session" | "event">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config?.goal?.enabled || config.disabled_hooks?.includes("goal") || ctx.location.workspaceID) return undefined

  const controller = createGoalController({ projectDir: ctx.location.directory })
  const defaultGoal = config.default_mode?.goal === true
  const processed = createProcessedCommandStore()
  const seenSessions = new Set<string>()
  let active = true
  let disposed = false
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> | void }> = []
  let watching: Promise<void> | undefined

  async function isFirstMainSessionMessage(sessionID: string): Promise<boolean> {
    if (typeof ctx.session.get !== "function" || typeof ctx.session.context !== "function") return false
    let session: Awaited<ReturnType<Plugin.Context["session"]["get"]>>
    try {
      session = await ctx.session.get({ sessionID })
    } catch (error) {
      if (active) log(`${LOG_PREFIX} first-message session lookup failed`, { sessionID, error: String(error) })
      return false
    }
    if (!active || session.id !== sessionID) return false
    if (typeof session.parentID === "string" && session.parentID.length > 0) return false
    let messages: Awaited<ReturnType<Plugin.Context["session"]["context"]>>
    try {
      messages = await ctx.session.context({ sessionID })
    } catch (error) {
      if (active) log(`${LOG_PREFIX} first-message context lookup failed`, { sessionID, error: String(error) })
      return false
    }
    return active && Array.isArray(messages) && messages.length === 0
  }

  async function handlePrompt(event: SessionPrompt): Promise<void> {
    if (!active) return
    const text = event.prompt?.text
    if (typeof text !== "string" || text.length === 0) return
    if (hasInternalInitiatorMarker(text) || isSystemDirective(text)) return
    const sessionID = String(event.sessionID)
    const firstCandidate = defaultGoal && !seenSessions.has(sessionID)
    if (firstCandidate) rememberBounded(seenSessions, sessionID, MAX_TRACKED_SESSIONS)
    if (text.includes(AUTO_SLASH_COMMAND_TAG_OPEN) || text.includes(AUTO_SLASH_COMMAND_TAG_CLOSE)) return

    const trimmed = text.trim()
    const goalCommand = trimmed.match(GOAL_COMMAND_PATTERN)
    if (goalCommand) {
      const key = `${sessionID}:${String(event.messageID)}`
      if (processed.has(key)) return
      processed.add(key)
      try {
        applyGoalCommand(controller, sessionID, goalCommand[1] ?? "")
      } catch (error) {
        if (active) log(`${LOG_PREFIX} goal command failed`, { sessionID, error: String(error) })
      }
      return
    }

    if (!firstCandidate || STOP_CONTINUATION_PATTERN.test(text)) return
    if (trimmed.length === 0 || trimmed.length > MAX_OBJECTIVE_LENGTH) return
    if (!(await isFirstMainSessionMessage(sessionID))) return
    try {
      controller.setGoal(sessionID, trimmed)
      if (active) log(`${LOG_PREFIX} default goal auto-started`, { sessionID, objectiveLength: trimmed.length })
    } catch (error) {
      if (active) log(`${LOG_PREFIX} default goal auto-start failed`, { sessionID, error: String(error) })
    }
  }

  async function observeSessionDeletion(): Promise<void> {
    if (typeof ctx.event?.subscribe !== "function") return
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (
          event.location &&
          (event.location.directory !== ctx.location.directory ||
            event.location.workspaceID !== ctx.location.workspaceID)
        ) {
          continue
        }
        const sessionID = event.data?.sessionID
        if (typeof sessionID !== "string" || sessionID.length === 0) continue
        processed.cleanupSession(sessionID)
        seenSessions.delete(sessionID)
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log(`${LOG_PREFIX} could not observe session deletion`, { error: String(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    processed.clear()
    seenSessions.clear()
    stop.abort()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 goal command cleanup failed")
  }

  try {
    registrations.push(
      await ctx.session.hook("prompt", async (event) => {
        try {
          await handlePrompt(event)
        } catch (error) {
          if (active) {
            log(`${LOG_PREFIX} failed; leaving prompt unchanged`, {
              sessionID: String(event.sessionID),
              error: String(error),
            })
          }
        }
      }),
    )
    watching = observeSessionDeletion()
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 goal command setup and cleanup failed")
    }
    throw error
  }
}
