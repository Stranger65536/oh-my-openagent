import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"
import { rememberBounded } from "./continuation-guards"
import { createTeamIdleWakeHandler, type TeamIdleWakeOptions } from "./team-idle-wake"
import { createTeamMemberEventHandler } from "./team-member-events"

const MAX_TRACKED_SESSIONS = 256
const LIFECYCLE_EVENT_TYPES = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
] as const

type TeamLifecycleContext = Pick<Plugin.Context, "location" | "session" | "event"> &
  Partial<Pick<Plugin.Context, "agent" | "model">>

// V1 gates the team session event handlers only on team_mode.enabled; disabled_hooks has no
// per-name entries for them, so the preview mirrors that gate (plus local workspace).
export async function registerTeamLifecycle(
  ctx: TeamLifecycleContext,
  config: OhMyOpenCodeConfig | undefined,
  options: TeamIdleWakeOptions = {},
): Promise<Plugin.Cleanup | undefined> {
  const teamConfig = config?.team_mode
  if (!teamConfig?.enabled || ctx.location.workspaceID) return undefined

  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  const deletedSessions = new Set<string>()
  const inFlight = new Set<string>()
  let active = true
  let disposed = false
  let watching: Promise<void> | undefined

  const idleHandler = createTeamIdleWakeHandler(ctx, teamConfig, options)
  const eventHandler = createTeamMemberEventHandler(ctx, teamConfig)

  async function observeLifecycleEvents(): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({ types: LIFECYCLE_EVENT_TYPES, signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (
          event.location &&
          (event.location.directory !== ctx.location.directory ||
            event.location.workspaceID !== ctx.location.workspaceID)
        )
          continue
        if (event.type === "session.deleted") {
          const sessionID = String(event.data.sessionID)
          if (sessionID.length > 0) rememberBounded(deletedSessions, sessionID, MAX_TRACKED_SESSIONS)
        }
        try {
          await eventHandler(event)
        } catch (error) {
          if (active) {
            log("[opencode-v2] team lifecycle event handler failed", {
              type: event.type,
              error: errorMessage(error),
            })
          }
        }
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log("[opencode-v2] team lifecycle could not observe session events", { error: errorMessage(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    stop.abort()
    inFlight.clear()
    deletedSessions.clear()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 team lifecycle cleanup failed")
  }

  try {
    registrations.push(
      await ctx.session.hook("experimental.idle", async (event) => {
        if (!active) return
        const sessionID = String(event.sessionID)
        if (deletedSessions.has(sessionID) || inFlight.has(sessionID)) return
        inFlight.add(sessionID)
        try {
          await idleHandler(event)
        } catch (error) {
          if (active) {
            log("[opencode-v2] team idle wake hint hook failed", { sessionID, error: errorMessage(error) })
          }
        } finally {
          inFlight.delete(sessionID)
        }
      }),
    )
    watching = observeLifecycleEvents()
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 team lifecycle setup and cleanup failed")
    }
    throw error
  }
}
