import { isRecord } from "@oh-my-opencode/utils"
import type { OhMyOpenCodeConfig } from "../config"
import { parseAnthropicTokenLimitError } from "../hooks/anthropic-context-window-limit-recovery/parser"
import type { ParsedTokenLimitError } from "../hooks/anthropic-context-window-limit-recovery/types"
import { rememberLatest } from "../shared/remember-latest"

export const CONTEXT_WINDOW_RECOVERY_HOOK = "anthropic-context-window-limit-recovery"
export const MAX_TRACKED_SESSIONS = 256
export const MAX_TRACKED_REQUESTS = 512
export const MAX_RECOVERY_ATTEMPTS = 2
export const RECOVERY_WINDOW_MS = 120_000
export const RECOVERY_RESET_MS = 300_000
export const CONTINUATION_METADATA_KEY = "oh-my-openagent.context-window-recovery"
export const CONTINUATION_TEXT =
  "Automatic context window recovery compaction completed. Continue from the compacted summary, resuming the active task without repeating completed work."
export const CONTINUATION_DESCRIPTION = "Continue after context window recovery"

export type RequestKind = "primary" | "other"
export type RecoveryCompactionPhase = "requested" | "in_flight" | "failed"
export type RecoveryEpisode = {
  readonly id: number
  readonly errorType: string
  readonly currentTokens: number
  readonly maxTokens: number
  readonly messageIndex?: number
  readonly requestId?: string
  compaction: RecoveryCompactionPhase
  inboxID?: string
  continuationAttempted: boolean
  externalSyntheticSeen: boolean
}
export type RecoveryBudget = {
  attempts: number
  windowStartedAt: number
  lastAttemptAt: number
}
export type SessionRecoveryState = {
  lastRequestKind?: RequestKind
  episode?: RecoveryEpisode
  compactionInFlight?: "plugin" | "host"
  budget?: RecoveryBudget
}
export type RecoveryContext = {
  readonly sessions: Map<string, SessionRecoveryState>
  readonly requestKinds: Map<string, RequestKind>
  nextEpisodeID: number
}

export function createRecoveryContext(): RecoveryContext {
  return { sessions: new Map(), requestKinds: new Map(), nextEpisodeID: 1 }
}

export function shouldRegisterContextWindowRecovery(
  config: OhMyOpenCodeConfig | undefined,
  workspaceID: string | undefined,
): boolean {
  if (!config || config.disabled_hooks?.includes(CONTEXT_WINDOW_RECOVERY_HOOK)) return false
  return workspaceID === undefined
}

function normalizeSessionError(error: unknown): unknown {
  if (!isRecord(error)) return error
  const response = error.response
  if (!isRecord(response) || typeof response.body !== "string") return error
  const data = isRecord(error.data) ? error.data : {}
  return { ...error, data: { ...data, responseBody: response.body } }
}

export function parseSessionTokenLimitError(error: unknown): ParsedTokenLimitError | undefined {
  return parseAnthropicTokenLimitError(normalizeSessionError(error)) ?? undefined
}

export function recoveryLogFields(parsed: ParsedTokenLimitError) {
  return {
    errorType: parsed.errorType,
    currentTokens: parsed.currentTokens,
    maxTokens: parsed.maxTokens,
    messageIndex: parsed.messageIndex,
    requestId: parsed.requestId,
  }
}

export function resetRecoveryEpisode(sessionState: SessionRecoveryState): void {
  sessionState.episode = undefined
  sessionState.compactionInFlight = undefined
}

export function isFailedRecoveryEpisode(sessionState: SessionRecoveryState): boolean {
  return sessionState.episode?.compaction === "failed"
}

export function requestKey(sessionID: string, providerID: string, modelID: string): string {
  return `${sessionID}\0${providerID.toLowerCase()}\0${modelID.toLowerCase()}`
}

export function rememberRequestKind(context: RecoveryContext, key: string, kind: RequestKind): void {
  rememberLatest(context.requestKinds, key, kind, MAX_TRACKED_REQUESTS)
}

export function getRequestKind(context: RecoveryContext, key: string): RequestKind | undefined {
  return context.requestKinds.get(key)
}

export function getOrCreateSessionState(context: RecoveryContext, sessionID: string): SessionRecoveryState {
  const existing = context.sessions.get(sessionID)
  if (existing) {
    rememberLatest(context.sessions, sessionID, existing, MAX_TRACKED_SESSIONS)
    return existing
  }
  const state: SessionRecoveryState = { compactionInFlight: undefined }
  const evicted = rememberLatest(context.sessions, sessionID, state, MAX_TRACKED_SESSIONS)
  if (evicted !== undefined) clearRequestKinds(context, evicted)
  return state
}

export function clearRequestKinds(context: RecoveryContext, sessionID: string): void {
  const prefix = `${sessionID}\0`
  for (const key of [...context.requestKinds.keys()]) {
    if (key.startsWith(prefix)) context.requestKinds.delete(key)
  }
}

export function clearSessionState(context: RecoveryContext, sessionID: string): void {
  context.sessions.delete(sessionID)
  clearRequestKinds(context, sessionID)
}

export function allowRecoveryAttempt(state: SessionRecoveryState, now: number): boolean {
  const budget = state.budget
  if (!budget || now - budget.lastAttemptAt > RECOVERY_RESET_MS || now - budget.windowStartedAt >= RECOVERY_WINDOW_MS) {
    state.budget = { attempts: 1, windowStartedAt: now, lastAttemptAt: now }
    return true
  }
  if (budget.attempts >= MAX_RECOVERY_ATTEMPTS) return false
  budget.attempts += 1
  budget.lastAttemptAt = now
  return true
}
