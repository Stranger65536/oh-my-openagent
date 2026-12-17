import type { SessionModelResolve } from "@opencode/plugin/promise/session"
import { failureKey, isFailureInCooldown } from "./model-fallback-policy"

export type ModelRef = SessionModelResolve["model"]
export type FallbackRef = {
  readonly providerID: ModelRef["providerID"]
  readonly id: ModelRef["id"]
  readonly variant?: ModelRef["variant"]
}
export type PendingFailure = { readonly failed: FallbackRef; readonly attempt: number }
export type SessionFallbackState = {
  readonly agent: string
  readonly providerID: string
  readonly original: FallbackRef
  current: FallbackRef
  readonly tried: Set<string>
  readonly failed: Map<string, number>
  pending?: PendingFailure
  attempts: number
  exhausted: boolean
}

export const MAX_TRACKED_FAILURES = 64
export const MAX_TRACKED_TRIED = 64

export function failedRef(ref: ModelRef): FallbackRef {
  return {
    providerID: ref.providerID,
    id: ref.id,
    ...(ref.variant === undefined ? {} : { variant: ref.variant }),
  }
}

export function storedRef(failed: FallbackRef): ModelRef {
  return {
    providerID: failed.providerID,
    id: failed.id,
    ...(failed.variant === undefined ? {} : { variant: failed.variant }),
  }
}

export function createFallbackState(agent: string, model: ModelRef): SessionFallbackState {
  const original = failedRef(model)
  return {
    agent,
    providerID: model.providerID,
    original,
    current: original,
    tried: new Set(),
    failed: new Map(),
    attempts: 0,
    exhausted: false,
  }
}

export function resetToPrimary(state: SessionFallbackState): SessionFallbackState {
  return createFallbackState(state.agent, storedRef(state.original))
}

export function isSameModel(left: FallbackRef, right: FallbackRef): boolean {
  return failureKey(left) === failureKey(right)
}

export function addTried(state: SessionFallbackState, key: string): void {
  if (state.tried.has(key)) return
  if (state.tried.size >= MAX_TRACKED_TRIED) {
    const oldest = state.tried.values().next().value
    if (oldest !== undefined) state.tried.delete(oldest)
  }
  state.tried.add(key)
}

export function recordFailure(
  state: SessionFallbackState,
  ref: FallbackRef,
  now: number,
  cooldownSeconds: number,
): void {
  const key = failureKey(ref)
  if (!state.failed.has(key) && state.failed.size >= MAX_TRACKED_FAILURES) {
    for (const [entryKey, failedAt] of state.failed) {
      if (!isFailureInCooldown(state.failed, entryKey, now, cooldownSeconds)) state.failed.delete(entryKey)
    }
    while (state.failed.size >= MAX_TRACKED_FAILURES) {
      const oldest = state.failed.keys().next().value
      if (oldest === undefined) break
      state.failed.delete(oldest)
    }
  }
  state.failed.set(key, now)
}

export function isSessionModelInCooldown(
  state: SessionFallbackState,
  ref: FallbackRef,
  now: number,
  cooldownSeconds: number,
): boolean {
  return isFailureInCooldown(state.failed, failureKey(ref), now, cooldownSeconds)
}

export function acceptFallback(state: SessionFallbackState, candidate: ModelRef): void {
  state.current = failedRef(candidate)
  state.attempts += 1
  state.exhausted = false
  state.pending = undefined
}

export function resetCappedAttempts(state: SessionFallbackState, maxAttempts: number): void {
  if (maxAttempts > 0 && state.attempts >= maxAttempts) {
    state.attempts = 0
    state.tried.clear()
    state.exhausted = false
  }
}
