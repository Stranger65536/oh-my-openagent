import type { Plugin } from "@opencode/plugin"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"
import { rememberBounded } from "./continuation-guards"

const MAX_TRACKED_SESSIONS = 256

export type MonitorSessionActivity = {
  markStarted(sessionID: string): void
  markEnded(sessionID: string): void
  markDeleted(sessionID: string): void
  isDeleted(sessionID: string): boolean
  isActive(sessionID: string): Promise<boolean>
}

// Stock 2.5.1 emits session.execution.* lifecycle events but no session.idle/session.status to
// plugins. Track active sessions from events and fall back to public session.get time.busy/time.idle.
export function createMonitorSessionActivity(ctx: Pick<Plugin.Context, "session">): MonitorSessionActivity {
  const active = new Set<string>()
  const deleted = new Set<string>()

  const markStarted = (sessionID: string) => {
    if (sessionID.length === 0 || deleted.has(sessionID)) return
    rememberBounded(active, sessionID, MAX_TRACKED_SESSIONS)
  }
  const markEnded = (sessionID: string) => {
    active.delete(sessionID)
  }
  const markDeleted = (sessionID: string) => {
    active.delete(sessionID)
    if (sessionID.length > 0) rememberBounded(deleted, sessionID, MAX_TRACKED_SESSIONS)
  }
  const isDeleted = (sessionID: string) => deleted.has(sessionID)
  const isActive = async (sessionID: string): Promise<boolean> => {
    if (deleted.has(sessionID)) return false
    if (active.has(sessionID)) return true
    if (typeof ctx.session.get !== "function") return false
    try {
      const info = await ctx.session.get({ sessionID })
      const time = info?.time
      return time?.busy !== undefined && (time.idle === undefined || time.busy > time.idle)
    } catch (error) {
      log("[opencode-v2] monitor session activity lookup failed; deferring output", {
        sessionID,
        error: errorMessage(error),
      })
      return true
    }
  }

  return { markStarted, markEnded, markDeleted, isDeleted, isActive }
}

export async function registerMonitorIdleFlush(
  ctx: Pick<Plugin.Context, "session">,
  flushSession: (sessionID: string) => Promise<void>,
  isDeleted: (sessionID: string) => boolean = () => false,
): Promise<{ dispose(): Promise<void> }> {
  let active = true
  const registration = await ctx.session.hook("experimental.idle", async (event) => {
    if (!active) return
    const sessionID = String(event.sessionID)
    if (isDeleted(sessionID)) return
    try {
      await flushSession(sessionID)
    } catch (error) {
      log("[opencode-v2] monitor idle flush failed", { sessionID, error: errorMessage(error) })
    }
  })
  return {
    async dispose() {
      if (!active) return
      active = false
      await registration.dispose()
    },
  }
}
