import type { Plugin } from "@opencode/plugin"
import type { SessionModelRequest } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import type { ModelFallbackDeps } from "./model-fallback-deps"
import { modelKey, requestKey, resolveFallbackPolicy } from "./model-fallback-policy"
import { resolveFallbackPrimary } from "./model-fallback-resolve"
import { createResolvedSelectionTracker } from "./model-fallback-selection"
import { handleFallbackRetry } from "./model-fallback-retry"
import { createRuntimeFallbackTimeout } from "./runtime-fallback-timeout"
import type { WatchdogClock } from "./runtime-fallback-watchdog"
import { resetCappedAttempts, resetToPrimary, type SessionFallbackState } from "./runtime-fallback-state"

export const MAX_TRACKED_SESSIONS = 256
export const MAX_TRACKED_REQUESTS = 512

export type ModelFallbackController = {
  readonly requestKinds: Map<string, "primary" | "other">
  readonly fallbackStates: Map<string, SessionFallbackState>
  recordRequest(event: SessionModelRequest): void
  handleRetry(event: Parameters<typeof handleFallbackRetry>[1]): Promise<void>
  resolvePrimary(event: Parameters<typeof resolveFallbackPrimary>[1]): Promise<void>
  handleLifecycle(
    type: string,
    sessionID: string,
    selectedModel?: { readonly providerID: string; readonly id: string },
  ): void
  handleProgress(sessionID: string, reason?: string): void
  handlePrompt(sessionID: string): Promise<void>
  observeSessionCreated(sessionID: string, parentID: string | undefined): void
  recordCompactionInbox(sessionID: string, inboxID: string): void
  consumeCompactionInbox(sessionID: string, inboxID: string): boolean
  clearSession(sessionID: string): void
  clear(): void
}

export function createModelFallbackController(options: {
  ctx: Plugin.Context
  readConfig: () => OhMyOpenCodeConfig | undefined
  isActive: () => boolean
  now?: () => number
  clock?: WatchdogClock
}): ModelFallbackController {
  const { ctx, readConfig, isActive } = options
  const { directory } = ctx.location
  const fallbackStates = new Map<string, SessionFallbackState>()
  const requestKinds = new Map<string, "primary" | "other">()
  const compactionInboxIDs = new Map<string, string>()
  const resolvedSelections = createResolvedSelectionTracker(MAX_TRACKED_SESSIONS)
  const timeout = createRuntimeFallbackTimeout({
    ctx,
    readConfig,
    isActive,
    fallbackStates,
    storeState,
    clearRequestKinds,
    now: options.now ?? Date.now,
    ...(options.clock ? { clock: options.clock } : {}),
  })

  function clearRequestKinds(sessionID: string) {
    const prefix = `${sessionID}\0`
    for (const key of [...requestKinds.keys()]) {
      if (key.startsWith(prefix)) requestKinds.delete(key)
    }
  }

  function clearSession(sessionID: string) {
    timeout.clearSession(sessionID)
    fallbackStates.delete(sessionID)
    resolvedSelections.delete(sessionID)
    clearRequestKinds(sessionID)
    for (const [inboxID, owner] of compactionInboxIDs) {
      if (owner === sessionID) compactionInboxIDs.delete(inboxID)
    }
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
    armFallbackTimeout: timeout.armFallbackTimeout,
    cancelWatchdog: timeout.cancelWatchdog,
  }

  function handleLifecycle(
    type: string,
    sessionID: string,
    selectedModel?: { readonly providerID: string; readonly id: string },
  ) {
    if (!isActive()) return
    const state = fallbackStates.get(sessionID)
    if (
      type === "session.model.selected" &&
      selectedModel &&
      ((state &&
        modelKey(state.current.providerID, state.current.id) ===
          modelKey(selectedModel.providerID, selectedModel.id)) ||
        resolvedSelections.matches(sessionID, selectedModel))
    ) {
      return
    }
    if (type === "session.deleted") timeout.forgetSession(sessionID)
    else if (type === "session.execution.started" || type === "session.inbox.delivered") {
      timeout.cancelTimeoutWatchdog(sessionID, type)
    } else timeout.cancelWatchdog(sessionID, type)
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
    resolvePrimary: async (event) => {
      await resolveFallbackPrimary(deps, event)
      if (isActive() && event.kind === "primary") resolvedSelections.remember(event.sessionID, event.model)
    },
    handleLifecycle,
    handleProgress: (sessionID, reason) => timeout.handleProgress(sessionID, reason),
    handlePrompt: (sessionID) => timeout.handlePrompt(sessionID),
    observeSessionCreated: (sessionID, parentID) => timeout.observeSessionCreated(sessionID, parentID),
    recordCompactionInbox(sessionID, inboxID) {
      compactionInboxIDs.delete(inboxID)
      compactionInboxIDs.set(inboxID, sessionID)
      while (compactionInboxIDs.size > MAX_TRACKED_REQUESTS) {
        const oldest = compactionInboxIDs.keys().next().value
        if (oldest === undefined) break
        compactionInboxIDs.delete(oldest)
      }
    },
    consumeCompactionInbox(sessionID, inboxID) {
      const owner = compactionInboxIDs.get(inboxID)
      if (owner === undefined) return false
      compactionInboxIDs.delete(inboxID)
      return owner === sessionID
    },
    clearSession,
    clear() {
      fallbackStates.clear()
      resolvedSelections.clear()
      requestKinds.clear()
      compactionInboxIDs.clear()
      timeout.clear()
    },
  }
}
