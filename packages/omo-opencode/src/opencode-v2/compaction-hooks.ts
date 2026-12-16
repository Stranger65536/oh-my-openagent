import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { STOP_CONTINUATION_PATTERN } from "../hooks/keyword-detector/constants"
import { isCompactionAgent } from "../shared/compaction-marker"
import { log } from "../shared/logger"
import { createSystemDirective, SystemDirectiveTypes } from "../shared/system-directive"
import { appendNativeTodoContext } from "./compaction-todos"

const marker = createSystemDirective(SystemDirectiveTypes.COMPACTION_CONTEXT)
const guidance = `${marker}
In the requested summary format, preserve unresolved user requests, active constraints, completed verification, known blockers, and the next action. Keep exact paths and identifiers needed to resume.`
const continuationText =
  "Automatic compaction completed. Continue from the compacted summary, resuming the active todos and the next action without repeating completed work."
const continuationDescription = "Continue after automatic compaction"
const continuationKey = "oh-my-openagent.compaction-continuation"
const continuationLog = "[opencode-v2] compaction continuation"
const todoLog = "[opencode-v2] compaction todo preservation skipped"
const maxTrackedSessions = 256
const observerShutdown = "observer-shutdown"

type Compaction = {
  reason: "auto" | "manual"
  startEventID: string
  completed: boolean
  continuationSteps: number
}
type PendingContinuation = { readonly startEventID: string }
type Registration = { dispose(): Promise<void> | void }

function remember<Key, Value>(map: Map<Key, Value>, key: Key, value: Value) {
  map.delete(key)
  map.set(key, value)
  if (map.size <= maxTrackedSessions) return
  const oldest = map.keys().next().value
  if (oldest !== undefined) map.delete(oldest)
}

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

export async function registerCompactionHooks(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("compaction-context-injector")) return

  const stop = new AbortController()
  const preserveTodos = !config.disabled_hooks?.includes("compaction-todo-preserver")
  const registrations: Registration[] = []
  const tracked = new Map<string, Compaction>()
  const pendingContinuations = new Map<string, PendingContinuation>()
  const compactionAgents = new Map<string, string | undefined>()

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
        "session.inbox.enqueued",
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
      if (event.type === "session.compaction.started" && current?.startEventID === event.id) continue
      if (
        event.type === "session.compaction.started" || event.type === "session.compaction.failed" ||
        (event.type === "session.compaction.ended" && event.data.reason === "manual") ||
        event.type === "session.step.started" ||
        event.type === "session.inbox.enqueued" || event.type === "session.inbox.delivered" ||
        event.type === "session.execution.failed" || event.type === "session.execution.interrupted" ||
        event.type === "session.deleted"
      ) {
        pendingContinuations.delete(sessionID)
      }
      if (event.type === "session.inbox.enqueued") continue

      if (event.type === "session.compaction.started") {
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
        const agent = compactionAgents.get(sessionID)
        compactionAgents.delete(sessionID)
        if (event.type === "session.compaction.failed") {
          const type = event.data.error.type
          const interrupted = type === "aborted" || type === "compaction.interrupted"
          report(sessionID, current, interrupted ? "interrupted" : "failed", event.type, type)
        } else if (current.reason === "manual") {
          report(sessionID, current, "completed", event.type)
        } else {
          current.completed = true
          if (!isCompactionAgent(agent)) {
            remember(pendingContinuations, sessionID, { startEventID: current.startEventID })
          }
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

  let watching: Promise<void> | undefined
  try {
    registrations.push(await ctx.session.hook("compaction", async (event) => {
      if (stop.signal.aborted) return
      remember(compactionAgents, event.sessionID, event.agent)
      const alreadyGuided = () =>
        Boolean(event.result) || event.system.some(({ text }) => text === guidance || text.startsWith(`${marker}\n`))
      if (alreadyGuided()) return
      const text = preserveTodos
        ? await appendNativeTodoContext(ctx.session, event.sessionID, guidance, (stage, type) => {
            if (!stop.signal.aborted) log(todoLog, { sessionID: event.sessionID, stage, errorType: type })
          })
        : guidance
      if (stop.signal.aborted || alreadyGuided()) return
      event.system.push({ type: "text", text })
    }))

    registrations.push(await ctx.session.hook("prompt", (event) => {
      if (stop.signal.aborted) return
      const pending = pendingContinuations.get(event.sessionID)
      if (!pending) return
      pendingContinuations.delete(event.sessionID)
      if (typeof event.prompt?.text === "string" && STOP_CONTINUATION_PATTERN.test(event.prompt.text)) {
        log(continuationLog, {
          sessionID: event.sessionID,
          startEventID: pending.startEventID,
          reason: "auto",
          outcome: "stopped",
        })
      }
    }))

    registrations.push(await ctx.session.hook("experimental.idle", async (event) => {
      if (stop.signal.aborted) return
      const pending = pendingContinuations.get(event.sessionID)
      if (!pending) return
      if (Array.isArray(event.background) && event.background.some((work) => work.sessionID === event.sessionID)) return
      pendingContinuations.delete(event.sessionID)
      try {
        await ctx.session.synthetic({
          sessionID: event.sessionID,
          text: continuationText,
          description: continuationDescription,
          metadata: { [continuationKey]: { sessionID: event.sessionID, startEventID: pending.startEventID } },
        })
        log(continuationLog, {
          sessionID: event.sessionID,
          startEventID: pending.startEventID,
          reason: "auto",
          outcome: "admitted",
        })
      } catch (error) {
        log(continuationLog, {
          sessionID: event.sessionID,
          startEventID: pending.startEventID,
          reason: "auto",
          outcome: "failed",
          errorType: errorType(error),
        })
      }
    }))

    watching = observe().catch(() => {
      if (!stop.signal.aborted) log("[opencode-v2] could not observe session compaction")
    }).finally(() => {
      for (const [sessionID, compaction] of tracked) {
        if (compaction.completed) report(sessionID, compaction, "completed", observerShutdown)
      }
      tracked.clear()
    })

    return async () => {
      stop.abort()
      pendingContinuations.clear()
      compactionAgents.clear()
      await Promise.all([watching, ...registrations.map(async (registration) => registration.dispose())])
    }
  } catch (error) {
    stop.abort()
    pendingContinuations.clear()
    compactionAgents.clear()
    const results = await Promise.allSettled(registrations.map(async (registration) => registration.dispose()))
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) {
      throw new AggregateError([error, ...errors], "OpenCode 2 compaction hook setup and cleanup failed")
    }
    throw error
  }
}
