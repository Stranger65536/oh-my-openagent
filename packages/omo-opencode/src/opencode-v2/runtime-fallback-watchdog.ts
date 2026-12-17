export type RuntimeFallbackWatchdogKind = "timeout" | "first-prompt"
export type WatchdogTimer = ReturnType<typeof setTimeout>
export type WatchdogClock = {
  readonly setTimeout: (callback: () => void, delayMs: number) => WatchdogTimer
  readonly clearTimeout: (timer: WatchdogTimer) => void
}

export const MAX_TRACKED_WATCHDOG_SESSIONS = 256

type WatchdogEntry = {
  readonly kind: RuntimeFallbackWatchdogKind
  readonly timer: WatchdogTimer
}

const defaultClock: WatchdogClock = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer),
}

function unrefTimer(timer: WatchdogTimer): void {
  if (typeof timer.unref === "function") timer.unref()
}

export function createRuntimeFallbackWatchdog(options: {
  readonly onExpire: (sessionID: string, kind: RuntimeFallbackWatchdogKind) => void | Promise<void>
  readonly onError?: (sessionID: string, kind: RuntimeFallbackWatchdogKind, error: unknown) => void
  readonly clock?: WatchdogClock
  readonly maxTrackedSessions?: number
}) {
  const clock = options.clock ?? defaultClock
  const maxTrackedSessions = Math.max(1, options.maxTrackedSessions ?? MAX_TRACKED_WATCHDOG_SESSIONS)
  const entries = new Map<string, WatchdogEntry>()
  let disposed = false

  function cancel(sessionID: string): RuntimeFallbackWatchdogKind | undefined {
    const entry = entries.get(sessionID)
    if (!entry) return undefined
    clock.clearTimeout(entry.timer)
    entries.delete(sessionID)
    return entry.kind
  }

  function arm(sessionID: string, kind: RuntimeFallbackWatchdogKind, timeoutMs: number): boolean {
    if (disposed || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return false
    cancel(sessionID)
    const timer = clock.setTimeout(() => {
      const current = entries.get(sessionID)
      if (!current || current.timer !== timer) return
      entries.delete(sessionID)
      if (disposed) return
      try {
        const result = options.onExpire(sessionID, kind)
        if (result && typeof result.then === "function") {
          void result.catch((error: unknown) => options.onError?.(sessionID, kind, error))
        }
      } catch (error) {
        options.onError?.(sessionID, kind, error)
      }
    }, timeoutMs)
    unrefTimer(timer)
    entries.set(sessionID, { kind, timer })
    while (entries.size > maxTrackedSessions) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      cancel(oldest)
    }
    return true
  }

  function clear(): void {
    if (disposed) return
    disposed = true
    for (const entry of entries.values()) clock.clearTimeout(entry.timer)
    entries.clear()
  }

  return {
    arm,
    cancel,
    clear,
    kindOf: (sessionID: string) => entries.get(sessionID)?.kind,
    trackedCount: () => entries.size,
  }
}
