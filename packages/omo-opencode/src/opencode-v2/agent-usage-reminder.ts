import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { Result, ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { AGENT_TOOLS, REMINDER_MESSAGE, TARGET_TOOLS } from "../hooks/agent-usage-reminder/constants"
import { getAgentConfigKey } from "../shared/agent-display-names"
import { log } from "../shared/logger"
import { rememberLatest } from "../shared/remember-latest"

const HOOK_NAME = "agent-usage-reminder"
const MAX_REMINDERS = 3
const MAX_TRACKED_SESSIONS = 256
const ORCHESTRATOR_AGENTS = new Set(["sisyphus", "sisyphus-junior", "atlas", "hephaestus", "prometheus"])

type SessionState = {
  agentUsed: boolean
  reminderCount: number
}

function isOrchestratorAgent(agentName: string): boolean {
  return ORCHESTRATOR_AGENTS.has(getAgentConfigKey(agentName))
}

function appendReminder(result: Result): Result | undefined {
  const { content } = result
  if (typeof content === "string") return { ...result, content: content + REMINDER_MESSAGE }
  if (Array.isArray(content)) {
    if (content.length === 0) return { ...result, content: [{ type: "text", text: REMINDER_MESSAGE }] }
    const last = content.at(-1)
    if (last?.type === "text" && typeof last.text === "string") {
      return { ...result, content: [...content.slice(0, -1), { ...last, text: last.text + REMINDER_MESSAGE }] }
    }
    return { ...result, content: [...content, { type: "text", text: REMINDER_MESSAGE }] }
  }
  if (typeof result.output === "string") return { ...result, output: result.output + REMINDER_MESSAGE }
  const output = result.output
  if (isPlainRecord(output) && typeof output.output === "string") {
    return { ...result, output: { ...output, output: output.output + REMINDER_MESSAGE } }
  }
  return undefined
}

export async function registerAgentUsageReminder(
  ctx: Pick<Plugin.Context, "tool" | "event" | "location">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME) || ctx.location.workspaceID) return

  const directory = ctx.location.directory
  const workspaceID = ctx.location.workspaceID
  // shortcut: state is a bounded 256-session in-process LRU and does not survive host restart, upgrade to ctx.storage if restart persistence is required.
  const sessions = new Map<string, SessionState>()
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> | void }> = []
  let active = true
  let disposed = false
  let watching: Promise<void> | undefined

  function getOrCreateState(sessionID: string): SessionState {
    const existing = sessions.get(sessionID)
    if (existing) return existing
    const state: SessionState = { agentUsed: false, reminderCount: 0 }
    rememberLatest(sessions, sessionID, state, MAX_TRACKED_SESSIONS)
    return state
  }

  function markAgentUsed(sessionID: string): void {
    const state = getOrCreateState(sessionID)
    state.agentUsed = true
    rememberLatest(sessions, sessionID, state, MAX_TRACKED_SESSIONS)
  }

  function handleAfter(event: ToolHooks["execute.after"]): void {
    if (!active || event.status !== "completed" || event.codemode) return
    const agent = typeof event.agent === "string" ? event.agent : ""
    if (agent && !isOrchestratorAgent(agent)) return
    const sessionID = event.sessionID
    if (typeof sessionID !== "string" || sessionID.length === 0) return
    const tool = event.tool.toLowerCase()
    if (AGENT_TOOLS.has(tool)) {
      markAgentUsed(sessionID)
      return
    }
    if (!TARGET_TOOLS.has(tool)) return
    const state = getOrCreateState(sessionID)
    if (state.agentUsed || state.reminderCount >= MAX_REMINDERS) return
    const next = appendReminder(event.result)
    if (!next) return
    event.result = next
    state.reminderCount += 1
    rememberLatest(sessions, sessionID, state, MAX_TRACKED_SESSIONS)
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
        sessions.delete(sessionID)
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
    sessions.clear()
    stop.abort()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 agent usage reminder cleanup failed")
  }

  try {
    registrations.push(await ctx.tool.hook("execute.after", handleAfter))
    watching = observe()
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 agent usage reminder setup and cleanup failed")
    }
    throw error
  }
}
