import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { hasConfiguredFallbackModels, resolveFallbackPolicy, type FallbackPolicy } from "./model-fallback-policy"
import type { RuntimeFallbackWatchdogKind } from "./runtime-fallback-watchdog"

const MAX_TRACKED_CHILD_SESSIONS = 256

type FirstPromptWatchdog = {
  readonly kindOf: (sessionID: string) => RuntimeFallbackWatchdogKind | undefined
  readonly arm: (sessionID: string, kind: RuntimeFallbackWatchdogKind, timeoutMs: number) => boolean
}

export function createRuntimeFallbackFirstPrompt(options: {
  ctx: Plugin.Context
  readConfig: () => OhMyOpenCodeConfig | undefined
  isActive: () => boolean
  watchdog: FirstPromptWatchdog
}) {
  const { ctx, readConfig, isActive, watchdog } = options
  const childSessions = new Map<string, true>()

  function observeSessionCreated(sessionID: string, parentID: string | undefined) {
    if (!parentID) {
      childSessions.delete(sessionID)
      return
    }
    if (childSessions.has(sessionID)) return
    if (childSessions.size >= MAX_TRACKED_CHILD_SESSIONS) {
      const oldest = childSessions.keys().next().value
      if (oldest !== undefined) childSessions.delete(oldest)
    }
    childSessions.set(sessionID, true)
  }

  async function readSessionInfo(sessionID: string) {
    if (typeof ctx.session.get !== "function") return undefined
    try {
      return await ctx.session.get({ sessionID })
    } catch (error) {
      if (isActive()) {
        log("[opencode-v2] runtime fallback watchdog skipped", {
          sessionID,
          kind: "first-prompt",
          reason: "session-fetch-failed",
          errorType: errorType(error),
        })
      }
      return undefined
    }
  }

  async function handlePrompt(sessionID: string) {
    if (!isActive()) return
    const config = readConfig()
    const policy = config ? resolveFallbackPolicy(config) : undefined
    if (!config || !policy || policy.mode !== "runtime") return
    const timeoutMs = policy.firstPromptTimeoutSeconds * 1000
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    const info = await readSessionInfo(sessionID)
    if (!isActive()) return
    const knownChild = childSessions.has(sessionID)
    const parentID = typeof info?.parentID === "string" && info.parentID.length > 0 ? info.parentID : undefined
    if (parentID === undefined && !knownChild) return
    if (parentID !== undefined) observeSessionCreated(sessionID, parentID)
    const agentID = typeof info?.agent === "string" && info.agent.length > 0 ? info.agent : undefined
    if (!agentID || !hasConfiguredFallbackModels(config, agentID)) {
      if (isActive()) {
        log("[opencode-v2] runtime fallback watchdog skipped", {
          sessionID,
          kind: "first-prompt",
          reason: agentID ? "no-fallback-model" : "unknown-agent",
        })
      }
      return
    }
    if (watchdog.kindOf(sessionID) !== undefined) return
    if (!watchdog.arm(sessionID, "first-prompt", timeoutMs)) return
    log("[opencode-v2] runtime fallback watchdog armed", {
      sessionID,
      kind: "first-prompt",
      timeoutSeconds: policy.firstPromptTimeoutSeconds,
    })
  }

  async function verifyExpiry(sessionID: string, config: OhMyOpenCodeConfig, policy: FallbackPolicy): Promise<boolean> {
    if (!childSessions.has(sessionID)) {
      log("[opencode-v2] runtime fallback watchdog skipped", { sessionID, kind: "first-prompt", reason: "not-child" })
      return false
    }
    const info = await readSessionInfo(sessionID)
    if (!isActive()) return false
    const agentID = typeof info?.agent === "string" && info.agent.length > 0 ? info.agent : undefined
    if (!agentID || !hasConfiguredFallbackModels(config, agentID)) {
      log("[opencode-v2] runtime fallback watchdog skipped", {
        sessionID,
        kind: "first-prompt",
        reason: agentID ? "no-fallback-model" : "unknown-agent",
      })
      return false
    }
    return policy.mode === "runtime"
  }

  function forgetSession(sessionID: string) {
    childSessions.delete(sessionID)
  }

  function clear() {
    childSessions.clear()
  }

  return { observeSessionCreated, handlePrompt, verifyExpiry, forgetSession, clear }
}
