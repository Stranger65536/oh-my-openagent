import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { rememberBounded } from "./continuation-guards"
import {
  buildBoundedSideParentContext,
  createInjectedSideParentContextMessage,
  hasInjectedParentContext,
  type StoredContextMessage,
} from "./side-parent-context-render"
import { isSessionID, isUsableSideParent, sameLocation, sideParentID } from "./tui-side-session"

export {
  SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL,
  SIDE_PARENT_CONTEXT_MAX_BYTES,
  SIDE_PARENT_CONTEXT_MAX_MESSAGES,
  SIDE_PARENT_CONTEXT_OPEN_TAG,
} from "./side-parent-context-render"

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
const MAX_TRACKED_DELETED_SESSIONS = 256

function finiteTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

// Public session API locations only type `directory`, while host records may still carry a workspace id.
function locationWorkspaceID(location: unknown): string | undefined {
  if (!isPlainRecord(location)) return undefined
  const value = location["workspaceID"]
  return typeof value === "string" ? value : undefined
}

async function resolveSideTarget(
  ctx: Pick<Plugin.Context, "session">,
  sessionID: string,
  isActive: (sessionID: string) => boolean,
): Promise<{ readonly parentID: string; readonly boundaryTime: number } | undefined> {
  if (!isSessionID(sessionID) || !isActive(sessionID)) return undefined
  let side: SessionInfo
  try {
    side = await ctx.session.get({ sessionID })
  } catch {
    return undefined
  }
  if (!isActive(sessionID)) return undefined
  if (!side || side.id !== sessionID || !isSessionID(side.id)) return undefined
  if (side.parentID !== undefined || side.fork !== undefined || side.time?.archived !== undefined) return undefined
  const parentID = sideParentID(side)
  if (!parentID || !isActive(parentID)) return undefined
  const boundaryTime = finiteTimestamp(side.time?.created)
  if (boundaryTime === undefined) return undefined

  let parent: SessionInfo
  try {
    parent = await ctx.session.get({ sessionID: parentID })
  } catch {
    return undefined
  }
  if (!isActive(parentID)) return undefined
  if (!parent || !isUsableSideParent(parent, parentID) || parent.time?.archived !== undefined) return undefined
  if (parent.id !== parentID) return undefined
  const parentCreated = finiteTimestamp(parent.time?.created)
  if (parentCreated === undefined || parentCreated > boundaryTime) return undefined
  if (!sameLocation(parent, side) || locationWorkspaceID(parent.location) !== locationWorkspaceID(side.location)) {
    return undefined
  }
  return { parentID, boundaryTime }
}

export async function registerSideParentContext(
  ctx: Pick<Plugin.Context, "location" | "session" | "event">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return undefined
  if (
    typeof ctx.session.get !== "function" ||
    typeof ctx.session.context !== "function" ||
    typeof ctx.session.hook !== "function"
  ) {
    return undefined
  }

  let active = true
  const stop = new AbortController()
  const deletedSessions = new Set<string>()
  const isActive = (sessionID: string) => active && !stop.signal.aborted && !deletedSessions.has(sessionID)

  async function observeSessionDeletion(): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (
          event.location &&
          (event.location.directory !== ctx.location.directory ||
            event.location.workspaceID !== ctx.location.workspaceID)
        ) {
          continue
        }
        const sessionID = event.data.sessionID
        if (typeof sessionID !== "string" || sessionID.length === 0) continue
        rememberBounded(deletedSessions, sessionID, MAX_TRACKED_DELETED_SESSIONS)
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log("[opencode-v2] side parent context could not observe session deletion", {
          errorType: errorType(error),
        })
      }
    }
  }

  const handler = async (event: SessionContext): Promise<void> => {
    if (!active || stop.signal.aborted) return
    const sessionID = String(event.sessionID)
    if (!isSessionID(sessionID) || !isActive(sessionID)) return
    if (event.messages.length === 0) return
    if (!event.messages.some((message) => message.role === "user")) return
    if (hasInjectedParentContext(event.messages)) return

    try {
      const target = await resolveSideTarget(ctx, sessionID, isActive)
      if (!target || !isActive(sessionID) || !isActive(target.parentID)) return
      let stored: StoredContextMessage[]
      try {
        stored = await ctx.session.context({ sessionID: target.parentID }, { signal: stop.signal })
      } catch (error) {
        if (active && !stop.signal.aborted) {
          log("[opencode-v2] side parent context skipped after a parent context read failure", {
            sessionID,
            parentID: target.parentID,
            errorType: errorType(error),
          })
        }
        return
      }
      if (!isActive(sessionID) || !isActive(target.parentID)) return
      if (!Array.isArray(stored)) return
      const background = buildBoundedSideParentContext(stored, target.boundaryTime)
      if (!background) return
      const insertIndex = event.messages.findIndex((message) => message.role === "user")
      if (insertIndex === -1) return
      event.messages.splice(insertIndex, 0, createInjectedSideParentContextMessage(background))
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log("[opencode-v2] side parent context injection failed; leaving the request unchanged", {
          sessionID,
          errorType: errorType(error),
        })
      }
    }
  }

  let registration: Awaited<ReturnType<Plugin.Context["session"]["hook"]>>
  try {
    registration = await ctx.session.hook("context", handler)
  } catch (error) {
    active = false
    stop.abort()
    deletedSessions.clear()
    throw error
  }

  const watching = observeSessionDeletion()
  let disposed = false
  return async () => {
    if (disposed) return
    disposed = true
    active = false
    stop.abort()
    deletedSessions.clear()
    const results = await Promise.allSettled([registration.dispose(), watching])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 side parent context cleanup failed")
  }
}
