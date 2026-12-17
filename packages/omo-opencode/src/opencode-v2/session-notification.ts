import type { Plugin } from "@opencode/plugin"
import { readContinuationMarker } from "../features/run-continuation-state"
import { getQuestionText } from "../hooks/session-notification-event-properties"
import type { Platform } from "../hooks/session-notification-platform"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { readNativeTodos } from "./native-todos"
import { buildSessionReadyNotificationContent } from "./session-notification-content"
import {
  SESSION_NOTIFICATION_DEFAULTS,
  type SessionNotificationConfig,
  type SessionNotificationOptions,
} from "./session-notification-config"
import { createIdleNotificationScheduler } from "./session-notification-scheduler"
import { createV2SessionNotificationSender } from "./session-notification-sender"

export {
  SESSION_NOTIFICATION_DEFAULTS,
  type SessionNotificationConfig,
  type SessionNotificationOptions,
} from "./session-notification-config"
const QUESTION_TOOLS = new Set(["question", "ask_user_question", "askuserquestion"])
const PERMISSION_HINT_PATTERN = /\b(permission|approve|approval|allow|deny|consent)\b/i
const HOOK_NAME = "session-notification"

export type SessionNotificationContext = Pick<Plugin.Context, "session" | "location">

export type SessionNotificationController = {
  readonly onIdle: (sessionID: string) => void
  readonly onActivity: (sessionID: string) => void
  readonly onSessionCreated: (sessionID: string, parentID?: string) => void
  readonly onDeleted: (sessionID: string) => void
  readonly onPermissionAsked: (sessionID: string) => Promise<void>
  readonly onToolBefore: (sessionID: string, toolName: string, input: unknown) => Promise<void>
  readonly onToolAfter: (sessionID: string) => void
  readonly dispose: () => void
}

async function hasPendingSessionWork(ctx: SessionNotificationContext, sessionID: string): Promise<boolean> {
  const marker = readContinuationMarker(ctx.location.directory, sessionID)
  if (marker?.sources["background-task"]?.state === "active") return true
  const todos = await readNativeTodos(ctx.session, sessionID, () => {})
  if (!todos) return false
  return todos.some((todo) => todo.status === "pending" || todo.status === "in_progress")
}

export function createSessionNotification(
  ctx: SessionNotificationContext,
  options: SessionNotificationOptions = {},
): SessionNotificationController {
  const config: SessionNotificationConfig = { ...SESSION_NOTIFICATION_DEFAULTS, ...options.config }
  const sender = options.sender ?? createV2SessionNotificationSender()
  const childSessions = new Set<string>()
  let active = true
  let platformInfo: { readonly platform: Platform; readonly defaultSoundPath: string } | undefined

  function logSkip(sessionID: string, reason: string, extra: Record<string, unknown> = {}): void {
    if (active) log(`[opencode-v2] ${HOOK_NAME} skipped`, { sessionID, reason, ...extra })
  }

  function rememberChild(sessionID: string): void {
    childSessions.delete(sessionID)
    childSessions.add(sessionID)
    if (childSessions.size <= config.maxTrackedSessions) return
    const oldest = childSessions.values().next().value
    if (oldest !== undefined) childSessions.delete(oldest)
  }

  function ensurePlatform(): Platform {
    if (!platformInfo) {
      const initialized = sender.initialize()
      platformInfo = {
        platform: initialized.platform,
        defaultSoundPath: initialized.defaultSoundPath || config.soundPath,
      }
    }
    return platformInfo.platform
  }

  async function readSessionInfo(sessionID: string) {
    let info: Awaited<ReturnType<SessionNotificationContext["session"]["get"]>>
    try {
      info = await ctx.session.get({ sessionID })
    } catch (error) {
      logSkip(sessionID, "session-fetch-failed", { errorType: errorType(error) })
      return undefined
    }
    if (!active) return undefined
    if (info.id !== sessionID) {
      logSkip(sessionID, "session-mismatch")
      return undefined
    }
    if (typeof info.parentID === "string" && info.parentID.length > 0) {
      logSkip(sessionID, "child-session")
      return undefined
    }
    return info
  }

  async function sendReadyNotification(sessionID: string): Promise<boolean> {
    if (!active) return false
    const platform = ensurePlatform()
    if (platform === "unsupported") return false
    const info = await readSessionInfo(sessionID)
    if (!info || !active) return false
    const content = await buildSessionReadyNotificationContent(
      ctx.session,
      ctx.location.directory,
      { sessionID, baseTitle: config.title, baseMessage: config.message },
      info,
    )
    if (!active) return false
    await sender.send(platform, content.title, content.message)
    return true
  }

  async function playIdleSound(soundPath: string): Promise<void> {
    if (!active) return
    const platform = ensurePlatform()
    if (platform === "unsupported") return
    await sender.playSound(platform, soundPath)
  }

  async function notifyImmediate(sessionID: string, message: string): Promise<void> {
    if (!active) return
    const platform = ensurePlatform()
    if (platform === "unsupported") return
    const info = await readSessionInfo(sessionID)
    if (!info || !active) return
    await sender.send(platform, config.title, message)
    const soundPath = platformInfo?.defaultSoundPath ?? ""
    if (config.playSound && soundPath) await sender.playSound(platform, soundPath)
  }

  const scheduler =
    options.scheduler ??
    createIdleNotificationScheduler(config, {
      hasIncompleteTodos: options.hasIncompleteTodos ?? ((sessionID) => hasPendingSessionWork(ctx, sessionID)),
      send: sendReadyNotification,
      playSound: playIdleSound,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.onError === undefined
        ? {
            onError: (error: unknown) => {
              log(`[opencode-v2] ${HOOK_NAME} failed`, { error: String(error) })
            },
          }
        : { onError: options.onError }),
    })

  return {
    onIdle(sessionID) {
      if (!active) return
      const platform = ensurePlatform()
      if (platform === "unsupported") return
      if (childSessions.has(sessionID)) {
        logSkip(sessionID, "child-session")
        return
      }
      scheduler.scheduleIdleNotification(sessionID)
    },
    onActivity(sessionID) {
      if (active) scheduler.markSessionActivity(sessionID)
    },
    onSessionCreated(sessionID, parentID) {
      if (!active) return
      if (typeof parentID === "string" && parentID.length > 0) rememberChild(sessionID)
      scheduler.markSessionActivity(sessionID)
    },
    onDeleted(sessionID) {
      if (!active) return
      childSessions.delete(sessionID)
      scheduler.deleteSession(sessionID)
    },
    async onPermissionAsked(sessionID) {
      if (!active) return
      const platform = ensurePlatform()
      if (platform === "unsupported") return
      scheduler.markSessionActivity(sessionID)
      await notifyImmediate(sessionID, config.permissionMessage)
    },
    async onToolBefore(sessionID, toolName, input) {
      if (!active) return
      scheduler.markSessionActivity(sessionID)
      if (!QUESTION_TOOLS.has(toolName.toLowerCase())) return
      const questionText = getQuestionText({ args: input })
      const message = PERMISSION_HINT_PATTERN.test(questionText) ? config.permissionMessage : config.questionMessage
      await notifyImmediate(sessionID, message)
    },
    onToolAfter(sessionID) {
      if (active) scheduler.markSessionActivity(sessionID)
    },
    dispose() {
      if (!active) return
      active = false
      childSessions.clear()
      scheduler.dispose()
    },
  }
}
