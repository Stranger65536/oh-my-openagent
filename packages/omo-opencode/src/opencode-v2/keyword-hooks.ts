import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext, SessionRequestMessage } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import {
  isNonOmoAgent,
  isPlannerAgent,
  STOP_CONTINUATION_PATTERN,
  ULTRAWORK_CONTINUATION_MARKER,
} from "../hooks/keyword-detector/constants"
import { detectKeywordsWithType, looksLikeSlashCommand, matchKeywordDetectors } from "../hooks/keyword-detector/detector"
import { getUltraworkMessage } from "../hooks/keyword-detector/ultrawork"
import { hasInternalInitiatorMarker } from "../shared/internal-initiator-marker"
import { log } from "../shared/logger"
import { isSystemDirective, removeSystemReminders } from "../shared/system-directive"

const ADMISSION_KEY = "oh-my-openagent.keyword-detector"
type StoredUser = Extract<Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number], { type: "user" }>
const fallbackGuidanceParts = new WeakSet<SessionRequestMessage["content"][number]>()

function readAdmission(
  metadata: Readonly<Record<string, unknown>> | undefined,
  sessionID: string,
  messageID: string,
): readonly unknown[] | undefined {
  const admission = metadata?.[ADMISSION_KEY]
  if (!isPlainRecord(admission) || admission.sessionID !== sessionID || admission.messageID !== messageID) return
  if (Array.isArray(admission.types) && admission.types.length > 0) return admission.types
}

function skipText(text: string): boolean {
  return hasInternalInitiatorMarker(text) || isSystemDirective(text)
}

function applyGuidance(
  message: Extract<SessionRequestMessage, { role: "user" }>,
  user: StoredUser,
  guidance: string[],
  continuation: boolean,
): SessionRequestMessage {
  if (guidance.length === 0 && !continuation) return message

  const content = [...message.content]
  // Stock lowers embedded skills before the authored text and files after it.
  const promptIndex = user.skills?.filter(({ text }) => text !== undefined).length ?? 0
  const promptPart = content[promptIndex]
  const appendix = guidance.join("\n\n")
  if (appendix) {
    const expandedText = `${user.text}\n\n---\n\n${appendix}`
    if (promptPart?.type === "text" && promptPart.text === user.text) {
      content[promptIndex] = { ...promptPart, text: expandedText }
    } else if (
      (promptPart?.type !== "text" || promptPart.text !== expandedText) &&
      !content.some((part) => fallbackGuidanceParts.has(part) && part.type === "text" && part.text === appendix)
    ) {
      const fallback = { type: "text" as const, text: appendix }
      fallbackGuidanceParts.add(fallback)
      content.push(fallback)
    }
  }
  const last = content.at(-1)
  const alreadyMarked = content.length > promptIndex && last?.type === "text" && last.text === ULTRAWORK_CONTINUATION_MARKER
  if (continuation && !alreadyMarked) {
    content.push({ type: "text", text: ULTRAWORK_CONTINUATION_MARKER })
  }
  return { ...message, content }
}

export async function registerKeywordHooks(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("keyword-detector")) return

  const disabled = config.keyword_detector?.disabled_keywords
  const enabled = config.keyword_detector?.enabled_expansions
  const defaultUltrawork = config.default_mode?.ultrawork
  let active = true
  const prompt = await ctx.session.hook("prompt", (event) => {
    const text = event.prompt.text
    if (!active || skipText(text) || looksLikeSlashCommand(text)) return
    const types = matchKeywordDetectors(removeSystemReminders(text), disabled, enabled).map(({ type }) => type)
    if (types.length === 0) return
    event.metadata = {
      ...event.metadata,
      [ADMISSION_KEY]: { sessionID: event.sessionID, messageID: event.messageID, types },
    }
  })

  async function shapeContext(event: SessionContext) {
    if (!active || isNonOmoAgent(event.agent)) return
    const { sessionID, messages, model, agent } = event
    if (defaultUltrawork && !event.system.some(({ text }) => text.includes("<ultrawork-mode>"))) {
      event.system.push({ type: "text", text: getUltraworkMessage("sisyphus", model.id) })
    }
    if (!messages.some(({ role, id, metadata }) => role === "user" && id && readAdmission(metadata, sessionID, id))) {
      return
    }

    // Synthetic messages can lower to user-role messages with caller-supplied metadata.
    const stored = await ctx.session.context({ sessionID }).catch((error: unknown) => {
      if (active) log("[opencode-v2] keyword hooks could not read session context", { sessionID, error: String(error) })
    })
    if (!active || !stored) return
    const users = new Map<string, { user: StoredUser; agent: string | undefined }>()
    // The first assistant after a user turn identifies the agent that handled it.
    // Agent switches bound unresolved turns so they cannot borrow the new agent.
    let turnAgent: string | undefined = agent
    for (let index = stored.length - 1; index >= 0; index--) {
      const message = stored[index]
      if (message.type === "assistant") turnAgent = message.agent
      if (message.type === "agent-switched") turnAgent = message.previous
      if (message.type === "user") users.set(message.id, { user: message, agent: turnAgent })
    }

    const currentPlanner = isPlannerAgent(agent)
    let ultrawork = false
    for (const [index, message] of messages.entries()) {
      if (message.role !== "user" || !message.id) continue
      const turn = users.get(message.id)
      if (!turn || skipText(turn.user.text)) continue
      const { user, agent: originAgent } = turn
      if (STOP_CONTINUATION_PATTERN.test(user.text)) ultrawork = false
      if (looksLikeSlashCommand(user.text) || !originAgent || isNonOmoAgent(originAgent)) continue

      const canUltrawork = !currentPlanner && !isPlannerAgent(originAgent)
      const admission = readAdmission(user.metadata, sessionID, message.id)
      const text = removeSystemReminders(user.text)
      const detected = admission
        ? detectKeywordsWithType(text, originAgent, model.id, disabled, enabled)
            .filter(({ type }) => admission.includes(type) && (canUltrawork || type === "team"))
        : []
      const combo = detected.some(({ type }) => type === "hyperplan-ultrawork")
      const keywords = detected.filter(({ type, message }) =>
        !(combo && (type === "ultrawork" || type === "hyperplan")) && !text.includes(message.trim()),
      )
      const hasComboGuidance = keywords.some(({ type }) => type === "hyperplan-ultrawork")
      const continuation = canUltrawork && ultrawork && !hasComboGuidance
      const guidance = keywords
        .filter(({ type }) => !(continuation && type === "ultrawork"))
        .map(({ message }) => message)
      messages[index] = applyGuidance(message, user, guidance, continuation)
      ultrawork ||= keywords.some(({ type }) => type === "ultrawork" || type === "hyperplan-ultrawork")
    }
  }

  try {
    const context = await ctx.session.hook("context", shapeContext)
    return async () => {
      active = false
      try {
        await context.dispose()
      } finally {
        await prompt.dispose()
      }
    }
  } catch (error) {
    active = false
    try {
      await prompt.dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 keyword hook setup and cleanup failed")
    }
    throw error
  }
}
