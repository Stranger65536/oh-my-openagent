import type { PluginInput } from "@opencode-ai/plugin"
import type { Plugin } from "@opencode/plugin"
import type { SessionPrompt } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import {
  findPrometheusPlans,
  normalizeSessionId,
  readBoulderState,
  reconcileStaleWorks,
} from "../features/boulder-state"
import { buildUlwExecuteContextInfo } from "../hooks/ulw-execute/context-info-builder"
import { parseUserRequest } from "../hooks/ulw-execute/parse-user-request"
import { createLightProfileBlock, createPrDeliveryBlock } from "../hooks/ulw-execute/worktree-block"
import { log } from "../shared/logger"
import { rememberBounded } from "./continuation-guards"
import { resolveActiveAgent, switchSessionAgent } from "./ulw-execute-agent"
import { appendUlwExecuteContext, isUlwExecutePrompt, substituteSessionContextPlaceholders } from "./ulw-execute-prompt"
import { findRecentSessionPlanPathFromContext } from "./ulw-execute-session-plan"
import {
  hasUnsafePlanSources,
  resolveUlwExecuteSessionsDirectory,
  resolveWorktreeContext,
} from "./ulw-execute-workspace"

export const HOOK_NAME = "ulw-execute" as const
const MAX_TRACKED_SESSIONS = 256
const MAX_MESSAGE_IDS_PER_SESSION = 64

type UlwExecuteOptions = {
  readonly sessionsDirectory?: string
  readonly now?: () => number
  readonly onWorkPrompt?: (sessionID: string) => void
}

export async function registerUlwExecute(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
  options: UlwExecuteOptions = {},
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME) || ctx.location.workspaceID) return undefined
  if (typeof ctx.session?.hook !== "function") return undefined

  const directory = ctx.location.directory
  const processed = new Map<string, Set<string>>()
  let active = true
  let disposed = false
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> | void }> = []
  let watching: Promise<void> | undefined

  function markProcessed(sessionID: string, messageID: string): void {
    let ids = processed.get(sessionID)
    if (!ids) {
      ids = new Set()
      processed.set(sessionID, ids)
    }
    rememberBounded(ids, messageID, MAX_MESSAGE_IDS_PER_SESSION)
    if (processed.size > MAX_TRACKED_SESSIONS) {
      const oldest = processed.keys().next().value
      if (oldest !== undefined) processed.delete(oldest)
    }
  }

  function wasProcessed(sessionID: string, messageID: string): boolean {
    return processed.get(sessionID)?.has(messageID) ?? false
  }

  async function processPrompt(event: SessionPrompt): Promise<void> {
    const promptText = event.prompt.text
    if (!isUlwExecutePrompt(promptText)) return
    const sessionID = event.sessionID
    const messageKey = String(sessionID)
    const messageID = String(event.messageID)
    if (wasProcessed(messageKey, messageID)) return
    options.onWorkPrompt?.(messageKey)

    const sessionId = normalizeSessionId(messageKey, "opencode")
    const timestamp = new Date().toISOString()
    const activeAgent = await resolveActiveAgent(ctx, directory)
    if (!active) return
    await switchSessionAgent(ctx, sessionID, activeAgent.switchTo)
    if (!active) return

    const sessionsDirectory = options.sessionsDirectory ?? resolveUlwExecuteSessionsDirectory()
    const reconciled = reconcileStaleWorks(directory, {
      ...(sessionsDirectory !== undefined ? { sessionsDirectory } : {}),
      ...(options.now ? { now: options.now() } : {}),
    })
    if (reconciled.demoted.length > 0) {
      log("[opencode-v2] ulw-execute paused stale works", { sessionID: messageKey, demoted: reconciled.demoted })
    }

    const existingState = readBoulderState(directory)
    const { planName, explicitWorktreePath, makePr, ship, light } = parseUserRequest(promptText)
    const { worktreePath, block } = resolveWorktreeContext(directory, explicitWorktreePath)
    const worktreeBlock =
      block + createPrDeliveryBlock({ makePr, ship }, worktreePath) + (light ? createLightProfileBlock() : "")
    const preferredPlanPath = planName
      ? null
      : await findRecentSessionPlanPathFromContext({
          context: ctx,
          directory,
          sessionID,
          availablePlans: findPrometheusPlans(directory),
        })
    if (!active) return

    const substituted = substituteSessionContextPlaceholders(promptText, sessionId, timestamp)
    if (hasUnsafePlanSources(directory, existingState)) {
      log("[opencode-v2] ulw-execute skipped context injection for an unsafe plan name", {
        sessionID: messageKey,
      })
      event.prompt.text = substituted
      markProcessed(messageKey, messageID)
      return
    }

    const contextInfo = buildUlwExecuteContextInfo({
      // The V1 builder only reads ctx.directory.
      ctx: { directory } as unknown as PluginInput,
      explicitPlanName: planName,
      existingState,
      sessionId,
      timestamp,
      activeAgent: activeAgent.name,
      worktreePath,
      worktreeBlock,
      preferredPlanPath,
    })
    event.prompt.text = appendUlwExecuteContext(substituted, contextInfo)
    markProcessed(messageKey, messageID)
    log("[opencode-v2] ulw-execute context injected", {
      sessionID: messageKey,
      hasExistingState: Boolean(existingState),
      preferredPlanPath,
      worktreePath,
    })
  }

  async function observeSessionDeletion(): Promise<void> {
    if (typeof ctx.event?.subscribe !== "function") return
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (
          event.location &&
          (event.location.directory !== directory || event.location.workspaceID !== ctx.location.workspaceID)
        ) {
          continue
        }
        const sessionID = event.data.sessionID
        if (typeof sessionID === "string" && sessionID.length > 0) processed.delete(sessionID)
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log("[opencode-v2] ulw-execute could not observe session deletion", { error: String(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    processed.clear()
    stop.abort()
    const pending = registrations.splice(0)
    const results = await Promise.allSettled([...pending.map(async (registration) => registration.dispose()), watching])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 ulw-execute cleanup failed")
  }

  try {
    registrations.push(
      await ctx.session.hook("prompt", async (event) => {
        if (!active) return
        try {
          await processPrompt(event)
        } catch (error) {
          if (active) {
            log("[opencode-v2] ulw-execute failed; leaving the prompt unchanged", {
              sessionID: String(event.sessionID),
              error: String(error),
            })
          }
        }
      }),
    )
    watching = observeSessionDeletion()
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 ulw-execute setup and cleanup failed")
    }
    throw error
  }
}
