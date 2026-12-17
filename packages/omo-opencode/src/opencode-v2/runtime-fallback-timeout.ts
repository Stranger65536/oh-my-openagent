import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import type { FallbackPolicy } from "./model-fallback-policy"
import { createRuntimeFallbackCompaction } from "./runtime-fallback-compaction"
import { createRuntimeFallbackExpiry, type RuntimeFallbackArmedTimeout } from "./runtime-fallback-expiry"
import { createRuntimeFallbackFirstPrompt } from "./runtime-fallback-first-prompt"
import {
  createRuntimeFallbackWatchdog,
  MAX_TRACKED_WATCHDOG_SESSIONS,
  type WatchdogClock,
} from "./runtime-fallback-watchdog"
import { isSameModel, type SessionFallbackState } from "./runtime-fallback-state"

export function createRuntimeFallbackTimeout(options: {
  ctx: Plugin.Context
  readConfig: () => OhMyOpenCodeConfig | undefined
  isActive: () => boolean
  fallbackStates: Map<string, SessionFallbackState>
  storeState: (sessionID: string, state: SessionFallbackState) => void
  clearRequestKinds: (sessionID: string) => void
  clock?: WatchdogClock
  now?: () => number
}) {
  const { ctx, readConfig, isActive, fallbackStates, storeState, clearRequestKinds } = options
  const now = options.now ?? Date.now
  let expiry: ReturnType<typeof createRuntimeFallbackExpiry>
  const watchdog = createRuntimeFallbackWatchdog({
    ...(options.clock ? { clock: options.clock } : {}),
    onExpire: (sessionID, kind) => expiry.handleWatchdogExpiry(sessionID, kind),
    onError: (sessionID, kind, error) => {
      if (isActive()) {
        log("[opencode-v2] runtime fallback watchdog failed", { sessionID, kind, errorType: errorType(error) })
      }
    },
  })
  const firstPrompt = createRuntimeFallbackFirstPrompt({ ctx, readConfig, isActive, watchdog })
  const armedTimeouts = new Map<string, RuntimeFallbackArmedTimeout>()
  const compaction = createRuntimeFallbackCompaction({
    now,
    kindOf: (sessionID) => watchdog.kindOf(sessionID),
    armTimeout: (sessionID, delayMs) => watchdog.arm(sessionID, "timeout", delayMs),
    cancel: (sessionID, reason) => cancelWatchdog(sessionID, reason),
    windowOf: (sessionID) => {
      const armed = armedTimeouts.get(sessionID)
      return armed ? { timeoutMs: armed.timeoutMs, timeoutSeconds: armed.timeoutSeconds } : undefined
    },
  })
  expiry = createRuntimeFallbackExpiry({
    ctx,
    readConfig,
    isActive,
    fallbackStates,
    storeState,
    clearRequestKinds,
    armedTimeouts,
    compaction,
    firstPrompt,
  })

  function cancelWatchdog(sessionID: string, reason: string) {
    const kind = watchdog.cancel(sessionID)
    armedTimeouts.delete(sessionID)
    compaction.clearSession(sessionID)
    if (kind && isActive()) {
      log("[opencode-v2] runtime fallback watchdog cancelled", { sessionID, kind, reason })
    }
  }

  function armFallbackTimeout(sessionID: string, policy: FallbackPolicy) {
    if (!isActive() || policy.mode !== "runtime") return
    const timeoutMs = policy.timeoutSeconds * 1000
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    armedTimeouts.delete(sessionID)
    armedTimeouts.set(sessionID, {
      timeoutMs,
      timeoutSeconds: policy.timeoutSeconds,
      loggedRearm: false,
    })
    while (armedTimeouts.size > MAX_TRACKED_WATCHDOG_SESSIONS) {
      const oldest = armedTimeouts.keys().next().value
      if (oldest === undefined) break
      armedTimeouts.delete(oldest)
    }
    if (!compaction.armWithinBudget(sessionID, timeoutMs)) {
      armedTimeouts.delete(sessionID)
      return
    }
    log("[opencode-v2] runtime fallback watchdog armed", {
      sessionID,
      kind: "timeout",
      timeoutSeconds: policy.timeoutSeconds,
    })
  }

  function handleProgress(sessionID: string, reason = "progress") {
    if (!isActive()) return
    if (reason === "session.compaction.started") {
      compaction.handleStarted(sessionID, reason)
      return
    }
    if (reason === "session.compaction.ended" || reason === "session.compaction.failed") {
      compaction.handleEnded(sessionID, reason)
      return
    }
    const kind = watchdog.kindOf(sessionID)
    if (kind !== "timeout" || reason === "experimental.idle" || reason === "session.idle") {
      cancelWatchdog(sessionID, reason)
      return
    }
    const armed = armedTimeouts.get(sessionID)
    const state = fallbackStates.get(sessionID)
    if (!armed || (state !== undefined && isSameModel(state.current, state.original))) {
      cancelWatchdog(sessionID, reason)
      return
    }
    if (!compaction.armWithinBudget(sessionID, armed.timeoutMs)) return
    if (!armed.loggedRearm) {
      armed.loggedRearm = true
      log("[opencode-v2] runtime fallback watchdog re-armed", {
        sessionID,
        kind: "timeout",
        timeoutSeconds: armed.timeoutSeconds,
        reason,
      })
    }
  }

  function cancelTimeoutWatchdog(sessionID: string, reason: string) {
    if (watchdog.kindOf(sessionID) !== "timeout") return
    cancelWatchdog(sessionID, reason)
  }

  function clearSession(sessionID: string) {
    cancelWatchdog(sessionID, "session-cleared")
  }

  function forgetSession(sessionID: string) {
    firstPrompt.forgetSession(sessionID)
    cancelWatchdog(sessionID, "session-deleted")
  }

  function clear() {
    firstPrompt.clear()
    compaction.clear()
    armedTimeouts.clear()
    watchdog.clear()
  }

  return {
    armFallbackTimeout,
    cancelWatchdog,
    cancelTimeoutWatchdog,
    handlePrompt: firstPrompt.handlePrompt,
    observeSessionCreated: firstPrompt.observeSessionCreated,
    handleProgress,
    clearSession,
    forgetSession,
    clear,
  }
}
