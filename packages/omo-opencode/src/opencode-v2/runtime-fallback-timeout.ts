import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { resolveFallbackPolicy, type FallbackPolicy } from "./model-fallback-policy"
import { createRuntimeFallbackFirstPrompt } from "./runtime-fallback-first-prompt"
import {
  createRuntimeFallbackWatchdog,
  MAX_TRACKED_WATCHDOG_SESSIONS,
  type RuntimeFallbackWatchdogKind,
  type WatchdogClock,
} from "./runtime-fallback-watchdog"
import { isSameModel, resetToPrimary, type SessionFallbackState } from "./runtime-fallback-state"

type ArmedTimeout = {
  readonly timeoutMs: number
  readonly timeoutSeconds: number
  loggedRearm: boolean
}

export function createRuntimeFallbackTimeout(options: {
  ctx: Plugin.Context
  readConfig: () => OhMyOpenCodeConfig | undefined
  isActive: () => boolean
  fallbackStates: Map<string, SessionFallbackState>
  storeState: (sessionID: string, state: SessionFallbackState) => void
  clearRequestKinds: (sessionID: string) => void
  clock?: WatchdogClock
}) {
  const { ctx, readConfig, isActive, fallbackStates, storeState, clearRequestKinds } = options
  const watchdog = createRuntimeFallbackWatchdog({
    ...(options.clock ? { clock: options.clock } : {}),
    onExpire: (sessionID, kind) => handleWatchdogExpiry(sessionID, kind),
    onError: (sessionID, kind, error) => {
      if (isActive()) {
        log("[opencode-v2] runtime fallback watchdog failed", { sessionID, kind, errorType: errorType(error) })
      }
    },
  })
  const firstPrompt = createRuntimeFallbackFirstPrompt({ ctx, readConfig, isActive, watchdog })
  const armedTimeouts = new Map<string, ArmedTimeout>()

  function cancelWatchdog(sessionID: string, reason: string) {
    const kind = watchdog.cancel(sessionID)
    armedTimeouts.delete(sessionID)
    if (kind && isActive()) {
      log("[opencode-v2] runtime fallback watchdog cancelled", { sessionID, kind, reason })
    }
  }

  function armFallbackTimeout(sessionID: string, policy: FallbackPolicy) {
    if (!isActive() || policy.mode !== "runtime") return
    const timeoutMs = policy.timeoutSeconds * 1000
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    if (!watchdog.arm(sessionID, "timeout", timeoutMs)) return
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
    log("[opencode-v2] runtime fallback watchdog armed", {
      sessionID,
      kind: "timeout",
      timeoutSeconds: policy.timeoutSeconds,
    })
  }

  async function handleWatchdogExpiry(sessionID: string, kind: RuntimeFallbackWatchdogKind) {
    if (!isActive()) return
    armedTimeouts.delete(sessionID)
    const config = readConfig()
    const policy = config ? resolveFallbackPolicy(config) : undefined
    if (!config || !policy || policy.mode !== "runtime") {
      log("[opencode-v2] runtime fallback watchdog skipped", { sessionID, kind, reason: "disabled" })
      return
    }
    const timeoutSeconds = kind === "timeout" ? policy.timeoutSeconds : policy.firstPromptTimeoutSeconds
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      log("[opencode-v2] runtime fallback watchdog skipped", { sessionID, kind, reason: "timeout-disabled" })
      return
    }
    if (kind === "first-prompt") {
      if (!(await firstPrompt.verifyExpiry(sessionID, config, policy))) return
      if (!isActive()) return
    }
    const state = fallbackStates.get(sessionID)
    if (kind === "timeout" && state && isSameModel(state.current, state.original)) {
      log("[opencode-v2] runtime fallback watchdog skipped", { sessionID, kind, reason: "stale-state" })
      return
    }
    const model = state ? { providerID: state.current.providerID, modelID: state.current.id } : {}
    if (state) storeState(sessionID, resetToPrimary(state))
    clearRequestKinds(sessionID)
    log("[opencode-v2] runtime fallback watchdog expired", { sessionID, kind, timeoutSeconds, ...model })
    try {
      const result = await ctx.session.interrupt({ sessionID })
      if (isActive()) {
        log("[opencode-v2] runtime fallback watchdog interrupted", {
          sessionID,
          kind,
          interrupted: result?.interrupted === true,
        })
      }
    } catch (error) {
      if (isActive()) {
        log("[opencode-v2] runtime fallback watchdog interrupt failed", {
          sessionID,
          kind,
          errorType: errorType(error),
        })
      }
    }
  }

  function handleProgress(sessionID: string, reason = "progress") {
    if (!isActive()) return
    const kind = watchdog.kindOf(sessionID)
    if (
      kind !== "timeout" ||
      reason === "experimental.idle" ||
      reason === "session.idle" ||
      reason.startsWith("session.compaction.")
    ) {
      cancelWatchdog(sessionID, reason)
      return
    }
    const armed = armedTimeouts.get(sessionID)
    const state = fallbackStates.get(sessionID)
    if (!armed || (state !== undefined && isSameModel(state.current, state.original))) {
      cancelWatchdog(sessionID, reason)
      return
    }
    if (!watchdog.arm(sessionID, "timeout", armed.timeoutMs)) return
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
