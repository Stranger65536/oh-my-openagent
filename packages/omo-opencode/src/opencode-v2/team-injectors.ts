import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import type { KeywordDetectorConfig } from "../config/schema/keyword-detector"
import type { TeamModeConfig } from "../config/schema/team-mode"
import { findResolvedMemberSession } from "../features/team-mode/member-session-resolution"
import { pollAndBuildInjection } from "../features/team-mode/team-mailbox/poll"
import { transitionRuntimeState } from "../features/team-mode/team-state-store/store"
import { unregisterTeamSession } from "../features/team-mode/team-session-registry"
import { detectKeywordsWithType } from "../hooks/keyword-detector/detector"
import { buildTeamModeStatusContent, TEAM_MODE_STATUS_MARKER } from "../hooks/team-mode-status-injector/hook"
import { hasInternalInitiatorMarker } from "../shared/internal-initiator-marker"
import { log } from "../shared/logger"
import { rememberBounded } from "./continuation-guards"

type ContextMessage = SessionContext["messages"][number]
type UserMessage = Extract<ContextMessage, { role: "user" }>
type StoredContext = Awaited<ReturnType<Plugin.Context["session"]["context"]>>

const MAX_TRACKED_SESSIONS = 256

export type TeamInjectorDeps = {
  readonly pollAndBuildInjection?: typeof pollAndBuildInjection
}

function textParts(message: ContextMessage): Array<{ type: "text"; text: string }> {
  return message.content.filter((part): part is { type: "text"; text: string } =>
    part.type === "text" && typeof part.text === "string",
  )
}

function realUserPromptText(message: UserMessage): string {
  return textParts(message).filter((part) => !hasInternalInitiatorMarker(part.text)).map((part) => part.text).join(" ")
}

function hasTeamModeStatus(messages: readonly ContextMessage[]): boolean {
  return messages.some((message) =>
    message.role === "user" && message.id === undefined &&
    textParts(message).some((part) => part.text.includes(TEAM_MODE_STATUS_MARKER)),
  )
}

function findLastUserMessageIndex(messages: readonly ContextMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") return index
  }
  return -1
}

// shortcut: V2 request messages have no synthetic flag or sessionID, so injected guidance is a request-only
// user message without an id/metadata; upgrade if the host exposes a synthetic request-message marker.
function createInjectedMessage(text: string): ContextMessage {
  return { role: "user", content: [{ type: "text", text }] }
}

async function verifyStoredUserPrompt(
  ctx: Pick<Plugin.Context, "session">,
  sessionID: SessionContext["sessionID"],
  message: UserMessage,
): Promise<boolean> {
  if (typeof message.id !== "string" || message.id.length === 0) return false
  let stored: StoredContext
  try {
    stored = await ctx.session.context({ sessionID })
  } catch (error) {
    log("[opencode-v2] team status injector could not verify the user prompt", {
      sessionID,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
  return stored.find((entry) => entry.id === message.id)?.type === "user"
}

async function handleStatus(
  ctx: Pick<Plugin.Context, "session">,
  event: SessionContext,
  keywordDetectorConfig: KeywordDetectorConfig | undefined,
  isActive: (sessionID: string) => boolean,
): Promise<void> {
  if (event.messages.length === 0 || hasTeamModeStatus(event.messages)) return
  const lastUserMessageIndex = findLastUserMessageIndex(event.messages)
  if (lastUserMessageIndex === -1) return
  const lastUserMessage = event.messages[lastUserMessageIndex]
  if (lastUserMessage?.role !== "user") return
  const promptText = realUserPromptText(lastUserMessage)
  if (promptText.length === 0) return
  const requestsTeamMode = detectKeywordsWithType(promptText, undefined, undefined, keywordDetectorConfig?.disabled_keywords)
    .some(({ type }) => type === "team")
  if (!requestsTeamMode) return
  if (!(await verifyStoredUserPrompt(ctx, event.sessionID, lastUserMessage))) return
  if (!isActive(String(event.sessionID))) return
  event.messages.splice(lastUserMessageIndex, 0, createInjectedMessage(buildTeamModeStatusContent()))
}

async function releaseMailboxReservation(
  teamRunId: string,
  memberName: string,
  messageIds: readonly string[],
  turnMarker: string,
  config: TeamModeConfig,
): Promise<void> {
  if (messageIds.length === 0) return
  try {
    await transitionRuntimeState(
      teamRunId,
      (state) => ({
        ...state,
        members: state.members.map((member) =>
          member.name !== memberName
            ? member
            : {
                ...member,
                pendingInjectedMessageIds: member.pendingInjectedMessageIds.filter((id) => !messageIds.includes(id)),
                ...(member.lastInjectedTurnMarker === turnMarker ? { lastInjectedTurnMarker: undefined } : {}),
              },
        ),
      }),
      config,
    )
  } catch (error) {
    log("[team-mailbox-injector] Failed to release reserved mailbox messages after cancellation", {
      teamRunId,
      memberName,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function handleMailbox(
  event: SessionContext,
  config: TeamModeConfig,
  isActive: (sessionID: string) => boolean,
  deps: TeamInjectorDeps,
): Promise<void> {
  const sessionID = String(event.sessionID)
  if (event.messages.length === 0) return
  try {
    const runtimeMember = await findResolvedMemberSession(sessionID, config, "team mailbox injector")
    if (runtimeMember === null || !isActive(sessionID)) return
    const turnMarker = `${sessionID}#${event.messages.length}`
    const poll = deps.pollAndBuildInjection ?? pollAndBuildInjection
    const result = await poll(sessionID, runtimeMember.memberName, runtimeMember.teamRunId, config, turnMarker)
    if (!result.injected) return
    if (!isActive(sessionID)) {
      await releaseMailboxReservation(
        runtimeMember.teamRunId,
        runtimeMember.memberName,
        result.messageIds,
        turnMarker,
        config,
      )
      return
    }
    if (result.content === undefined) {
      await releaseMailboxReservation(
        runtimeMember.teamRunId,
        runtimeMember.memberName,
        result.messageIds,
        turnMarker,
        config,
      )
      return
    }
    const injectedMessage = createInjectedMessage(result.content)
    const lastUserMessageIndex = findLastUserMessageIndex(event.messages)
    if (lastUserMessageIndex === -1) event.messages.unshift(injectedMessage)
    else event.messages.splice(lastUserMessageIndex, 0, injectedMessage)
  } catch (error) {
    log("[team-mailbox-injector] Failed to inject team mailbox messages", {
      error: error instanceof Error ? error.message : String(error),
      sessionID,
    })
  }
}

export async function registerTeamInjectors(
  ctx: Pick<Plugin.Context, "location" | "session" | "event">,
  config: OhMyOpenCodeConfig | undefined,
  deps: TeamInjectorDeps = {},
): Promise<Plugin.Cleanup | undefined> {
  const teamConfig = config?.team_mode
  // V1 gates both transforms only on team_mode.enabled; disabled_hooks has no per-name entry for them.
  if (!teamConfig?.enabled || ctx.location.workspaceID) return undefined
  const keywordDetectorConfig = config?.keyword_detector
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  const deletedSessions = new Set<string>()
  let active = true
  let watching: Promise<void> | undefined

  const isActive = (sessionID: string) => active && !stop.signal.aborted && !deletedSessions.has(sessionID)

  async function observeSessionDeletion(): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (
          event.location &&
          (event.location.directory !== ctx.location.directory ||
            event.location.workspaceID !== ctx.location.workspaceID)
        )
          continue
        const sessionID = event.data.sessionID
        if (typeof sessionID !== "string" || sessionID.length === 0) continue
        rememberBounded(deletedSessions, sessionID, MAX_TRACKED_SESSIONS)
        unregisterTeamSession(sessionID)
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log("[opencode-v2] team injectors could not observe session deletion", { error: String(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    active = false
    stop.abort()
    deletedSessions.clear()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 team injectors cleanup failed")
  }

  try {
    registrations.push(
      await ctx.session.hook("context", async (event) => {
        const sessionID = String(event.sessionID)
        if (!isActive(sessionID)) return
        try {
          await handleStatus(ctx, event, keywordDetectorConfig, isActive)
        } catch (error) {
          if (active) {
            log("[opencode-v2] team status injector failed; leaving the request unchanged", {
              sessionID,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
      }),
    )
    registrations.push(
      await ctx.session.hook("context", async (event) => {
        const sessionID = String(event.sessionID)
        if (!isActive(sessionID)) return
        await handleMailbox(event, teamConfig, isActive, deps)
      }),
    )
    watching = observeSessionDeletion()
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 team injectors setup and cleanup failed")
    }
    throw error
  }
}
