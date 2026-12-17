import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { isCompactionAgent } from "../shared/compaction-marker"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import {
  hasReachedPreemptiveThreshold,
  PREEMPTIVE_COMPACTION_COOLDOWN_MS,
  rememberPreemptiveSession,
  windowInputTokens,
} from "./preemptive-compaction-policy"
import type { PreemptiveModelRef, PreemptiveSessionState } from "./preemptive-compaction-policy"

const logTag = "[opencode-v2] preemptive compaction"

type SessionID = Parameters<Plugin.Context["session"]["compact"]>[0]["sessionID"]

function rememberSession(sessions: Map<string, PreemptiveSessionState>, sessionID: SessionID) {
  return rememberPreemptiveSession(sessions, String(sessionID))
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

  const matchesLocation = (location: { directory: string; workspaceID?: string } | undefined) =>
    !location || (location.directory === directory && location.workspaceID === workspaceID)

  async function resolveContextLimit(model: PreemptiveModelRef): Promise<number | undefined> {
    const { data: models } = await ctx.model.list({ location: { directory }, types: ["chat"] })
    const match = models.find(
      (candidate) => candidate.providerID === model.providerID && candidate.id === model.modelID,
    )
    const limit = match?.limit.context
    return typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : undefined
  }

  async function maybeCompact(sessionID: SessionID, state: PreemptiveSessionState, boundary: string | undefined) {
    if (state.inFlight) return
    const model = state.model
    const totalInputTokens = windowInputTokens(state.tokens)
    if (!model || totalInputTokens <= 0) return

    let contextLimit: number | undefined
    try {
      contextLimit = await resolveContextLimit(model)
    } catch (error) {
      if (active) {
        log(`${logTag} skipped: model catalog read failed`, {
          sessionID,
          providerID: model.providerID,
          modelID: model.modelID,
          errorType: errorType(error),
        })
      }
      return
    }
    if (!active || stop.signal.aborted) return
    if (contextLimit === undefined) {
      if (active) {
        log(`${logTag} skipped: unknown context limit`, {
          sessionID,
          providerID: model.providerID,
          modelID: model.modelID,
        })
      }
      return
    }
    if (!hasReachedPreemptiveThreshold(totalInputTokens, contextLimit)) return

    state.inFlight = true
    state.lastCompactionAt = Date.now()
    try {
      const inbox = await ctx.session.compact({ sessionID })
      if (!active) return
      state.compactedAtStep = boundary
      state.pendingInboxID = inbox?.id
      log(`${logTag} triggered`, {
        sessionID,
        providerID: model.providerID,
        modelID: model.modelID,
        inputTokens: totalInputTokens,
        contextLimit,
      })
    } catch (error) {
      state.inFlight = false
      if (active) {
        log(`${logTag} failed`, {
          sessionID,
          providerID: model.providerID,
          modelID: model.modelID,
          errorType: errorType(error),
        })
      }
    }
  }

  async function observe() {
    for await (const event of ctx.event.subscribe({
      types: [
        "session.step.ended",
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
        if (event.type === "session.deleted") {
          sessions.delete(event.data.sessionID)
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
        if (boundary !== undefined && state.compactedAtStep === boundary) continue
        state.compactedAtStep = undefined
        const lastCompactionAt = state.lastCompactionAt
        if (lastCompactionAt !== undefined && Date.now() - lastCompactionAt < PREEMPTIVE_COMPACTION_COOLDOWN_MS)
          continue
        await maybeCompact(sessionID, state, boundary)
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
