import type { Plugin } from "@opencode/plugin"
import { isCompactionAgent } from "../shared/compaction-marker"
import { log } from "../shared/logger"
import { rememberLatest } from "../shared/remember-latest"
import type { createCompactionCheckpoint } from "./compaction-checkpoint"

const maxTrackedSessions = 256
const observerShutdown = "observer-shutdown"

type Compaction = {
  reason: "auto" | "manual"
  startEventID: string
  completed: boolean
  continuationSteps: number
}

type PendingContinuation = { readonly startEventID: string }

type CompactionObserverOptions = {
  readonly ctx: Pick<Plugin.Context, "event" | "location">
  readonly signal: AbortSignal
  readonly pendingContinuations: Map<string, PendingContinuation>
  readonly compactionAgents: Map<string, string | undefined>
  readonly checkpoint: ReturnType<typeof createCompactionCheckpoint>
}

function remember<Key, Value>(map: Map<Key, Value>, key: Key, value: Value) {
  rememberLatest(map, key, value, maxTrackedSessions)
}

export function createCompactionObserver(options: CompactionObserverOptions) {
  const { ctx, signal, pendingContinuations, compactionAgents, checkpoint } = options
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
        "session.inbox.enqueued",
        "session.inbox.delivered",
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.deleted",
      ],
      signal,
    })) {
      if (signal.aborted) return
      if (
        event.location &&
        (event.location.directory !== ctx.location.directory || event.location.workspaceID !== ctx.location.workspaceID)
      )
        continue

      const { sessionID } = event.data
      if (event.type === "session.compaction.failed" || event.type === "session.deleted") checkpoint.clear(sessionID)
      const current = tracked.get(sessionID)
      if (event.type === "session.compaction.started" && current?.startEventID === event.id) continue
      if (
        event.type === "session.compaction.started" ||
        event.type === "session.compaction.failed" ||
        (event.type === "session.compaction.ended" && event.data.reason === "manual") ||
        event.type === "session.step.started" ||
        event.type === "session.inbox.enqueued" ||
        event.type === "session.inbox.delivered" ||
        event.type === "session.execution.failed" ||
        event.type === "session.execution.interrupted" ||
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
      if (!current) {
        if (event.type === "session.compaction.ended") await restoreCheckpoint(sessionID)
        continue
      }

      if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
        if (current.completed || event.data.reason !== current.reason) {
          if (event.type === "session.compaction.ended") await restoreCheckpoint(sessionID)
          continue
        }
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
        if (event.type === "session.compaction.ended") await restoreCheckpoint(sessionID)
        continue
      }
      // Stock primary step events and compaction outcomes share one ordered stream. A new
      // delivered input ends attribution; a step count is not a count of provider retries.
      if (event.type === "session.step.started") {
        if (current.completed) current.continuationSteps++
        continue
      }
      if (event.type === "session.inbox.delivered" && !current.completed) continue
      const outcome = current.completed
        ? "completed"
        : event.type === "session.execution.interrupted"
          ? "interrupted"
          : "unobserved"
      report(sessionID, current, outcome, event.type)
    }
  }

  async function restoreCheckpoint(sessionID: string) {
    if (!signal.aborted) await checkpoint.restore(sessionID)
    checkpoint.clear(sessionID)
  }

  function flushOnShutdown() {
    for (const [sessionID, compaction] of tracked) {
      if (compaction.completed) report(sessionID, compaction, "completed", observerShutdown)
    }
    tracked.clear()
  }

  return { observe, flushOnShutdown }
}
