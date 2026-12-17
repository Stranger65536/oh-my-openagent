import type { Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionIdle } from "@opencode/plugin/promise/session"
import { executePreCompactHooks } from "../hooks/claude-code-hooks/pre-compact"
import {
  clearStopHookActive,
  executeStopHooks,
  getStopHookActive,
  setStopHookActive,
} from "../hooks/claude-code-hooks/stop"
import { log } from "../shared/logger"
import { loadClaudeHookConfigs } from "./claude-code-hooks-config"

export type ClaudeStopTracking = {
  readonly failed: Set<string>
  readonly interrupted: Set<string>
}

export type ClaudeSessionDeps = {
  readonly directory: string
  readonly session: Pick<Plugin.Context["session"], "get" | "synthetic">
  readonly tracking: ClaudeStopTracking
}

export async function handleClaudeCompaction(event: SessionCompaction, directory: string): Promise<void> {
  const { hooks, extended } = await loadClaudeHookConfigs(directory)
  if (!hooks) return
  const result = await executePreCompactHooks({ sessionId: String(event.sessionID), cwd: directory }, hooks, extended)
  if (result.context.length === 0) return
  for (const context of result.context) event.system.push({ type: "text", text: context })
  log("[opencode-v2] claude-code-hooks PreCompact injected context", {
    sessionID: String(event.sessionID),
    contextCount: result.context.length,
  })
}

export async function handleClaudeIdle(event: SessionIdle, deps: ClaudeSessionDeps): Promise<void> {
  const sessionID = String(event.sessionID)
  const { hooks, extended } = await loadClaudeHookConfigs(deps.directory)
  if (!hooks) {
    deps.tracking.failed.delete(sessionID)
    deps.tracking.interrupted.delete(sessionID)
    return
  }

  let parentSessionID: string | undefined
  try {
    const info = await deps.session.get({ sessionID: event.sessionID })
    parentSessionID = typeof info?.parentID === "string" && info.parentID.length > 0 ? info.parentID : undefined
  } catch (error) {
    log("session.idle parent session lookup failed", { sessionID, error: String(error) })
  }

  // session.get().outcome is still the previous execution at experimental.idle time, so only execution events are authoritative.
  const failed = deps.tracking.failed.delete(sessionID)
  const interrupted = deps.tracking.interrupted.delete(sessionID)
  const stopHookActiveBefore = getStopHookActive(sessionID)
  const result = await executeStopHooks(
    {
      sessionId: sessionID,
      parentSessionId: parentSessionID,
      cwd: deps.directory,
    },
    hooks,
    extended,
  )

  if (result.block && result.injectPrompt) {
    if (parentSessionID !== undefined || failed || interrupted) {
      log("Stop hook block ignored", {
        sessionID,
        interrupted,
        endedWithError: failed,
        child: parentSessionID !== undefined,
      })
      return
    }
    if (stopHookActiveBefore) {
      log("[opencode-v2] claude-code-hooks Stop hook block skipped to avoid loop", { sessionID })
      return
    }
    setStopHookActive(sessionID, true)
    try {
      await deps.session.synthetic({
        sessionID: event.sessionID,
        text: result.injectPrompt,
        description: "Claude Code Stop hook",
        metadata: { source: "omo-claude-code-stop" },
        delivery: "queue",
        resume: true,
      })
      log("[opencode-v2] claude-code-hooks Stop hook injected prompt", { sessionID })
    } catch (error) {
      clearStopHookActive(sessionID)
      log("[opencode-v2] claude-code-hooks Stop hook prompt injection failed", {
        sessionID,
        error: String(error),
      })
    }
    return
  }

  if (result.block) {
    log("[opencode-v2] claude-code-hooks Stop hook blocked without prompt", {
      sessionID,
      reason: result.reason ?? null,
    })
    return
  }
  clearStopHookActive(sessionID)
}
