import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { buildReminderMessage } from "../hooks/category-skill-reminder/formatter"
import { getAgentConfigKey } from "../shared/agent-display-names"
import { hasInternalInitiatorMarker } from "../shared/internal-initiator-marker"
import { log } from "../shared/logger"
import { rememberLatest } from "../shared/remember-latest"
import { loadAvailableSkills } from "./category-skill-reminder-skills"

const HOOK_NAME = "category-skill-reminder"
const MAX_TRACKED_SESSIONS = 256
const TARGET_AGENTS = new Set(["sisyphus", "sisyphus-junior", "atlas"])
const DELEGATABLE_WORK_TOOLS = new Set(["edit", "write", "bash", "read", "grep", "glob"])
const DELEGATION_TOOLS = new Set(["task", "call_omo_agent"])

type ContextMessage = SessionContext["messages"][number]
type SessionState = {
  delegationUsed: boolean
  reminderPending: boolean
  reminderShown: boolean
  toolCallCount: number
}

function isTargetAgent(agentName: string): boolean {
  if (agentName.trim().length === 0) return false
  const agentKey = getAgentConfigKey(agentName)
  return TARGET_AGENTS.has(agentKey) || agentKey.includes("sisyphus") || agentKey.includes("atlas")
}

function isRealUserTextPart(part: ContextMessage["content"][number]): boolean {
  return part.type === "text" && typeof part.text === "string" && !hasInternalInitiatorMarker(part.text)
}

function findLatestRealUserMessageIndex(messages: readonly ContextMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== "user") continue
    if (message.content.some(isRealUserTextPart)) return index
  }
  return -1
}

// shortcut: V2 request messages have no synthetic flag or sessionID, so injected guidance is a request-only
// user message without an id/metadata; upgrade if the host exposes a synthetic request-message marker.
function createInjectedMessage(text: string): ContextMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

export async function registerCategorySkillReminder(
  ctx: Pick<Plugin.Context, "tool" | "session" | "event" | "location" | "skill">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME) || ctx.location.workspaceID) return

  const directory = ctx.location.directory
  const workspaceID = ctx.location.workspaceID
  // shortcut: state is a bounded 256-session in-process LRU and does not survive host restart; upgrade to ctx.storage if restart persistence is required.
  const sessionStates = new Map<string, SessionState>()
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> | void }> = []
  let active = true
  let disposed = false
  let watching: Promise<void> | undefined

  function getOrCreateState(sessionID: string): SessionState {
    const existing = sessionStates.get(sessionID)
    if (existing) return existing
    const state: SessionState = {
      delegationUsed: false,
      reminderPending: false,
      reminderShown: false,
      toolCallCount: 0,
    }
    rememberLatest(sessionStates, sessionID, state, MAX_TRACKED_SESSIONS)
    return state
  }

  function handleAfter(event: ToolHooks["execute.after"]): void {
    if (!active || event.status !== "completed" || event.codemode) return
    const sessionID = typeof event.sessionID === "string" ? event.sessionID : ""
    if (sessionID.length === 0) return
    const agent = typeof event.agent === "string" ? event.agent : ""
    if (!isTargetAgent(agent)) return

    const state = getOrCreateState(sessionID)
    const tool = event.tool.toLowerCase()
    if (DELEGATION_TOOLS.has(tool)) {
      state.delegationUsed = true
      state.reminderPending = false
      rememberLatest(sessionStates, sessionID, state, MAX_TRACKED_SESSIONS)
      log(`[opencode-v2] ${HOOK_NAME} delegation tool used`, { sessionID, tool })
      return
    }
    if (!DELEGATABLE_WORK_TOOLS.has(tool)) return

    state.toolCallCount += 1
    if (state.toolCallCount >= 3 && !state.delegationUsed && !state.reminderPending && !state.reminderShown) {
      state.reminderPending = true
      log(`[opencode-v2] ${HOOK_NAME} reminder queued`, { sessionID, toolCallCount: state.toolCallCount })
    }
    rememberLatest(sessionStates, sessionID, state, MAX_TRACKED_SESSIONS)
  }

  async function handleContext(event: SessionContext): Promise<void> {
    if (!active) return
    const sessionID = typeof event.sessionID === "string" ? event.sessionID : ""
    if (sessionID.length === 0) return
    const state = sessionStates.get(sessionID)
    if (!state?.reminderPending || state.reminderShown || state.delegationUsed) return
    const targetIndex = findLatestRealUserMessageIndex(event.messages)
    if (targetIndex === -1) return
    const availableSkills = await loadAvailableSkills(ctx, directory)
    if (!active) return
    if (
      sessionStates.get(sessionID) !== state ||
      !state.reminderPending ||
      state.reminderShown ||
      state.delegationUsed
    ) {
      return
    }
    event.messages.splice(targetIndex, 0, createInjectedMessage(buildReminderMessage(availableSkills)))
    state.reminderPending = false
    state.reminderShown = true
    rememberLatest(sessionStates, sessionID, state, MAX_TRACKED_SESSIONS)
    log(`[opencode-v2] ${HOOK_NAME} reminder injected`, { sessionID })
  }

  async function observe(): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (event.location && (event.location.directory !== directory || event.location.workspaceID !== workspaceID)) {
          continue
        }
        const sessionID = event.data?.sessionID
        if (typeof sessionID !== "string" || sessionID.length === 0) continue
        sessionStates.delete(sessionID)
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log(`[opencode-v2] ${HOOK_NAME} could not observe session deletion`, { error: String(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    sessionStates.clear()
    stop.abort()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 category skill reminder cleanup failed")
  }

  try {
    registrations.push(await ctx.tool.hook("execute.after", handleAfter))
    registrations.push(
      await ctx.session.hook("context", async (event) => {
        if (!active) return
        try {
          await handleContext(event)
        } catch (error) {
          if (active) {
            log(`[opencode-v2] ${HOOK_NAME} context injection failed; leaving the request unchanged`, {
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }),
    )
    watching = observe()
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 category skill reminder setup and cleanup failed")
    }
    throw error
  }
}
