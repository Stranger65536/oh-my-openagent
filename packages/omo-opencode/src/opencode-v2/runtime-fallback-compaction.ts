import { log } from "../shared/logger"
import type { RuntimeFallbackWatchdogKind } from "./runtime-fallback-watchdog"

export const COMPACTION_WATCHDOG_BUDGET_MS = 600_000
export const MAX_TRACKED_COMPACTIONS = 256

type TimeoutWindow = {
  readonly timeoutMs: number
  readonly timeoutSeconds: number
}

export function createRuntimeFallbackCompaction(options: {
  readonly now: () => number
  readonly kindOf: (sessionID: string) => RuntimeFallbackWatchdogKind | undefined
  readonly armTimeout: (sessionID: string, delayMs: number) => boolean
  readonly cancel: (sessionID: string, reason: string) => void
  readonly windowOf: (sessionID: string) => TimeoutWindow | undefined
  readonly maxTrackedSessions?: number
}) {
  const { now, kindOf, armTimeout, cancel, windowOf } = options
  const inFlight = new Map<string, number>()
  const maxTracked = Math.max(1, options.maxTrackedSessions ?? MAX_TRACKED_COMPACTIONS)

  function start(sessionID: string): boolean {
    if (inFlight.has(sessionID)) return false
    while (inFlight.size >= maxTracked) {
      const oldest = inFlight.keys().next().value
      if (oldest === undefined) break
      inFlight.delete(oldest)
    }
    inFlight.set(sessionID, now())
    return true
  }

  function elapsedMs(sessionID: string): number | undefined {
    const startedAt = inFlight.get(sessionID)
    return startedAt === undefined ? undefined : now() - startedAt
  }

  function boundedDelay(sessionID: string, requestedMs: number): number {
    const elapsed = elapsedMs(sessionID)
    if (elapsed === undefined) return requestedMs
    return Math.max(1, Math.min(requestedMs, COMPACTION_WATCHDOG_BUDGET_MS - elapsed))
  }

  function armWithinBudget(sessionID: string, requestedMs: number): boolean {
    return armTimeout(sessionID, boundedDelay(sessionID, requestedMs))
  }

  function handleStarted(sessionID: string, reason: string): void {
    if (kindOf(sessionID) !== "timeout") {
      cancel(sessionID, reason)
      return
    }
    if (!start(sessionID)) return
    const window = windowOf(sessionID)
    if (!window || !armWithinBudget(sessionID, window.timeoutMs)) return
    log("[opencode-v2] runtime fallback watchdog deferred", {
      sessionID,
      kind: "timeout",
      timeoutSeconds: window.timeoutSeconds,
      reason,
    })
  }

  function handleEnded(sessionID: string, reason: string): void {
    const wasInFlight = inFlight.delete(sessionID)
    if (kindOf(sessionID) !== "timeout") {
      cancel(sessionID, reason)
      return
    }
    const window = windowOf(sessionID)
    if (!wasInFlight || !window) return
    if (!armTimeout(sessionID, window.timeoutMs)) return
    log("[opencode-v2] runtime fallback watchdog re-armed", {
      sessionID,
      kind: "timeout",
      timeoutSeconds: window.timeoutSeconds,
      reason,
    })
  }

  function handleExpiry(sessionID: string, timeoutSeconds: number): "deferred" | "exhausted" | undefined {
    const elapsed = elapsedMs(sessionID)
    if (elapsed === undefined) return undefined
    if (elapsed >= COMPACTION_WATCHDOG_BUDGET_MS) {
      inFlight.delete(sessionID)
      log("[opencode-v2] runtime fallback watchdog compaction budget exhausted", {
        sessionID,
        kind: "timeout",
        elapsedMs: elapsed,
        budgetMs: COMPACTION_WATCHDOG_BUDGET_MS,
      })
      return "exhausted"
    }
    const window = windowOf(sessionID)
    const timeoutMs = window?.timeoutMs ?? timeoutSeconds * 1000
    if (!armTimeout(sessionID, boundedDelay(sessionID, timeoutMs))) return undefined
    log("[opencode-v2] runtime fallback watchdog deferred", {
      sessionID,
      kind: "timeout",
      timeoutSeconds: window?.timeoutSeconds ?? timeoutSeconds,
      reason: "compaction-in-flight",
      elapsedMs: elapsed,
    })
    return "deferred"
  }

  function clearSession(sessionID: string): void {
    inFlight.delete(sessionID)
  }

  function clear(): void {
    inFlight.clear()
  }

  return {
    handleStarted,
    handleEnded,
    handleExpiry,
    armWithinBudget,
    clearSession,
    clear,
    trackedCount: () => inFlight.size,
  }
}
