import { rememberLatest } from "../shared/remember-latest"

const PREEMPTIVE_COMPACTION_THRESHOLD = 0.78
export const PREEMPTIVE_COMPACTION_COOLDOWN_MS = 60_000
const MAX_TRACKED_PREEMPTIVE_SESSIONS = 256

type PreemptiveUsageTokens = {
  readonly input?: number
  readonly cache?: { readonly read?: number; readonly write?: number }
}

export type PreemptiveModelRef = { readonly providerID: string; readonly modelID: string }

export type PreemptiveSessionState = {
  model?: PreemptiveModelRef
  tokens?: PreemptiveUsageTokens
  inFlight: boolean
  compactedAtStep?: string
  lastCompactionAt?: number
  pendingInboxID?: unknown
}

export function rememberPreemptiveSession(
  sessions: Map<string, PreemptiveSessionState>,
  sessionID: string,
): PreemptiveSessionState {
  const existing = sessions.get(sessionID)
  if (existing) return existing
  const state: PreemptiveSessionState = { inFlight: false }
  rememberLatest(sessions, sessionID, state, MAX_TRACKED_PREEMPTIVE_SESSIONS)
  return state
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

// A cold-cache turn reports most of its prompt as cache.write; it occupies the window like any input.
export function windowInputTokens(tokens: PreemptiveUsageTokens | undefined): number {
  if (!tokens) return 0
  return (
    finiteNonNegative(tokens.input) + finiteNonNegative(tokens.cache?.read) + finiteNonNegative(tokens.cache?.write)
  )
}

export function hasReachedPreemptiveThreshold(inputTokens: number, contextLimit: number): boolean {
  if (inputTokens <= 0 || contextLimit <= 0) return false
  return inputTokens / contextLimit >= PREEMPTIVE_COMPACTION_THRESHOLD
}
