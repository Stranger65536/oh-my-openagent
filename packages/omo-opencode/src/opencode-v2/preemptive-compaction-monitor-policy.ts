import { rememberLatest } from "../shared/remember-latest"

export const POST_COMPACTION_MONITOR_COUNT = 5
export const POST_COMPACTION_NO_TEXT_THRESHOLD = 3
export const MAX_RECOVERY_ATTEMPTS = 3
export const RECOVERY_COMPACTION_SUPPRESSION_MS = 5_000
export const MAX_TRACKED_MONITOR_SESSIONS = 256
const MAX_TRACKED_CONTENT_MESSAGES = 16

type RecoveryPending = {
  readonly requestedAt: number
  startedSeen: boolean
  inboxID?: string
}

export type MonitorSessionState = {
  remaining: number
  streak: number
  recoveryTriggered: boolean
  recoveryAttempts: number
  recoveryPending?: RecoveryPending
  contentMessageIDs: Set<string>
  lastAssistantMessageID?: string
}

type AssistantTurnOutcome = "ignored" | "reset" | "no-text" | "threshold"
type RecoveryAttemptDecision =
  | { readonly allowed: true; readonly attempt: number }
  | { readonly allowed: false; readonly reason: "active" | "exhausted" }

export function getOrCreateMonitorState(
  states: Map<string, MonitorSessionState>,
  sessionID: string,
): MonitorSessionState {
  const existing = states.get(sessionID)
  if (existing) {
    rememberLatest(states, sessionID, existing, MAX_TRACKED_MONITOR_SESSIONS)
    return existing
  }
  const state: MonitorSessionState = {
    remaining: 0,
    streak: 0,
    recoveryTriggered: false,
    recoveryAttempts: 0,
    contentMessageIDs: new Set(),
  }
  rememberLatest(states, sessionID, state, MAX_TRACKED_MONITOR_SESSIONS)
  return state
}

export function clearMonitorState(states: Map<string, MonitorSessionState>, sessionID: string): void {
  states.delete(sessionID)
}

export function clearMonitoringFields(state: MonitorSessionState): void {
  state.remaining = 0
  state.streak = 0
  state.recoveryTriggered = false
  state.contentMessageIDs.clear()
  state.lastAssistantMessageID = undefined
}

function isSuppressedRecovery(state: MonitorSessionState, now: number): boolean {
  const pending = state.recoveryPending
  if (!pending) return false
  return pending.startedSeen || now - pending.requestedAt < RECOVERY_COMPACTION_SUPPRESSION_MS
}

export function onCompactionEnded(state: MonitorSessionState, now: number): "suppressed" | "armed" {
  if (isSuppressedRecovery(state, now)) {
    state.recoveryPending = undefined
    clearMonitoringFields(state)
    return "suppressed"
  }
  state.recoveryPending = undefined
  state.remaining = POST_COMPACTION_MONITOR_COUNT
  state.streak = 0
  state.recoveryTriggered = false
  state.contentMessageIDs.clear()
  state.lastAssistantMessageID = undefined
  return "armed"
}

export function onCompactionStarted(state: MonitorSessionState, inputID?: string): void {
  const pending = state.recoveryPending
  if (pending && (pending.inboxID === undefined || inputID === undefined || pending.inboxID === inputID)) {
    pending.startedSeen = true
  }
  clearMonitoringFields(state)
}

export function onCompactionFailed(state: MonitorSessionState, now: number): boolean {
  const suppressed = isSuppressedRecovery(state, now)
  state.recoveryPending = undefined
  clearMonitoringFields(state)
  return suppressed
}

export function onRecoveryInboxCancelled(state: MonitorSessionState, inboxID: string): boolean {
  const pending = state.recoveryPending
  if (!pending || pending.inboxID === undefined || pending.inboxID !== inboxID) return false
  state.recoveryPending = undefined
  clearMonitoringFields(state)
  return true
}

export function rememberMonitorContent(state: MonitorSessionState, assistantMessageID: string): void {
  if (state.remaining <= 0) return
  state.contentMessageIDs.add(assistantMessageID)
  if (state.contentMessageIDs.size <= MAX_TRACKED_CONTENT_MESSAGES) return
  const oldest = state.contentMessageIDs.values().next().value
  if (oldest !== undefined) state.contentMessageIDs.delete(oldest)
}

export function recordAssistantTurn(state: MonitorSessionState, assistantMessageID: string): AssistantTurnOutcome {
  if (state.remaining <= 0 || state.lastAssistantMessageID === assistantMessageID) return "ignored"
  state.lastAssistantMessageID = assistantMessageID
  const hasContent = state.contentMessageIDs.delete(assistantMessageID)
  state.remaining -= 1
  if (hasContent) {
    state.streak = 0
    return "reset"
  }
  state.streak += 1
  if (state.streak >= POST_COMPACTION_NO_TEXT_THRESHOLD) {
    state.remaining = 0
    return "threshold"
  }
  return "no-text"
}

export function beginRecoveryAttempt(state: MonitorSessionState, now: number): RecoveryAttemptDecision {
  if (state.recoveryTriggered || state.recoveryPending) return { allowed: false, reason: "active" }
  if (state.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) return { allowed: false, reason: "exhausted" }
  state.recoveryAttempts += 1
  state.recoveryTriggered = true
  state.recoveryPending = { requestedAt: now, startedSeen: false }
  state.remaining = 0
  state.streak = 0
  state.contentMessageIDs.clear()
  state.lastAssistantMessageID = undefined
  return { allowed: true, attempt: state.recoveryAttempts }
}

export function completeRecoveryAttempt(state: MonitorSessionState, inboxID?: string): void {
  if (!state.recoveryPending || !inboxID) return
  state.recoveryPending.inboxID = inboxID
}

export function failRecoveryAttempt(state: MonitorSessionState): void {
  state.recoveryPending = undefined
  clearMonitoringFields(state)
}
