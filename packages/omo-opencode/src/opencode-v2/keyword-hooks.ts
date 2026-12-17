import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionContext, SessionRequestMessage } from "@opencode/plugin/promise/session"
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
import { createKeywordSessionPolicy, type KeywordSessionKind } from "./keyword-session-policy"

const ADMISSION_KEY = "oh-my-openagent.keyword-detector"
const MAX_COMPACTION_SESSIONS = 256
type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type StoredUser = Extract<Stored, { type: "user" }>
type Checkpoint = Extract<Stored, { type: "compaction"; status: "completed" }>
type Capture = { id: Stored["id"]; originAgent: string }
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

function isLiteralStop(message: Stored): boolean {
  return message.type === "user" && !skipText(message.text) && STOP_CONTINUATION_PATTERN.test(message.text)
}

function lastProviderCheckpoint(messages: unknown) {
  if (!Array.isArray(messages)) return
  for (let index = messages.length - 1; index >= 0; index--) {
    const message: unknown = messages[index]
    if (!isPlainRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) continue
    const part = message.content.findLast((part: unknown): part is Record<string, unknown> =>
      isPlainRecord(part) && part.type === "compaction",
    )
    if (part) return part
  }
}

function checkpointIsVisible(event: SessionContext, checkpoint: Checkpoint): boolean {
  const window = checkpoint.native?.messages
  if (window === undefined) return event.messages.some(({ id }) => id === checkpoint.id)
  if (checkpoint.model?.id !== event.model.id || checkpoint.model?.providerID !== event.model.providerID) return false

  // A provider-native replay has no stored message ID on the draft; match the last provider checkpoint itself.
  const stored = lastProviderCheckpoint(window)
  const request = lastProviderCheckpoint(event.messages)
  if (!stored || !request || typeof stored.provider !== "string") return false
  if (stored.id !== undefined && typeof stored.id !== "string") return false
  const hasPayload = typeof stored.encrypted === "string"
    ? stored.encrypted.length > 0 && stored.text === undefined
    : typeof stored.text === "string" && stored.text.length > 0 && stored.encrypted === undefined
  return hasPayload && stored.provider === request.provider && stored.id === request.id &&
    stored.encrypted === request.encrypted && stored.text === request.text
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
  const captures = new Map<string, Capture[]>()
  let active = true
  const sessionPolicy = createKeywordSessionPolicy(ctx.session, () => active)

  function readContext(sessionID: SessionContext["sessionID"]) {
    return ctx.session.context({ sessionID }).catch((error: unknown) => {
      if (active) log("[opencode-v2] keyword hooks could not read session context", { sessionID, error: String(error) })
    })
  }

  function completedCapture(sessionID: string, stored: Stored[]) {
    const checkpoint = stored.findLast((message): message is Checkpoint =>
      message.type === "compaction" && message.status === "completed",
    )
    const capture = checkpoint && captures.get(sessionID)?.find(({ id }) => id === checkpoint.id)
    if (checkpoint && capture) return { checkpoint, capture }
  }

  function replay(
    event: SessionContext,
    stored: Stored[],
    committed: ReturnType<typeof completedCapture>,
    render: boolean,
    sessionKind: KeywordSessionKind,
  ) {
    const { sessionID, messages, model, agent } = event
    const origins = new Map<string, string | undefined>()
    // The first assistant after a user turn identifies the agent that handled it.
    // Agent switches bound unresolved turns so they cannot borrow the new agent.
    let turnAgent: string | undefined = agent
    for (let index = stored.length - 1; index >= 0; index--) {
      const message = stored[index]
      if (message.type === "assistant") turnAgent = message.agent
      if (message.type === "agent-switched") turnAgent = message.previous
      if (message.type === "user") origins.set(message.id, turnAgent)
    }

    const visibleUsers = new Map(messages.flatMap((message, index) =>
      message.role === "user" && message.id ? [[message.id, { message, index }] as const] : [],
    ))
    // Once stopped, the checkpoint's guidance and its request-only markers both stay out of replay.
    let ultrawork = committed && checkpointIsVisible(event, committed.checkpoint) && !stored.some(isLiteralStop)
      ? committed.capture.originAgent
      : undefined
    let restore = ultrawork
    for (const user of stored) {
      if (user.type !== "user" || skipText(user.text)) continue
      if (STOP_CONTINUATION_PATTERN.test(user.text)) {
        ultrawork = undefined
        continue
      }
      const visible = visibleUsers.get(user.id)
      const originAgent = origins.get(user.id)
      if (looksLikeSlashCommand(user.text) || !originAgent || isNonOmoAgent(originAgent)) continue
      if (!visible) continue
      const canUltrawork = !isPlannerAgent(originAgent) && (!render || !isPlannerAgent(agent))
      const admission = readAdmission(user.metadata, sessionID, user.id)
      const admittedTypes =
        admission === undefined
          ? undefined
          : sessionKind === "side"
            ? admission.filter((type) => type === "ultrawork" || type === "hyperplan-ultrawork")
            : admission
      const text = removeSystemReminders(user.text)
      const detected = admittedTypes
        ? detectKeywordsWithType(text, originAgent, model.id, disabled, enabled)
            .filter(({ type }) => admittedTypes.includes(type) && (canUltrawork || type === "team"))
        : []
      const combo = detected.some(({ type }) => type === "hyperplan-ultrawork")
      const keywords = detected.filter(({ type, message }) =>
        !(combo && (type === "ultrawork" || type === "hyperplan")) && !text.includes(message.trim()),
      )
      const hasComboGuidance = keywords.some(({ type }) => type === "hyperplan-ultrawork")
      const continuation = canUltrawork && ultrawork !== undefined && !hasComboGuidance
      if (render) {
        if (hasComboGuidance) restore = undefined
        const guidance = keywords
          .filter(({ type }) => !(continuation && type === "ultrawork"))
          .map(({ message }) => message)
        messages[visible.index] = applyGuidance(visible.message, user, guidance, continuation)
      }
      if (keywords.some(({ type }) => type === "ultrawork" || type === "hyperplan-ultrawork")) ultrawork = originAgent
    }
    return { ultrawork, restore }
  }

  async function shapeContext(event: SessionContext) {
    if (!active || isNonOmoAgent(event.agent)) return
    const { sessionID, messages, model, agent } = event
    const sessionKind = await sessionPolicy.kind(String(sessionID))
    if (!active || sessionKind === "child") return
    const shouldRead = captures.has(sessionID) || messages.some(({ role, id, metadata }) =>
      role === "user" && id && readAdmission(metadata, sessionID, id),
    )
    const stored = shouldRead ? await readContext(sessionID) : undefined
    if (!active) return
    const restore = stored && replay(event, stored, completedCapture(sessionID, stored), true, sessionKind).restore
    const defaultSystemAgent = defaultUltrawork && sessionKind === "main" ? "sisyphus" : undefined
    const systemAgent = (restore && !isPlannerAgent(agent) ? restore : undefined) ?? defaultSystemAgent
    if (systemAgent && !event.system.some(({ text }) => text.includes("<ultrawork-mode>"))) {
      event.system.push({ type: "text", text: getUltraworkMessage(systemAgent, model.id) })
    }
  }

  async function captureCompaction(event: SessionCompaction) {
    if (!active) return
    const { sessionID } = event
    const stored = await readContext(sessionID)
    if (!active || !stored) return
    // A background precompute has no running checkpoint to bind to.
    const running = stored.findLastIndex((message) => message.type === "compaction" && message.status === "running")
    if (running === -1) return
    const committed = completedCapture(sessionID, stored)
    const sessionKind = await sessionPolicy.kind(String(sessionID))
    if (!active) return
    const { ultrawork } = replay(event, stored.slice(0, running), committed, false, sessionKind)
    const next = committed ? [committed.capture] : []
    if (ultrawork) next.push({ id: stored[running].id, originAgent: ultrawork })
    captures.delete(sessionID)
    if (next.length === 0) return
    if (captures.size >= MAX_COMPACTION_SESSIONS) {
      const oldest = captures.keys().next().value
      if (oldest !== undefined) captures.delete(oldest)
    }
    captures.set(sessionID, next)
  }

  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let deletions: Promise<void> | undefined
  async function dispose() {
    active = false
    captures.clear()
    sessionPolicy.clear()
    stop.abort()
    const results = await Promise.allSettled([...registrations.map(async (registration) => registration.dispose()), deletions])
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : [])
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 keyword hook cleanup failed")
  }

  try {
    registrations.push(await ctx.session.hook("prompt", async (event) => {
      const text = event.prompt.text
      if (!active || skipText(text)) return
      if (STOP_CONTINUATION_PATTERN.test(text)) {
        captures.delete(String(event.sessionID))
        return
      }
      if (looksLikeSlashCommand(text)) return
      const detectedTypes = matchKeywordDetectors(removeSystemReminders(text), disabled, enabled).map(
        ({ type }) => type,
      )
      if (detectedTypes.length === 0) return
      const sessionKind = await sessionPolicy.kind(String(event.sessionID))
      if (sessionKind === "child") {
        if (active) log("[opencode-v2] keyword hooks skipped child session guidance", { sessionID: event.sessionID })
        return
      }
      const types =
        sessionKind === "side"
          ? detectedTypes.filter((type) => type === "ultrawork" || type === "hyperplan-ultrawork")
          : detectedTypes
      if (types.length === 0) return
      if (!active) return
      event.metadata = {
        ...event.metadata,
        [ADMISSION_KEY]: { sessionID: event.sessionID, messageID: event.messageID, types },
      }
    }))
    registrations.push(await ctx.session.hook("context", shapeContext))
    registrations.push(await ctx.session.hook("compaction", captureCompaction))
    deletions = (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        const sessionID = String(event.data.sessionID)
        captures.delete(sessionID)
        sessionPolicy.forget(sessionID)
      }
    })().catch((error: unknown) => {
      if (active) log("[opencode-v2] keyword hooks could not observe session deletion", { error: String(error) })
    })
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 keyword hook setup and cleanup failed")
    }
    throw error
  }
}
