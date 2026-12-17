import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import {
  detectExternalNotificationPlugin,
  getNotificationConflictWarning,
  type ExternalNotifierResult,
} from "../shared/external-plugin-detector"
import { log } from "../shared/logger"
import {
  createSessionNotification,
  type SessionNotificationController,
  type SessionNotificationOptions,
} from "./session-notification"

const NOTIFICATION_EVENT_TYPES = [
  "session.created",
  "session.deleted",
  "session.idle",
  "session.status",
  "permission.asked",
  "permission.replied",
  "session.text.started",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.started",
  "session.reasoning.delta",
  "session.reasoning.ended",
  "session.tool.called",
  "session.tool.progress",
  "session.tool.success",
  "session.tool.failed",
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.execution.started",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.synthetic",
  "session.shell.started",
  "session.shell.ended",
] as const

export type SessionNotificationRegistrationDeps = {
  readonly notification?: SessionNotificationOptions
  readonly detectExternalNotifier?: (directory: string) => ExternalNotifierResult
}

export async function registerSessionNotification(
  ctx: Pick<Plugin.Context, "event" | "tool" | "session" | "location">,
  config: OhMyOpenCodeConfig | undefined,
  deps: SessionNotificationRegistrationDeps = {},
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("session-notification") || ctx.location.workspaceID) return

  const forceEnable = config.notification?.force_enable ?? false
  const detectExternalNotifier = deps.detectExternalNotifier ?? detectExternalNotificationPlugin
  const externalNotifier = detectExternalNotifier(ctx.location.directory)
  if (externalNotifier.detected && externalNotifier.pluginName && !forceEnable) {
    log(getNotificationConflictWarning(externalNotifier.pluginName))
    return
  }

  const { directory, workspaceID } = ctx.location
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> | void }> = []
  let controller: SessionNotificationController | undefined
  let watching: Promise<void> | undefined
  let active = true
  let disposed = false

  async function observe(activeController: SessionNotificationController): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({ types: NOTIFICATION_EVENT_TYPES, signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (event.location && (event.location.directory !== directory || event.location.workspaceID !== workspaceID)) {
          continue
        }
        if (event.type === "session.created") {
          activeController.onSessionCreated(event.data.sessionID, event.data.parentID)
          continue
        }
        if (event.type === "session.deleted") {
          activeController.onDeleted(event.data.sessionID)
          continue
        }
        if (event.type === "session.idle") {
          activeController.onIdle(event.data.sessionID)
          continue
        }
        if (event.type === "session.status") {
          if (event.data.status.type === "idle") activeController.onIdle(event.data.sessionID)
          else activeController.onActivity(event.data.sessionID)
          continue
        }
        if (event.type === "permission.asked") {
          await activeController.onPermissionAsked(event.data.sessionID)
          continue
        }
        if (event.type === "permission.replied") {
          activeController.onActivity(event.data.sessionID)
          continue
        }
        activeController.onActivity(event.data.sessionID)
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log("[opencode-v2] session-notification could not observe events", { error: String(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    stop.abort()
    controller?.dispose()
    const pending = registrations.splice(0)
    const results = await Promise.allSettled([
      ...pending.map(async (registration) => registration.dispose()),
      ...(watching ? [watching] : []),
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 session notification cleanup failed")
  }

  try {
    const activeController = createSessionNotification(ctx, deps.notification)
    controller = activeController
    registrations.push(
      await ctx.tool.hook("execute.before", async (event) => {
        if (!active) return
        await activeController.onToolBefore(String(event.sessionID), event.tool, event.input)
      }),
    )
    registrations.push(
      await ctx.tool.hook("execute.after", (event) => {
        if (!active) return
        activeController.onToolAfter(String(event.sessionID))
      }),
    )
    registrations.push(
      await ctx.session.hook("experimental.idle", (event) => {
        if (!active) return
        const sessionID = String(event.sessionID)
        if (event.background.some((work) => String(work.sessionID) === sessionID)) return
        activeController.onIdle(sessionID)
      }),
    )
    watching = observe(activeController)
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 session notification setup and cleanup failed")
    }
    throw error
  }
}
