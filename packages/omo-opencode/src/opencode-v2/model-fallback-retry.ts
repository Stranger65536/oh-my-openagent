import {
  isFallbackFailureEligible,
  isStopError,
  modelKey,
  nextFallbackCandidate,
  requestKey,
  resolveFallbackPolicy,
} from "./model-fallback-policy"
import type { ModelFallbackDeps } from "./model-fallback-deps"
import { addTried, createFallbackState, failedRef } from "./runtime-fallback-state"
import type { SessionRetry } from "@opencode/plugin/promise/session"

const FORCED_RETRY_DELAY_MS = 100

export async function handleFallbackRetry(deps: ModelFallbackDeps, event: SessionRetry): Promise<void> {
  const { ctx, directory, readConfig, isActive, fallbackStates, storeState, clearSession } = deps
  if (!isActive()) return
  if (deps.requestKinds.get(requestKey(event.sessionID, event.model.providerID, event.model.id)) !== "primary") return
  const config = readConfig()
  const policy = resolveFallbackPolicy(config)
  if (!config || !policy) {
    clearSession(event.sessionID)
    return
  }
  if (isStopError(event.error)) {
    clearSession(event.sessionID)
    return
  }
  if (!isFallbackFailureEligible(event, policy)) return

  let state = fallbackStates.get(event.sessionID)
  if (
    !state ||
    state.agent !== event.agent ||
    state.providerID.toLowerCase() !== event.model.providerID.toLowerCase()
  ) {
    state = createFallbackState(event.agent, event.model)
    storeState(event.sessionID, state)
  }
  const failed = failedRef(event.model)
  addTried(state, modelKey(event.model.providerID, event.model.id))
  if (state.exhausted) {
    if (event.decision.retry) state.pending = { failed, attempt: event.attempt }
    else clearSession(event.sessionID)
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
  const candidate = nextFallbackCandidate({
    policy: livePolicy,
    config: liveConfig,
    agentID: event.agent,
    providerID: event.model.providerID,
    models,
    tried: state.tried,
    attempts: state.attempts,
    ...(livePolicy.mode === "runtime" ? { failed: state.failed, now: deps.now() } : {}),
  })
  if (!candidate) {
    state.exhausted = true
    if (event.decision.retry) state.pending = { failed, attempt: event.attempt }
    else clearSession(event.sessionID)
    return
  }
  state.exhausted = false
  if (!event.decision.retry) event.decision = { retry: true, delay: FORCED_RETRY_DELAY_MS }
  state.pending = { failed, attempt: event.attempt }
}
