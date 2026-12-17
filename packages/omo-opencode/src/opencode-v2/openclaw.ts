import type { Plugin } from "@opencode/plugin"
import { initializeOpenClaw, type OpenClawConfig } from "@oh-my-opencode/openclaw-core"
import { dispatchOpenClawEvent } from "@oh-my-opencode/openclaw-core/runtime-dispatch"
import { getCurrentTmuxSession } from "@oh-my-opencode/openclaw-core/tmux"
import type { OhMyOpenCodeConfig } from "../config"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"
import { rememberBounded } from "./continuation-guards"
import {
  eventParentID,
  eventSessionID,
  OPENCLAW_EVENT_TYPES,
  rememberIdleSignal,
  type IdleSignal,
} from "./openclaw-events"
import { sideParentID } from "./tui-side-session"

const MAX_TRACKED_SESSIONS = 256
const activeEnabledRegistrations = new Set<symbol>()

export type OpenClawRegistrationDeps = {
  readonly initializeOpenClaw?: (config: OpenClawConfig) => Promise<void>
  readonly dispatchOpenClawEvent?: typeof dispatchOpenClawEvent
  readonly getTmuxPaneId?: () => string | undefined
  readonly getTmuxSession?: () => string | undefined
  readonly log?: (message: string, data?: Record<string, unknown>) => void
}
export async function registerOpenClaw(
  ctx: Pick<Plugin.Context, "location" | "event" | "session">,
  config: OhMyOpenCodeConfig | undefined,
  depsOverride: OpenClawRegistrationDeps = {},
): Promise<Plugin.Cleanup | undefined> {
  const openclawConfig = config?.openclaw
  if (!openclawConfig || ctx.location.workspaceID) return undefined

  const initialize = depsOverride.initializeOpenClaw ?? initializeOpenClaw
  const dispatchEvent = depsOverride.dispatchOpenClawEvent ?? dispatchOpenClawEvent
  // shortcut: V2 has no tmux pane tracking manager; only TMUX_PANE/TMUX env is available until a public pane API lands.
  const getTmuxPaneId = depsOverride.getTmuxPaneId ?? (() => process.env.TMUX_PANE)
  const getTmuxSession = depsOverride.getTmuxSession ?? (() => getCurrentTmuxSession() ?? undefined)
  const report = depsOverride.log ?? log
  const logFailure = (message: string, data?: Record<string, unknown>) =>
    report(`[opencode-v2] openclaw ${message}`, data)
  const initializeSafely = async (): Promise<void> => {
    try {
      await initialize(openclawConfig)
    } catch (error) {
      logFailure("reply listener initialization failed", { error: errorMessage(error) })
    }
  }
  if (!openclawConfig.enabled) {
    // Do not let a disabled location stop the shared listener owned by another active enabled location.
    if (activeEnabledRegistrations.size === 0) await initializeSafely()
    return undefined
  }
  const registrationToken = Symbol("openclaw-enabled")
  activeEnabledRegistrations.add(registrationToken)

  const stop = new AbortController()
  const deletedSessions = new Set<string>()
  const sideSessions = new Set<string>()
  const idleSignals = new Map<string, IdleSignal>()
  let active = true
  let disposed = false
  let watching: Promise<void> | undefined
  await initializeSafely()

  const isSideSession = async (sessionID: string): Promise<boolean> => {
    if (sideSessions.has(sessionID)) return true
    if (typeof ctx.session.get !== "function") return false
    try {
      const session = await ctx.session.get({ sessionID })
      if (!session || session.id !== sessionID || sideParentID(session) === undefined) return false
      rememberBounded(sideSessions, sessionID, MAX_TRACKED_SESSIONS)
      return true
    } catch {
      // V1 suppresses only positively tracked side sessions; an unreadable session stays dispatchable.
      return false
    }
  }

  const dispatch = async (sessionID: string, rawEvent: string): Promise<void> => {
    try {
      await dispatchEvent({
        config: openclawConfig,
        rawEvent,
        context: {
          sessionId: sessionID,
          projectPath: ctx.location.directory,
          tmuxPaneId: getTmuxPaneId(),
          tmuxSession: getTmuxSession(),
        },
      })
    } catch (error) {
      if (active) logFailure("dispatch failed", { rawEvent, sessionID, error: errorMessage(error) })
    }
  }

  const dispatchIdle = async (sessionID: string, signal: IdleSignal): Promise<void> => {
    if (deletedSessions.has(sessionID)) return
    const previous = idleSignals.get(sessionID)
    if (previous !== undefined && previous !== signal) return
    rememberIdleSignal(idleSignals, sessionID, signal)
    await dispatch(sessionID, "session.idle")
  }

  async function observe(): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({
        types: [...OPENCLAW_EVENT_TYPES],
        signal: stop.signal,
      })) {
        if (!active || stop.signal.aborted) return
        if (
          event.location &&
          (event.location.directory !== ctx.location.directory ||
            event.location.workspaceID !== ctx.location.workspaceID)
        ) {
          continue
        }
        const sessionID = eventSessionID(event)
        if (!sessionID) continue
        if (await isSideSession(sessionID)) {
          if (event.type === "session.deleted") sideSessions.delete(sessionID)
          continue
        }
        if (event.type === "session.created") {
          if (eventParentID(event)) continue
          await dispatch(sessionID, "session.created")
          continue
        }
        if (event.type === "session.deleted") {
          idleSignals.delete(sessionID)
          rememberBounded(deletedSessions, sessionID, MAX_TRACKED_SESSIONS)
          await dispatch(sessionID, "session.deleted")
          continue
        }
        if (event.type === "session.execution.started") {
          idleSignals.delete(sessionID)
          continue
        }
        if (event.type === "session.execution.succeeded") {
          await dispatchIdle(sessionID, "execution")
          continue
        }
        if (event.type === "session.idle") await dispatchIdle(sessionID, "event")
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        logFailure("could not observe events", { error: errorMessage(error) })
      }
    }
  }

  const cleanup = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    active = false
    activeEnabledRegistrations.delete(registrationToken)
    stop.abort()
    deletedSessions.clear()
    sideSessions.clear()
    idleSignals.clear()
    // V1 never stops the user-scoped reply-listener daemon on plugin dispose; another location may share it.
    const results = await Promise.allSettled([watching])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 OpenClaw cleanup failed")
  }

  try {
    watching = observe()
    return cleanup
  } catch (error) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 OpenClaw setup and cleanup failed")
    }
    throw error
  }
}
