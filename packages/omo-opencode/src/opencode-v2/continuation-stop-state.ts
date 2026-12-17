import { rememberBounded } from "./continuation-guards"

const MAX_TRACKED_SESSIONS = 256

export type ContinuationStopState = {
  stop(sessionID: string): void
  clear(sessionID: string): boolean
  has(sessionID: string): boolean
  clearAll(): void
}

export function createContinuationStopState(): ContinuationStopState {
  const stoppedSessions = new Set<string>()
  return {
    stop(sessionID) {
      rememberBounded(stoppedSessions, sessionID, MAX_TRACKED_SESSIONS)
    },
    clear(sessionID) {
      return stoppedSessions.delete(sessionID)
    },
    has(sessionID) {
      return stoppedSessions.has(sessionID)
    },
    clearAll() {
      stoppedSessions.clear()
    },
  }
}
