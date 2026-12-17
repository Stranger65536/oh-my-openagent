import type { Plugin } from "@opencode/plugin"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import {
  hasReachedPreemptiveThreshold,
  windowInputTokens,
  type PreemptiveSessionState,
} from "./preemptive-compaction-policy"

const logTag = "[opencode-v2] preemptive compaction"

type TriggerSessionID = Parameters<Plugin.Context["session"]["compact"]>[0]["sessionID"]

export async function runPreemptiveCompactionTrigger(args: {
  readonly ctx: Pick<Plugin.Context, "model" | "session">
  readonly directory: string
  readonly sessionID: TriggerSessionID
  readonly state: PreemptiveSessionState
  readonly boundary: string | undefined
  readonly isActive: () => boolean
  readonly signal: AbortSignal
}): Promise<void> {
  const { ctx, directory, sessionID, state, boundary, isActive, signal } = args
  if (state.inFlight) return
  const model = state.model
  const totalInputTokens = windowInputTokens(state.tokens)
  if (!model || totalInputTokens <= 0) return

  let contextLimit: number | undefined
  try {
    const { data: models } = await ctx.model.list({ location: { directory }, types: ["chat"] })
    const match = models.find(
      (candidate) => candidate.providerID === model.providerID && candidate.id === model.modelID,
    )
    const limit = match?.limit.context
    contextLimit = typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : undefined
  } catch (error) {
    if (isActive()) {
      log(`${logTag} skipped: model catalog read failed`, {
        sessionID,
        providerID: model.providerID,
        modelID: model.modelID,
        errorType: errorType(error),
      })
    }
    return
  }
  if (!isActive() || signal.aborted) return
  if (contextLimit === undefined) {
    if (isActive()) {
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
    if (!isActive()) return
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
    if (isActive()) {
      log(`${logTag} failed`, {
        sessionID,
        providerID: model.providerID,
        modelID: model.modelID,
        errorType: errorType(error),
      })
    }
  }
}
