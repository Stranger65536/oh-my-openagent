import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { rememberBounded } from "./continuation-guards"
import { buildBtwSideContext, hasInjectedBtwBoundary, injectBtwSideContext } from "./side-parent-context-btw"
import {
  buildBoundedSideParentContext,
  createInjectedSideParentContextMessage,
  hasInjectedParentContext,
  type StoredContextMessage,
} from "./side-parent-context-render"
import { resolveSideParentTarget } from "./side-parent-context-target"
import { isSessionID } from "./tui-side-session"

export {
  SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL,
  SIDE_PARENT_CONTEXT_MAX_BYTES,
  SIDE_PARENT_CONTEXT_MAX_MESSAGES,
  SIDE_PARENT_CONTEXT_OPEN_TAG,
} from "./side-parent-context-render"

const MAX_TRACKED_DELETED_SESSIONS = 256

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
    if (hasInjectedBtwBoundary(event.messages)) return

    try {
      const target = await resolveSideParentTarget(ctx, sessionID, isActive)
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
      if (target.kind === "v1") {
        const context = buildBtwSideContext(stored, target.boundaryMessageID)
        if (!context) return
        injectBtwSideContext(event.messages, context.messages)
        return
      }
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
