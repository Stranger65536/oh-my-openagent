import type { Plugin } from "@opencode/plugin"
import type { SessionModelRequest } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import type { ModelFallbackDeps } from "./model-fallback-deps"
import { requestKey, resolveFallbackPolicy } from "./model-fallback-policy"
import { resolveFallbackPrimary } from "./model-fallback-resolve"
import { handleFallbackRetry } from "./model-fallback-retry"
import { resetCappedAttempts, resetToPrimary, type SessionFallbackState } from "./runtime-fallback-state"

export const MAX_TRACKED_SESSIONS = 256
export const MAX_TRACKED_REQUESTS = 512

export type ModelFallbackController = {
  readonly requestKinds: Map<string, "primary" | "other">
  readonly fallbackStates: Map<string, SessionFallbackState>
  recordRequest(event: SessionModelRequest): void
  handleRetry(event: Parameters<typeof handleFallbackRetry>[1]): Promise<void>
  resolvePrimary(event: Parameters<typeof resolveFallbackPrimary>[1]): Promise<void>
  handleLifecycle(type: string, sessionID: string): void
  clearSession(sessionID: string): void
  clear(): void
}

export function createModelFallbackController(options: {
  ctx: Plugin.Context
  readConfig: () => OhMyOpenCodeConfig | undefined
  isActive: () => boolean
  now?: () => number
}): ModelFallbackController {
  const { ctx, readConfig, isActive } = options
  const { directory } = ctx.location
  const fallbackStates = new Map<string, SessionFallbackState>()
  const requestKinds = new Map<string, "primary" | "other">()

  function clearRequestKinds(sessionID: string) {
    const prefix = `${sessionID}\0`
    for (const key of [...requestKinds.keys()]) {
      if (key.startsWith(prefix)) requestKinds.delete(key)
    }
  }

  function clearSession(sessionID: string) {
    fallbackStates.delete(sessionID)
    clearRequestKinds(sessionID)
  }

  function storeState(sessionID: string, state: SessionFallbackState) {
    if (!fallbackStates.has(sessionID) && fallbackStates.size >= MAX_TRACKED_SESSIONS) {
      const oldest = fallbackStates.keys().next().value
      if (oldest !== undefined) fallbackStates.delete(oldest)
    }
    fallbackStates.set(sessionID, state)
  }

  const deps: ModelFallbackDeps = {
    ctx,
    directory,
    readConfig,
    isActive,
    now: options.now ?? Date.now,
    fallbackStates,
    requestKinds,
    storeState,
    clearSession,
    clearRequestKinds,
  }

  function handleLifecycle(type: string, sessionID: string) {
    if (!isActive()) return
    const state = fallbackStates.get(sessionID)
    const policy = resolveFallbackPolicy(readConfig())
    if (type === "session.deleted" || policy?.mode !== "runtime") {
      clearSession(sessionID)
      return
    }
    if (!state) {
      clearRequestKinds(sessionID)
      return
    }
    if (type === "session.execution.succeeded") {
      state.pending = undefined
      clearRequestKinds(sessionID)
      return
    }
    if (type === "session.execution.failed" || type === "session.execution.interrupted") {
      storeState(sessionID, resetToPrimary(state))
      clearRequestKinds(sessionID)
      return
    }
    if (type === "session.inbox.delivered") {
      state.pending = undefined
      resetCappedAttempts(state, policy.maxFallbackAttempts)
      clearRequestKinds(sessionID)
      return
    }
    if (type === "session.model.selected") clearSession(sessionID)
  }

  return {
    requestKinds,
    fallbackStates,
    recordRequest(event) {
      requestKinds.set(
        requestKey(event.sessionID, event.model.providerID, event.model.id),
        event.kind === "primary" ? "primary" : "other",
      )
      if (requestKinds.size > MAX_TRACKED_REQUESTS) {
        const oldest = requestKinds.keys().next().value
        if (oldest !== undefined) requestKinds.delete(oldest)
      }
    },
    handleRetry: (event) => handleFallbackRetry(deps, event),
    resolvePrimary: (event) => resolveFallbackPrimary(deps, event),
    handleLifecycle,
    clearSession,
    clear() {
      fallbackStates.clear()
      requestKinds.clear()
    },
  }
}
