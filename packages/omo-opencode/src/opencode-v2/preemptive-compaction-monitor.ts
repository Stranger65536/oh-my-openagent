import type { Plugin } from "@opencode/plugin"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import {
  beginRecoveryAttempt,
  clearMonitorState,
  completeRecoveryAttempt,
  failRecoveryAttempt,
  getOrCreateMonitorState,
  onCompactionEnded,
  onCompactionFailed,
  onCompactionStarted,
  onRecoveryInboxCancelled,
  POST_COMPACTION_NO_TEXT_THRESHOLD,
  recordAssistantTurn,
  rememberMonitorContent,
  type MonitorSessionState,
} from "./preemptive-compaction-monitor-policy"

const logTag = "[opencode-v2] preemptive compaction monitor"

type CompactSessionID = Parameters<Plugin.Context["session"]["compact"]>[0]["sessionID"]

const MONITOR_CONTENT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.text.started",
  "session.text.ended",
  "session.reasoning.started",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.called",
])

export type PreemptiveCompactionMonitorEvent = {
  readonly type: string
  readonly data: {
    readonly sessionID?: unknown
    readonly assistantMessageID?: unknown
    readonly inputID?: unknown
    readonly inboxID?: unknown
    readonly error?: { readonly type?: unknown }
  }
}

type MonitorDeps = {
  readonly ctx: Pick<Plugin.Context, "session">
  readonly isActive: () => boolean
  readonly isCompactionInFlight: (sessionID: string) => boolean
  readonly setCompactionInFlight: (sessionID: string, inboxID?: string) => void
  readonly clearCompactionInFlight: (sessionID: string) => void
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function createPreemptiveCompactionMonitor(deps: MonitorDeps) {
  const states = new Map<string, MonitorSessionState>()

  async function triggerRecovery(sessionID: string, state: MonitorSessionState): Promise<void> {
    if (!deps.isActive() || deps.isCompactionInFlight(sessionID)) return
    const decision = beginRecoveryAttempt(state, Date.now())
    if (!decision.allowed) {
      if (decision.reason === "exhausted") {
        log(`${logTag} max recovery attempts reached`, { sessionID, recoveryAttempts: state.recoveryAttempts })
      }
      return
    }
    deps.setCompactionInFlight(sessionID)
    try {
      // shortcut: public ctx.session.compact only enqueues a compaction and cannot emit a server-side TUI
      // toast; same-provider compaction model targeting via experimental.model.resolve is not ported, and
      // cross-provider targeting is host-limited, so host/default compaction model selection applies.
      const inbox = await deps.ctx.session.compact({ sessionID: sessionID as CompactSessionID })
      if (!deps.isActive() || states.get(sessionID) !== state) return
      const inboxID = readString(inbox?.id)
      completeRecoveryAttempt(state, inboxID)
      if (state.recoveryPending) deps.setCompactionInFlight(sessionID, inboxID)
      else deps.clearCompactionInFlight(sessionID)
      log(`${logTag} recovery triggered`, { sessionID, attempt: decision.attempt, inboxID })
    } catch (error) {
      failRecoveryAttempt(state)
      deps.clearCompactionInFlight(sessionID)
      if (deps.isActive() && states.get(sessionID) === state) {
        log(`${logTag} recovery failed`, { sessionID, attempt: decision.attempt, errorType: errorType(error) })
      }
    }
  }

  async function onEvent(event: PreemptiveCompactionMonitorEvent): Promise<void> {
    if (!deps.isActive()) return
    const sessionID = readString(event.data.sessionID)
    if (!sessionID) return

    if (event.type === "session.deleted") {
      clearMonitorState(states, sessionID)
      return
    }
    if (event.type === "session.compaction.started") {
      const state = states.get(sessionID)
      if (state) onCompactionStarted(state, readString(event.data.inputID))
      return
    }
    if (event.type === "session.compaction.ended") {
      const state = getOrCreateMonitorState(states, sessionID)
      onCompactionEnded(state, Date.now())
      return
    }
    if (event.type === "session.compaction.failed") {
      const state = states.get(sessionID)
      if (state && onCompactionFailed(state, Date.now())) {
        log(`${logTag} recovery compaction failed`, {
          sessionID,
          errorType: readString(event.data.error?.type),
        })
      }
      return
    }
    if (event.type === "session.inbox.cancelled") {
      const state = states.get(sessionID)
      const inboxID = readString(event.data.inboxID)
      if (state && inboxID && onRecoveryInboxCancelled(state, inboxID)) {
        log(`${logTag} recovery compaction cancelled`, { sessionID, inboxID })
      }
      return
    }
    if (MONITOR_CONTENT_EVENT_TYPES.has(event.type)) {
      const state = states.get(sessionID)
      const assistantMessageID = readString(event.data.assistantMessageID)
      if (state && assistantMessageID) rememberMonitorContent(state, assistantMessageID)
      return
    }
    if (event.type !== "session.step.ended") return
    const state = states.get(sessionID)
    if (!state) return
    const assistantMessageID = readString(event.data.assistantMessageID)
    if (!assistantMessageID) return
    if (recordAssistantTurn(state, assistantMessageID) !== "threshold") return
    log(`${logTag} detected post-compaction no-text tail`, {
      sessionID,
      streak: POST_COMPACTION_NO_TEXT_THRESHOLD,
    })
    await triggerRecovery(sessionID, state)
  }

  function clear(sessionID: string): void {
    clearMonitorState(states, sessionID)
  }

  function dispose(): void {
    states.clear()
  }

  return { onEvent, clear, dispose }
}
