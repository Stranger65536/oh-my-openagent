import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { resolveFallbackPolicy, type FallbackPolicy } from "./model-fallback-policy"
import type { RuntimeFallbackWatchdogKind } from "./runtime-fallback-watchdog"
import { isSameModel, resetToPrimary, type SessionFallbackState } from "./runtime-fallback-state"

export type RuntimeFallbackArmedTimeout = {
  readonly timeoutMs: number
  readonly timeoutSeconds: number
  loggedRearm: boolean
}

type CompactionExpiry = {
  handleExpiry(sessionID: string, timeoutSeconds: number): "deferred" | "exhausted" | undefined
  clearSession(sessionID: string): void
}

type FirstPromptExpiry = {
  verifyExpiry(sessionID: string, config: OhMyOpenCodeConfig, policy: FallbackPolicy): Promise<boolean>
}

export function createRuntimeFallbackExpiry(options: {
  ctx: Plugin.Context
  readConfig: () => OhMyOpenCodeConfig | undefined
  isActive: () => boolean
  fallbackStates: Map<string, SessionFallbackState>
  storeState: (sessionID: string, state: SessionFallbackState) => void
  clearRequestKinds: (sessionID: string) => void
  armedTimeouts: Map<string, RuntimeFallbackArmedTimeout>
  compaction: CompactionExpiry
  firstPrompt: FirstPromptExpiry
}) {
  const {
    ctx,
    readConfig,
    isActive,
    fallbackStates,
    storeState,
    clearRequestKinds,
    armedTimeouts,
    compaction,
    firstPrompt,
  } = options

  async function handleWatchdogExpiry(sessionID: string, kind: RuntimeFallbackWatchdogKind) {
    if (!isActive()) return
    const config = readConfig()
    const policy = config ? resolveFallbackPolicy(config) : undefined
    if (!config || !policy || policy.mode !== "runtime") {
      armedTimeouts.delete(sessionID)
      compaction.clearSession(sessionID)
      log("[opencode-v2] runtime fallback watchdog skipped", { sessionID, kind, reason: "disabled" })
      return
    }
    const timeoutSeconds = kind === "timeout" ? policy.timeoutSeconds : policy.firstPromptTimeoutSeconds
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      armedTimeouts.delete(sessionID)
      compaction.clearSession(sessionID)
      log("[opencode-v2] runtime fallback watchdog skipped", { sessionID, kind, reason: "timeout-disabled" })
      return
    }
    if (kind === "timeout" && compaction.handleExpiry(sessionID, timeoutSeconds) === "deferred") return
    if (kind === "first-prompt") {
      if (!(await firstPrompt.verifyExpiry(sessionID, config, policy))) return
      if (!isActive()) return
    }
    armedTimeouts.delete(sessionID)
    compaction.clearSession(sessionID)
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

  return { handleWatchdogExpiry }
}
