import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { log } from "../shared/logger"
import { createSystemDirective, SystemDirectiveTypes } from "../shared/system-directive"

const marker = createSystemDirective(SystemDirectiveTypes.COMPACTION_CONTEXT)
const guidance = `${marker}
In the requested summary format, preserve unresolved user requests, active constraints, completed verification, known blockers, and the next action. Keep exact paths and identifiers needed to resume.`
const maxTrackedSessions = 256
const observerShutdown = "observer-shutdown"

type Compaction = {
  reason: "auto" | "manual"
  startEventID: string
  completed: boolean
  continuationSteps: number
}

export async function registerCompactionHooks(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("compaction-context-injector")) return

  const stop = new AbortController()
  const registration = await ctx.session.hook("compaction", (event) => {
    if (stop.signal.aborted || event.result || event.system.some(({ text }) => text === guidance)) return
    event.system.push({ type: "text", text: guidance })
  })

  const tracked = new Map<string, Compaction>()
  function report(
    sessionID: string,
    compaction: Compaction,
    outcome: "completed" | "failed" | "interrupted" | "unobserved",
    boundary: string,
    errorType?: string,
  ) {
    tracked.delete(sessionID)
    log("[opencode-v2] compaction observation", {
      sessionID,
      startEventID: compaction.startEventID,
      reason: compaction.reason,
      outcome,
      continuationSteps: compaction.continuationSteps,
      continuationStepsPartial: boundary === observerShutdown || undefined,
      boundary,
      errorType,
    })
  }

  async function observe() {
    for await (const event of ctx.event.subscribe({
      types: [
        "session.compaction.started",
        "session.compaction.ended",
        "session.compaction.failed",
        "session.step.started",
        "session.inbox.delivered",
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.deleted",
      ],
      signal: stop.signal,
    })) {
      if (stop.signal.aborted) return
      if (event.location && (
        event.location.directory !== ctx.location.directory || event.location.workspaceID !== ctx.location.workspaceID
      )) continue

      const { sessionID } = event.data
      const current = tracked.get(sessionID)
      if (event.type === "session.compaction.started") {
        if (current?.startEventID === event.id) continue
        if (current) report(sessionID, current, current.completed ? "completed" : "unobserved", event.type)
        if (tracked.size >= maxTrackedSessions) {
          const oldest = tracked.entries().next().value
          if (oldest) report(oldest[0], oldest[1], oldest[1].completed ? "completed" : "unobserved", "tracking-limit")
        }
        tracked.set(sessionID, {
          reason: event.data.reason,
          startEventID: event.id,
          completed: false,
          continuationSteps: 0,
        })
        continue
      }
      if (!current) continue

      if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
        if (current.completed || event.data.reason !== current.reason) continue
        if (event.type === "session.compaction.failed") {
          const errorType = event.data.error.type
          const interrupted = errorType === "aborted" || errorType === "compaction.interrupted"
          report(sessionID, current, interrupted ? "interrupted" : "failed", event.type, errorType)
        } else if (current.reason === "manual") {
          report(sessionID, current, "completed", event.type)
        } else {
          current.completed = true
        }
        continue
      }
      // Stock primary step events and compaction outcomes share one ordered stream. A new
      // delivered input ends attribution; a step count is not a count of provider retries.
      if (event.type === "session.step.started") {
        if (current.completed) current.continuationSteps++
        continue
      }
      if (event.type === "session.inbox.delivered" && !current.completed) continue
      const outcome = current.completed ? "completed"
        : event.type === "session.execution.interrupted" ? "interrupted" : "unobserved"
      report(sessionID, current, outcome, event.type)
    }
  }

  const watching = observe().catch(() => {
    if (!stop.signal.aborted) log("[opencode-v2] could not observe session compaction")
  }).finally(() => {
    for (const [sessionID, compaction] of tracked) {
      if (compaction.completed) report(sessionID, compaction, "completed", observerShutdown)
    }
    tracked.clear()
  })

  return async () => {
    stop.abort()
    await Promise.all([watching, registration.dispose()])
  }
}
