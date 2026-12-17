import { Model } from "@opencode/plugin"
import type { SessionModelResolve } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { log } from "../shared/logger"
import type { ModelFallbackDeps } from "./model-fallback-deps"
import { modelKey, nextFallbackCandidate, resolveFallbackPolicy, type FallbackPolicy } from "./model-fallback-policy"
import { applyProactiveFallback, candidateRef } from "./model-fallback-proactive"
import { configuredModelSelection } from "./model-selection"
import {
  acceptFallback,
  addTried,
  createFallbackState,
  isSameModel,
  isSessionModelInCooldown,
  recordFailure,
  storedRef,
  type ModelRef,
  type SessionFallbackState,
} from "./runtime-fallback-state"

async function applyRetryFallback(
  deps: ModelFallbackDeps,
  event: SessionModelResolve,
  state: SessionFallbackState,
): Promise<void> {
  const { ctx, directory, readConfig, isActive, clearSession } = deps
  const pending = state.pending
  state.pending = undefined
  const config = readConfig()
  const policy = resolveFallbackPolicy(config)
  if (!config || !policy || !pending || state.agent !== event.agent) {
    clearSession(event.sessionID)
    return
  }
  const providerID = pending.failed.providerID
  if (providerID.toLowerCase() !== event.model.providerID.toLowerCase()) {
    clearSession(event.sessionID)
    return
  }
  const { data: models } = await ctx.model.list({ location: { directory }, types: ["chat"] })
  if (!isActive()) return
  const liveConfig = readConfig()
  const livePolicy = resolveFallbackPolicy(liveConfig)
  if (!liveConfig || !livePolicy) {
    clearSession(event.sessionID)
    return
  }
  addTried(state, modelKey(event.model.providerID, event.model.id))
  const currentTime = deps.now()
  const candidate = nextFallbackCandidate({
    policy: livePolicy,
    config: liveConfig,
    agentID: event.agent,
    providerID,
    models,
    tried: state.tried,
    attempts: state.attempts,
    ...(livePolicy.mode === "runtime" ? { failed: state.failed, now: currentTime } : {}),
  })
  if (!candidate) {
    event.model = storedRef(pending.failed)
    state.current = pending.failed
    state.exhausted = true
    if (!isSameModel(state.current, state.original)) deps.armFallbackTimeout(event.sessionID, livePolicy)
    return
  }
  const next = candidateRef(providerID, candidate)
  if (livePolicy.mode === "runtime") recordFailure(state, pending.failed, currentTime, livePolicy.cooldownSeconds)
  event.model = next
  acceptFallback(state, next)
  deps.armFallbackTimeout(event.sessionID, livePolicy)
  log("[opencode-v2] retrying a failed request with a same-provider fallback", {
    sessionID: event.sessionID,
    providerID,
    from: pending.failed.id,
    to: candidate.id,
    attempt: pending.attempt,
  })
}

function primaryRestoreRef(
  original: SessionFallbackState["original"],
  event: SessionModelResolve,
  config: OhMyOpenCodeConfig,
): ModelRef {
  if (original.variant !== undefined) return storedRef(original)
  const selection = configuredModelSelection(event, config)
  const variant = selection?.id === original.id ? selection.variant : undefined
  return {
    providerID: original.providerID,
    id: original.id,
    ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
  }
}

function applyTurnState(
  deps: ModelFallbackDeps,
  event: SessionModelResolve,
  state: SessionFallbackState,
  policy: FallbackPolicy,
  config: OhMyOpenCodeConfig,
): boolean {
  if (policy.mode !== "runtime" || isSameModel(state.current, state.original)) return false
  if (
    policy.restorePrimaryAfterCooldown &&
    !isSessionModelInCooldown(state, state.original, deps.now(), policy.cooldownSeconds)
  ) {
    const restored = primaryRestoreRef(state.original, event, config)
    event.model = restored
    deps.storeState(event.sessionID, createFallbackState(state.agent, restored))
    deps.cancelWatchdog(event.sessionID, "restore-primary")
    log("[opencode-v2] restored primary model after cooldown", {
      sessionID: event.sessionID,
      providerID: restored.providerID,
      to: restored.id,
    })
    return true
  }
  event.model = storedRef(state.current)
  deps.armFallbackTimeout(event.sessionID, policy)
  log("[opencode-v2] applied accepted same-provider fallback model", {
    sessionID: event.sessionID,
    providerID: state.current.providerID,
    to: state.current.id,
  })
  return true
}

export async function resolveFallbackPrimary(deps: ModelFallbackDeps, event: SessionModelResolve): Promise<void> {
  if (!deps.isActive() || event.kind !== "primary") return
  const state = deps.fallbackStates.get(event.sessionID)
  if (state?.pending) {
    await applyRetryFallback(deps, event, state)
    return
  }
  const config = deps.readConfig()
  const policy = resolveFallbackPolicy(config)
  if (!config || !policy) {
    if (state) deps.clearSession(event.sessionID)
    return
  }
  if (state && applyTurnState(deps, event, state, policy, config)) return
  const before = event.model
  await applyProactiveFallback(deps, event)
  if (!deps.isActive() || isSameModel(before, event.model)) return
  const liveConfig = deps.readConfig()
  const livePolicy = resolveFallbackPolicy(liveConfig)
  if (liveConfig && livePolicy) deps.armFallbackTimeout(event.sessionID, livePolicy)
}
