import { Model, type Plugin } from "@opencode/plugin"
import type { SessionModelResolve, SessionRetry } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { log } from "../shared/logger"
import {
  isFallbackFailureEligible,
  isStopError,
  modelKey,
  nextFallbackCandidate,
  requestKey,
  resolveFallbackPolicy,
  type FallbackCandidate,
} from "./model-fallback-policy"
import { configuredModelSelection } from "./model-selection"
import { readRosterConfig } from "./register-agents"

type ModelRef = SessionModelResolve["model"]
type FailedRef = {
  readonly providerID: ModelRef["providerID"]
  readonly id: ModelRef["id"]
  readonly variant?: ModelRef["variant"]
}
type PendingFailure = { readonly failed: FailedRef; readonly attempt: number }
type SessionFallbackState = {
  readonly agent: string
  readonly providerID: string
  readonly tried: Set<string>
  pending?: PendingFailure
  attempts: number
  exhausted: boolean
}

const MAX_TRACKED_SESSIONS = 256
const MAX_TRACKED_REQUESTS = 512
const FORCED_RETRY_DELAY_MS = 100

function failedRef(ref: ModelRef): FailedRef {
  return {
    providerID: ref.providerID,
    id: ref.id,
    ...(ref.variant === undefined ? {} : { variant: ref.variant }),
  }
}

function modelRef(providerID: ModelRef["providerID"], candidate: FallbackCandidate): ModelRef {
  return {
    providerID,
    id: Model.ID.make(candidate.id),
    ...(candidate.variant === undefined ? {} : { variant: Model.VariantID.make(candidate.variant) }),
  }
}

function storedRef(failed: FailedRef): ModelRef {
  return {
    providerID: failed.providerID,
    id: failed.id,
    ...(failed.variant === undefined ? {} : { variant: failed.variant }),
  }
}

export async function registerModelFallback(
  ctx: Plugin.Context,
  hookConfig: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!resolveFallbackPolicy(hookConfig)) return undefined

  const { directory } = ctx.location
  const readConfig = () => {
    const result = readRosterConfig(directory, { substituteDisabledProviderModels: false })
    return result.valid ? result.config : undefined
  }
  const fallbackStates = new Map<string, SessionFallbackState>()
  const requestKinds = new Map<string, "primary" | "other">()
  let active = true

  const clearSession = (sessionID: string) => {
    fallbackStates.delete(sessionID)
    const prefix = `${sessionID}\0`
    for (const key of [...requestKinds.keys()]) {
      if (key.startsWith(prefix)) requestKinds.delete(key)
    }
  }

  const storeState = (sessionID: string, state: SessionFallbackState) => {
    if (!fallbackStates.has(sessionID) && fallbackStates.size >= MAX_TRACKED_SESSIONS) {
      const oldest = fallbackStates.keys().next().value
      if (oldest !== undefined) fallbackStates.delete(oldest)
    }
    fallbackStates.set(sessionID, state)
  }

  async function applyRetryFallback(event: SessionModelResolve, state: SessionFallbackState) {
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
    if (!active) return
    const liveConfig = readConfig()
    const livePolicy = resolveFallbackPolicy(liveConfig)
    if (!liveConfig || !livePolicy) {
      clearSession(event.sessionID)
      return
    }
    const tried = new Set(state.tried)
    tried.add(modelKey(event.model.providerID, event.model.id))
    const candidate = nextFallbackCandidate({
      policy: livePolicy,
      config: liveConfig,
      agentID: event.agent,
      providerID,
      models,
      tried,
      attempts: state.attempts,
    })
    if (!candidate) {
      event.model = storedRef(pending.failed)
      state.exhausted = true
      return
    }
    event.model = modelRef(providerID, candidate)
    state.attempts++
    state.exhausted = false
    log("[opencode-v2] retrying a failed request with a same-provider fallback", {
      sessionID: event.sessionID,
      providerID,
      from: pending.failed.id,
      to: candidate.id,
      attempt: pending.attempt,
    })
  }

  async function applyProactiveFallback(event: SessionModelResolve) {
    const config = readConfig()
    const policy = resolveFallbackPolicy(config)
    if (!config || !policy || !configuredModelSelection(event, config)) return
    const [session, { data: agent }] = await Promise.all([
      ctx.session.get({ sessionID: event.sessionID }),
      ctx.agent.get({ agentID: event.agent, location: { directory } }),
    ])
    if (!active) return
    if (!session || session.model || session.parentID || !agent || agent.model || agent.mode === "subagent") return
    const { data: models } = await ctx.model.list({ location: { directory }, types: ["chat"] })
    if (!active) return
    const liveConfig = readConfig()
    const livePolicy = resolveFallbackPolicy(liveConfig)
    if (!liveConfig || !livePolicy) return
    const selection = configuredModelSelection(event, liveConfig)
    if (!selection) return
    const providerID = event.model.providerID
    if (models.some((model) => model.enabled && model.providerID === providerID && model.id === selection.id)) return
    const candidate = nextFallbackCandidate({
      policy: livePolicy,
      config: liveConfig,
      agentID: event.agent,
      providerID,
      models,
      tried: new Set(),
      attempts: 0,
    })
    if (!candidate) return
    const next = modelRef(providerID, candidate)
    if (next.id === event.model.id && next.variant === event.model.variant) return
    event.model = next
    log("[opencode-v2] selected a configured same-provider fallback model", {
      sessionID: event.sessionID,
      providerID,
      from: selection.id,
      to: candidate.id,
    })
  }

  async function handleRetry(event: SessionRetry) {
    if (!active) return
    if (requestKinds.get(requestKey(event.sessionID, event.model.providerID, event.model.id)) !== "primary") return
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
      state = {
        agent: event.agent,
        providerID: event.model.providerID,
        tried: new Set(),
        attempts: 0,
        exhausted: false,
      }
      storeState(event.sessionID, state)
    }
    const failed = failedRef(event.model)
    state.tried.add(modelKey(event.model.providerID, event.model.id))
    if (state.exhausted) {
      if (event.decision.retry) state.pending = { failed, attempt: event.attempt }
      else clearSession(event.sessionID)
      return
    }

    const { data: models } = await ctx.model.list({ location: { directory }, types: ["chat"] })
    if (!active) return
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

  const registrations: Array<{ dispose(): unknown }> = []
  const stop = new AbortController()
  let watching: Promise<void> = Promise.resolve()
  try {
    registrations.push(
      await ctx.session.hook("model.request", (event) => {
        if (!active) return
        requestKinds.set(
          requestKey(event.sessionID, event.model.providerID, event.model.id),
          event.kind === "primary" ? "primary" : "other",
        )
        if (requestKinds.size > MAX_TRACKED_REQUESTS) {
          const oldest = requestKinds.keys().next().value
          if (oldest !== undefined) requestKinds.delete(oldest)
        }
      }),
    )
    registrations.push(
      await ctx.session.hook("retry", async (event) => {
        try {
          await handleRetry(event)
        } catch {
          if (active) log("[opencode-v2] could not evaluate the model fallback retry")
        }
      }),
    )
    registrations.push(
      await ctx.session.hook("experimental.model.resolve", async (event) => {
        if (!active || event.kind !== "primary") return
        try {
          const state = fallbackStates.get(event.sessionID)
          if (state?.pending) {
            await applyRetryFallback(event, state)
            return
          }
          await applyProactiveFallback(event)
        } catch {
          if (active) log("[opencode-v2] could not evaluate the model fallback preview")
        }
      }),
    )
    watching = (async () => {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.inbox.delivered",
          "session.deleted",
        ],
        signal: stop.signal,
      })) {
        if (stop.signal.aborted) return
        const location = event.location
        if (
          location &&
          (location.directory !== ctx.location.directory || location.workspaceID !== ctx.location.workspaceID)
        ) {
          continue
        }
        const sessionID = "sessionID" in event.data ? event.data.sessionID : undefined
        if (typeof sessionID === "string") clearSession(sessionID)
      }
    })()
      .catch(() => {
        if (!stop.signal.aborted) log("[opencode-v2] could not observe session fallback lifecycle")
      })
      .then(() => undefined)
  } catch (error) {
    active = false
    stop.abort()
    fallbackStates.clear()
    requestKinds.clear()
    await Promise.allSettled(registrations.map(async (registration) => registration.dispose()))
    await watching
    throw error
  }

  return async () => {
    active = false
    stop.abort()
    fallbackStates.clear()
    requestKinds.clear()
    await Promise.allSettled([watching, ...registrations.map(async (registration) => registration.dispose())])
  }
}
