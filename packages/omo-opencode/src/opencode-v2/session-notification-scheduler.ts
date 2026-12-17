export type NotificationTimer = ReturnType<typeof setTimeout>

export type SchedulerClock = {
  readonly now: () => number
  readonly setTimeout: (callback: () => void, delayMs: number) => NotificationTimer
  readonly clearTimeout: (timer: NotificationTimer) => void
}

export type IdleNotificationSchedulerConfig = {
  readonly idleConfirmationDelay: number
  readonly skipIfIncompleteTodos: boolean
  readonly maxTrackedSessions: number
  readonly activityGracePeriodMs: number
  readonly playSound: boolean
  readonly soundPath: string
}

export type IdleNotificationSchedulerDeps = {
  readonly hasIncompleteTodos: (sessionID: string) => Promise<boolean>
  readonly send: (sessionID: string) => Promise<boolean | void>
  readonly playSound: (soundPath: string) => Promise<void>
  readonly clock?: SchedulerClock
  readonly onError?: (error: unknown) => void
}

export type IdleNotificationScheduler = {
  readonly markSessionActivity: (sessionID: string) => void
  readonly scheduleIdleNotification: (sessionID: string) => void
  readonly deleteSession: (sessionID: string) => void
  readonly trackedCount: () => number
  readonly pendingCount: () => number
  readonly dispose: () => void
}

type SessionState = {
  version: number
  timer?: NotificationTimer
  scheduledAt?: number
  activitySinceIdle: boolean
  notified: boolean
  executing: boolean
}

const defaultClock: SchedulerClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer),
}

function unrefTimer(timer: NotificationTimer): void {
  if (typeof timer.unref === "function") timer.unref()
}

export function createIdleNotificationScheduler(
  config: IdleNotificationSchedulerConfig,
  deps: IdleNotificationSchedulerDeps,
): IdleNotificationScheduler {
  const clock = deps.clock ?? defaultClock
  const states = new Map<string, SessionState>()
  const maxTrackedSessions = Math.max(1, config.maxTrackedSessions)
  let disposed = false

  function clearTimer(state: SessionState): void {
    if (state.timer !== undefined) {
      clock.clearTimeout(state.timer)
      state.timer = undefined
    }
    state.scheduledAt = undefined
  }

  function storeState(sessionID: string, state: SessionState): void {
    states.delete(sessionID)
    states.set(sessionID, state)
    if (states.size <= maxTrackedSessions) return
    const oldest = states.keys().next()
    if (oldest.done) return
    const evicted = states.get(oldest.value)
    states.delete(oldest.value)
    if (evicted) clearTimer(evicted)
  }

  function createState(sessionID: string): SessionState {
    const state: SessionState = {
      version: 0,
      activitySinceIdle: false,
      notified: false,
      executing: false,
    }
    storeState(sessionID, state)
    return state
  }

  async function executeNotification(sessionID: string, version: number): Promise<void> {
    const state = states.get(sessionID)
    if (!state) return
    state.timer = undefined
    if (state.executing || state.notified || state.version !== version) {
      state.scheduledAt = undefined
      return
    }
    if (state.activitySinceIdle) {
      state.activitySinceIdle = false
      state.scheduledAt = undefined
      return
    }

    state.executing = true
    try {
      if (config.skipIfIncompleteTodos) {
        const hasPendingWork = await deps.hasIncompleteTodos(sessionID)
        if (state.version !== version) return
        if (hasPendingWork) return
      }
      if (state.version !== version) return
      if (state.activitySinceIdle) {
        state.activitySinceIdle = false
        return
      }
      state.notified = true
      const sent = await deps.send(sessionID)
      if (sent === false) {
        state.notified = false
        return
      }
      if (config.playSound && config.soundPath) await deps.playSound(config.soundPath)
    } finally {
      state.executing = false
      state.timer = undefined
      state.scheduledAt = undefined
      if (state.activitySinceIdle) {
        state.notified = false
        state.activitySinceIdle = false
      }
    }
  }

  function markSessionActivity(sessionID: string): void {
    if (disposed) return
    const state = states.get(sessionID)
    if (!state) return
    if (
      config.activityGracePeriodMs > 0 &&
      state.scheduledAt !== undefined &&
      clock.now() - state.scheduledAt <= config.activityGracePeriodMs
    ) {
      return
    }
    clearTimer(state)
    state.activitySinceIdle = true
    state.version += 1
    if (!state.executing) state.notified = false
  }

  function scheduleIdleNotification(sessionID: string): void {
    if (disposed) return
    const state = states.get(sessionID) ?? createState(sessionID)
    if (state.notified || state.timer !== undefined || state.executing) return
    state.activitySinceIdle = false
    state.scheduledAt = clock.now()
    const version = state.version + 1
    state.version = version
    const timer = clock.setTimeout(() => {
      void executeNotification(sessionID, version).catch((error) => deps.onError?.(error))
    }, config.idleConfirmationDelay)
    unrefTimer(timer)
    state.timer = timer
  }

  function deleteSession(sessionID: string): void {
    if (disposed) return
    const state = states.get(sessionID)
    if (!state) return
    clearTimer(state)
    states.delete(sessionID)
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    for (const state of states.values()) clearTimer(state)
    states.clear()
  }

  return {
    markSessionActivity,
    scheduleIdleNotification,
    deleteSession,
    trackedCount: () => states.size,
    pendingCount: () => {
      let count = 0
      for (const state of states.values()) if (state.timer !== undefined) count += 1
      return count
    },
    dispose,
  }
}
