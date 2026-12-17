import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { isTmuxIntegrationEnabled } from "../create-runtime-tmux-config"
import { buildSessionReminderMessage } from "../hooks/interactive-bash-session/constants"
import { parseTmuxCommand } from "../hooks/interactive-bash-session/tmux-command-parser"
import { log } from "../shared/logger"
import { rememberLatest } from "../shared/remember-latest"
import {
  appendReminder,
  applyTmuxCommandToState,
  createSessionQueue,
  createSessionState,
  deletedSessionID,
  INTERACTIVE_BASH_SESSION_HOOK,
  isOmoSession,
  type InteractiveBashSessionEvent,
  type InteractiveBashSessionState,
  killTrackedTmuxSession,
  MAX_TRACKED_SESSIONS,
  parseStoredSessionState,
  serializeSessionState,
  stateStorageKey,
} from "./interactive-bash-session-state"
import { toolResultText } from "./tool-result-text"

export interface InteractiveBashSessionDeps {
  killTmuxSession?: (sessionName: string) => Promise<void>
}

export async function registerInteractiveBashSession(
  ctx: Pick<Plugin.Context, "location" | "tool" | "event" | "storage">,
  config: OhMyOpenCodeConfig | undefined,
  deps: InteractiveBashSessionDeps = {},
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(INTERACTIVE_BASH_SESSION_HOOK)) return
  if (!isTmuxIntegrationEnabled(config) || ctx.location.workspaceID) return

  const killTmuxSession = deps.killTmuxSession ?? killTrackedTmuxSession
  const states = new Map<string, InteractiveBashSessionState>()
  const deletedSessions = new Map<string, true>()
  const queue = createSessionQueue()
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let watching: Promise<void> | undefined
  let active = true
  const logFailure = (message: string, extra: Record<string, unknown>) =>
    active ? log(`[opencode-v2] ${message}`, extra) : undefined
  async function getOrCreateState(sessionID: string): Promise<InteractiveBashSessionState> {
    const existing = states.get(sessionID)
    if (existing) {
      rememberLatest(states, sessionID, existing, MAX_TRACKED_SESSIONS)
      return existing
    }
    let persisted: unknown
    try {
      persisted = await ctx.storage.get(stateStorageKey(sessionID))
    } catch (error) {
      logFailure("interactive-bash-session state load failed", { sessionID, error: String(error) })
    }
    const state = parseStoredSessionState(persisted, sessionID) ?? createSessionState(sessionID)
    rememberLatest(states, sessionID, state, MAX_TRACKED_SESSIONS)
    return state
  }

  async function saveState(state: InteractiveBashSessionState): Promise<void> {
    try {
      await ctx.storage.set(stateStorageKey(state.sessionID), serializeSessionState(state))
    } catch (error) {
      logFailure("interactive-bash-session state save failed", { sessionID: state.sessionID, error: String(error) })
    }
  }

  async function clearState(sessionID: string): Promise<void> {
    states.delete(sessionID)
    try {
      await ctx.storage.remove(stateStorageKey(sessionID))
    } catch (error) {
      logFailure("interactive-bash-session state clear failed", { sessionID, error: String(error) })
    }
  }

  const toolExecuteAfter = async (event: ToolHooks["execute.after"]) => {
    if (!active || event.status !== "completed" || event.codemode) return
    if (event.tool.toLowerCase() !== "interactive_bash") return
    if (!isPlainRecord(event.input) || typeof event.input.tmux_command !== "string") return
    const toolOutput = toolResultText(event.result)
    if (toolOutput === undefined || toolOutput.startsWith("Error:")) return
    const { subCommand, sessionName } = parseTmuxCommand(event.input.tmux_command)
    await queue.run(event.sessionID, async () => {
      if (!active || deletedSessions.has(event.sessionID)) return
      const state = await getOrCreateState(event.sessionID)
      if (!active || deletedSessions.has(event.sessionID)) return
      const stateChanged = applyTmuxCommandToState(state, subCommand, sessionName)
      if (stateChanged) {
        state.updatedAt = Date.now()
        await saveState(state)
        if (!active) return
      }
      const isSessionOperation =
        subCommand === "new-session" || subCommand === "kill-session" || subCommand === "kill-server"
      if (isSessionOperation) {
        const reminder = buildSessionReminderMessage(Array.from(state.tmuxSessions))
        if (reminder) {
          const next = appendReminder(event.result, reminder)
          if (next) event.result = next
        }
      }
    })
  }

  async function handleDeleted(sessionID: string): Promise<void> {
    await queue.run(sessionID, async () => {
      if (!active) return
      rememberLatest(deletedSessions, sessionID, true, MAX_TRACKED_SESSIONS)
      // shortcut: V2 exposes no V1 subagent registry or client, so deletion cleanup only kills tracked omo-* tmux sessions; upgrade when a public V2 subagent cancellation API lands.
      const state = await getOrCreateState(sessionID)
      for (const sessionName of [...state.tmuxSessions]) {
        if (!isOmoSession(sessionName) || !active) continue
        try {
          await killTmuxSession(sessionName)
        } catch (error) {
          logFailure("interactive-bash-session kill failed", { sessionID, sessionName, error: String(error) })
        }
      }
      await clearState(sessionID)
    })
  }

  async function observe(events: AsyncIterable<InteractiveBashSessionEvent>): Promise<void> {
    try {
      for await (const event of events) {
        if (!active || stop.signal.aborted) return
        const location = event.location
        if (
          location &&
          (location.directory !== ctx.location.directory || location.workspaceID !== ctx.location.workspaceID)
        ) {
          continue
        }
        if (event.type !== "session.deleted") continue
        const sessionID = deletedSessionID(event.data)
        if (!sessionID) continue
        try {
          await handleDeleted(sessionID)
        } catch (error) {
          logFailure("interactive-bash-session deletion cleanup failed", { sessionID, error: String(error) })
        }
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        logFailure("interactive-bash-session event watcher stopped", { error: String(error) })
      }
    }
  }

  const cleanup = async () => {
    if (!active) return
    active = false
    stop.abort()
    states.clear()
    deletedSessions.clear()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
      ...queue.pending(),
    ])
    queue.clear()
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 interactive-bash-session cleanup failed")
  }

  try {
    registrations.push(await ctx.tool.hook("execute.after", toolExecuteAfter))
    const events = ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })
    watching = observe(events)
    return cleanup
  } catch (error) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 interactive-bash-session setup and cleanup failed")
    }
    throw error
  }
}
