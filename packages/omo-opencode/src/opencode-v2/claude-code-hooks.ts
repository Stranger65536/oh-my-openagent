import { clearPluginComponentsCache } from "@oh-my-opencode/claude-code-compat-core/claude-code-plugin-loader"
import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { clearClaudeHooksConfigCache, setPluginHooksConfigs } from "../hooks/claude-code-hooks/config"
import { clearPluginExtendedConfigCache } from "../hooks/claude-code-hooks/config-loader"
import { clearAllStopHookActive, clearStopHookActive } from "../hooks/claude-code-hooks/stop"
import { log } from "../shared/logger"
import { loadClaudePluginHooksConfigs, shouldRegisterClaudeCodeHooks } from "./claude-code-hooks-config"
import { handleClaudePrompt, injectClaudeHookContext } from "./claude-code-hooks-prompt"
import { handleClaudeCompaction, handleClaudeIdle, type ClaudeStopTracking } from "./claude-code-hooks-session"
import { createClaudeToolInputCache, handleClaudeToolAfter, handleClaudeToolBefore } from "./claude-code-hooks-tools"
import { rememberBounded } from "./continuation-guards"
import { readRosterConfig } from "./register-agents"

const MAX_TRACKED_SESSIONS = 256

type ClaudeCodeHooksContext = Pick<Plugin.Context, "location" | "session" | "tool"> &
  Partial<Pick<Plugin.Context, "permission" | "event">>

export async function registerClaudeCodeHooks(
  ctx: ClaudeCodeHooksContext,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!shouldRegisterClaudeCodeHooks(ctx, config)) return undefined
  const directory = ctx.location.directory
  const workspaceID = ctx.location.workspaceID
  const inputCache = createClaudeToolInputCache()
  const tracking: ClaudeStopTracking = { failed: new Set(), interrupted: new Set() }
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> | void }> = []
  let active = true
  let disposed = false
  let watching: Promise<void> | undefined
  let currentConfig = config

  const matchesLocation = (location: { directory: string; workspaceID?: string } | undefined) =>
    !location || (location.directory === directory && location.workspaceID === workspaceID)

  async function applyPluginHooks(): Promise<void> {
    const result = await loadClaudePluginHooksConfigs(currentConfig)
    if (!active || stop.signal.aborted) return
    setPluginHooksConfigs(directory, result.hooksConfigs)
  }

  async function observe(): Promise<void> {
    const eventDomain = ctx.event
    if (typeof eventDomain?.subscribe !== "function") return
    try {
      for await (const event of eventDomain.subscribe({
        types: [
          "session.deleted",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.execution.started",
          "config.updated",
        ],
        signal: stop.signal,
      })) {
        if (!active || stop.signal.aborted) return
        if (event.location && !matchesLocation(event.location)) continue
        if (event.type === "config.updated") {
          clearClaudeHooksConfigCache()
          clearPluginExtendedConfigCache()
          clearPluginComponentsCache()
          try {
            const next = readRosterConfig(directory, { substituteDisabledProviderModels: false })
            if (next.valid && next.config) currentConfig = next.config
          } catch (error) {
            if (active && !stop.signal.aborted) {
              log("[opencode-v2] claude-code-hooks could not read live config", { error: String(error) })
            }
          }
          await applyPluginHooks()
          continue
        }
        const data = event.data
        if (!data || typeof data !== "object" || !("sessionID" in data) || typeof data.sessionID !== "string") {
          continue
        }
        const sessionID = data.sessionID
        if (event.type === "session.deleted") {
          inputCache.clearSession(sessionID)
          clearStopHookActive(sessionID)
          tracking.failed.delete(sessionID)
          tracking.interrupted.delete(sessionID)
          continue
        }
        if (event.type === "session.execution.failed") {
          rememberBounded(tracking.failed, sessionID, MAX_TRACKED_SESSIONS)
          continue
        }
        if (event.type === "session.execution.interrupted") {
          rememberBounded(tracking.interrupted, sessionID, MAX_TRACKED_SESSIONS)
          continue
        }
        if (event.type === "session.execution.started") {
          tracking.failed.delete(sessionID)
          tracking.interrupted.delete(sessionID)
        }
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log("[opencode-v2] claude-code-hooks could not observe events", { error: String(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    stop.abort()
    inputCache.clear()
    tracking.failed.clear()
    tracking.interrupted.clear()
    clearAllStopHookActive()
    clearClaudeHooksConfigCache()
    clearPluginExtendedConfigCache()
    setPluginHooksConfigs(directory, [])
    clearPluginComponentsCache()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 Claude Code hooks cleanup failed")
  }

  try {
    await applyPluginHooks()
    registrations.push(
      await ctx.session.hook("prompt", async (event) => {
        if (!active) return
        await handleClaudePrompt(event, { directory, session: ctx.session })
      }),
    )
    registrations.push(
      await ctx.session.hook("context", (event) => {
        if (!active) return
        injectClaudeHookContext(event)
      }),
    )
    registrations.push(
      await ctx.tool.hook("execute.before", async (event) => {
        if (!active) return
        await handleClaudeToolBefore(event, { directory, permission: ctx.permission, inputCache })
      }),
    )
    registrations.push(
      await ctx.tool.hook("execute.after", async (event) => {
        if (!active) return
        await handleClaudeToolAfter(event, { directory, inputCache })
      }),
    )
    registrations.push(
      await ctx.session.hook("compaction", async (event) => {
        if (!active) return
        await handleClaudeCompaction(event, directory)
      }),
    )
    registrations.push(
      await ctx.session.hook("experimental.idle", async (event) => {
        if (!active) return
        await handleClaudeIdle(event, { directory, session: ctx.session, tracking })
      }),
    )
    watching = observe()
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 Claude Code hooks setup and cleanup failed")
    }
    throw error
  }
}
