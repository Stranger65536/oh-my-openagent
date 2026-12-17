import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { Result } from "@opencode/plugin/promise/tool"
import { OMO_SESSION_PREFIX } from "../hooks/interactive-bash-session/constants"
import { spawnWithWindowsHide } from "../shared/spawn-with-windows-hide"
import { getCachedTmuxPath } from "../tools/interactive-bash/tmux-path-resolver"

export const INTERACTIVE_BASH_SESSION_HOOK = "interactive-bash-session"
export const INTERACTIVE_BASH_SESSION_STATE_PREFIX = "interactive-bash-session:"
// shortcut: the in-memory session cache is LRU-capped at 256 and each persisted state keeps at most 64 omo-* names; evicted sessions reload from ctx.storage and older names are dropped. Raise only if hosts need more simultaneous tracked sessions.
export const MAX_TRACKED_SESSIONS = 256
export const MAX_TMUX_SESSIONS_PER_SESSION = 64

export interface InteractiveBashSessionState {
  sessionID: string
  tmuxSessions: Set<string>
  updatedAt: number
}

export function createSessionQueue() {
  const tails = new Map<string, Promise<void>>()
  return {
    run<T>(sessionID: string, task: () => Promise<T>): Promise<T> {
      const previous = tails.get(sessionID) ?? Promise.resolve()
      const run = previous.then(task, task)
      const tail = run.then(
        () => undefined,
        () => undefined,
      )
      tails.set(sessionID, tail)
      void tail.then(() => {
        if (tails.get(sessionID) === tail) tails.delete(sessionID)
      })
      return run
    },
    pending(): Promise<void>[] {
      return [...tails.values()]
    },
    clear(): void {
      tails.clear()
    },
  }
}

export type InteractiveBashSessionEvent = {
  type: string
  data?: unknown
  location?: { directory?: string; workspaceID?: string }
}

export async function killTrackedTmuxSession(sessionName: string): Promise<void> {
  const proc = spawnWithWindowsHide([getCachedTmuxPath() ?? "tmux", "kill-session", "-t", sessionName], {
    stdout: "ignore",
    stderr: "ignore",
  })
  await proc.exited
}

export function isOmoSession(sessionName: string | null | undefined): sessionName is string {
  return typeof sessionName === "string" && sessionName.startsWith(OMO_SESSION_PREFIX)
}

export function stateStorageKey(sessionID: string): string {
  return `${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${sessionID}`
}

export function createSessionState(sessionID: string): InteractiveBashSessionState {
  return { sessionID, tmuxSessions: new Set(), updatedAt: Date.now() }
}

export function parseStoredSessionState(value: unknown, sessionID: string): InteractiveBashSessionState | undefined {
  if (!isPlainRecord(value) || value.sessionID !== sessionID || !Array.isArray(value.tmuxSessions)) return undefined
  const tmuxSessions = new Set<string>()
  for (const name of value.tmuxSessions) {
    if (!isOmoSession(name) || tmuxSessions.has(name)) continue
    tmuxSessions.add(name)
    if (tmuxSessions.size >= MAX_TMUX_SESSIONS_PER_SESSION) break
  }
  const updatedAt =
    typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : Date.now()
  return { sessionID, tmuxSessions, updatedAt }
}

export function serializeSessionState(
  state: InteractiveBashSessionState,
): Parameters<Plugin.Context["storage"]["set"]>[1] {
  return {
    sessionID: state.sessionID,
    tmuxSessions: Array.from(state.tmuxSessions),
    updatedAt: state.updatedAt,
  }
}

export function appendReminder(result: Result, reminder: string): Result | undefined {
  const { content } = result
  if (typeof content === "string") return { ...result, content: content ? content + reminder : reminder }
  if (Array.isArray(content)) {
    let index = content.length - 1
    while (index >= 0 && content[index]?.type !== "text") index -= 1
    if (index >= 0) {
      return {
        ...result,
        content: content.map((part, current) =>
          current === index && part.type === "text" ? { ...part, text: part.text + reminder } : part,
        ),
      }
    }
    return { ...result, content: [...content, { type: "text", text: reminder }] }
  }
  if (typeof result.output === "string") return { ...result, output: result.output + reminder }
  if (isPlainRecord(result.output) && typeof result.output.output === "string") {
    return { ...result, output: { ...result.output, output: result.output.output + reminder } }
  }
  return undefined
}

export function deletedSessionID(data: unknown): string | undefined {
  if (!isPlainRecord(data)) return undefined
  if (typeof data.sessionID === "string" && data.sessionID.length > 0) return data.sessionID
  if (typeof data.id === "string" && data.id.length > 0) return data.id
  return undefined
}

export function applyTmuxCommandToState(
  state: InteractiveBashSessionState,
  subCommand: string,
  sessionName: string | null,
): boolean {
  if (subCommand === "new-session" && isOmoSession(sessionName)) {
    if (!state.tmuxSessions.has(sessionName)) {
      if (state.tmuxSessions.size >= MAX_TMUX_SESSIONS_PER_SESSION) {
        const oldest = state.tmuxSessions.values().next().value
        if (oldest !== undefined) state.tmuxSessions.delete(oldest)
      }
      state.tmuxSessions.add(sessionName)
    }
    return true
  }
  if (subCommand === "kill-session" && isOmoSession(sessionName)) {
    state.tmuxSessions.delete(sessionName)
    return true
  }
  if (subCommand === "kill-server") {
    state.tmuxSessions.clear()
    return true
  }
  return false
}
