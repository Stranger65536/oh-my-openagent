import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { isCompactionAgent } from "../shared/compaction-marker"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { createPreemptiveCompactionMonitor } from "./preemptive-compaction-monitor"
import { PREEMPTIVE_COMPACTION_COOLDOWN_MS, rememberPreemptiveSession } from "./preemptive-compaction-policy"
import type { PreemptiveSessionState } from "./preemptive-compaction-policy"
import { runPreemptiveCompactionTrigger } from "./preemptive-compaction-trigger"

const logTag = "[opencode-v2] preemptive compaction"

type SessionID = Parameters<Plugin.Context["session"]["compact"]>[0]["sessionID"]

function rememberSession(sessions: Map<string, PreemptiveSessionState>, sessionID: string) {
  return rememberPreemptiveSession(sessions, sessionID)
}

export async function registerPreemptiveCompaction(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.experimental?.preemptive_compaction !== true) return undefined
  if (config.disabled_hooks?.includes("preemptive-compaction")) return undefined
  if (ctx.location.workspaceID) return undefined

  const { directory, workspaceID } = ctx.location
  const sessions = new Map<string, PreemptiveSessionState>()
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let active = true
  let disposed = false
  let watching: Promise<void> | undefined
  const monitor = createPreemptiveCompactionMonitor({
    ctx,
    isActive: () => active && !stop.signal.aborted,
    isCompactionInFlight: (sessionID) => sessions.get(sessionID)?.inFlight === true,
    setCompactionInFlight: (sessionID, inboxID) => {
      const state = rememberSession(sessions, sessionID)
      state.inFlight = true
      state.pendingInboxID = inboxID
    },
    clearCompactionInFlight: (sessionID) => {
      const state = sessions.get(sessionID)
      if (!state) return
      state.inFlight = false
      state.pendingInboxID = undefined
    },
  })

  const matchesLocation = (location: { directory: string; workspaceID?: string } | undefined) =>
    !location || (location.directory === directory && location.workspaceID === workspaceID)

  async function observe() {
    for await (const event of ctx.event.subscribe({
      types: [
        "session.step.ended",
        "session.text.started",
        "session.text.ended",
        "session.reasoning.started",
        "session.reasoning.ended",
        "session.tool.input.started",
        "session.tool.called",
        "session.compaction.started",
        "session.compaction.ended",
        "session.compaction.failed",
        "session.inbox.cancelled",
        "session.deleted",
      ],
      signal: stop.signal,
    })) {
      if (!active || stop.signal.aborted) return
      if (!matchesLocation(event.location)) continue
      try {
        if (event.type !== "session.step.ended") await monitor.onEvent(event)
        if (event.type === "session.deleted") {
          sessions.delete(event.data.sessionID)
          monitor.clear(event.data.sessionID)
          continue
        }
        if (
          event.type === "session.text.started" ||
          event.type === "session.text.ended" ||
          event.type === "session.reasoning.started" ||
          event.type === "session.reasoning.ended" ||
          event.type === "session.tool.input.started" ||
          event.type === "session.tool.called"
        ) {
          continue
        }
        if (event.type === "session.compaction.started") {
          rememberSession(sessions, event.data.sessionID).inFlight = true
          continue
        }
        if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
          const state = sessions.get(event.data.sessionID)
          if (state) {
            state.inFlight = false
            state.pendingInboxID = undefined
          }
          continue
        }
        if (event.type === "session.inbox.cancelled") {
          const state = sessions.get(event.data.sessionID)
          if (state && state.pendingInboxID !== undefined && state.pendingInboxID === event.data.inboxID) {
            state.inFlight = false
            state.pendingInboxID = undefined
          }
          continue
        }
        // session.usage.updated carries cumulative session totals; the per-step window is in step.ended.
        const sessionID = event.data.sessionID
        const state = rememberSession(sessions, sessionID)
        state.tokens = event.data.tokens
        const boundary = event.data.assistantMessageID
        if (boundary !== undefined && state.compactedAtStep === boundary) {
          await monitor.onEvent(event)
          continue
        }
        state.compactedAtStep = undefined
        const lastCompactionAt = state.lastCompactionAt
        if (!(lastCompactionAt !== undefined && Date.now() - lastCompactionAt < PREEMPTIVE_COMPACTION_COOLDOWN_MS)) {
          await runPreemptiveCompactionTrigger({
            ctx,
            directory,
            sessionID: sessionID as SessionID,
            state,
            boundary,
            isActive: () => active,
            signal: stop.signal,
          })
        }
        await monitor.onEvent(event)
      } catch (error) {
        if (active) log(`${logTag} event handling failed`, { type: event.type, errorType: errorType(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    stop.abort()
    sessions.clear()
    monitor.dispose()
    const pending = registrations.splice(0)
    const results = await Promise.allSettled([watching, ...pending.map(async (registration) => registration.dispose())])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 preemptive compaction cleanup failed")
  }

  try {
    registrations.push(
      await ctx.session.hook("model.request", (event) => {
        if (!active || event.kind !== "primary" || isCompactionAgent(event.agent)) return
        const state = rememberSession(sessions, event.sessionID)
        state.model = { providerID: event.model.providerID, modelID: event.model.id }
      }),
    )
    watching = observe()
      .catch((error: unknown) => {
        if (active) log(`${logTag} observer failed`, { errorType: errorType(error) })
      })
      .then(() => undefined)
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 preemptive compaction setup and cleanup failed")
    }
    throw error
  }
}
