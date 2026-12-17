import type { Plugin } from "@opencode/plugin"
import type { TeamModeConfig } from "../config/schema/team-mode"
import { listUnreadMessages } from "../features/team-mode/team-mailbox/inbox"
import { transitionRuntimeState } from "../features/team-mode/team-state-store/store"
import type { RuntimeStateMember } from "../features/team-mode/types"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"
import { buildTeamIdleWakeHint } from "./team-idle-wake"
import { applyTeamMemberSelection } from "./team-member-routing"

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>

export type TeamLiveWakeContext = Pick<Plugin.Context, "session"> & Partial<Pick<Plugin.Context, "agent" | "model">>

export type TeamLiveWakeInput = {
  readonly teamRunId: string
  readonly deliveredTo: readonly string[]
  readonly callerSessionID?: string
}

type ClaimedRecipient = {
  readonly member: RuntimeStateMember
  readonly sessionID: string
}

async function claimIdleRecipient(
  teamRunId: string,
  recipientName: string,
  config: TeamModeConfig,
): Promise<ClaimedRecipient | null> {
  let claimed: ClaimedRecipient | null = null
  await transitionRuntimeState(
    teamRunId,
    (state) => {
      claimed = null
      if (state.status !== "active") return state
      const member = state.members.find((entry) => entry.name === recipientName)
      if (member === undefined || member.status !== "idle") return state
      if (member.sessionId === undefined || member.sessionId.length === 0) return state
      claimed = { member: { ...member, status: "running" }, sessionID: member.sessionId }
      return {
        ...state,
        members: state.members.map((entry) => (entry.name === recipientName ? { ...entry, status: "running" } : entry)),
      }
    },
    config,
  )
  return claimed
}

async function revertClaimedRecipient(
  teamRunId: string,
  recipientName: string,
  sessionID: string,
  config: TeamModeConfig,
): Promise<void> {
  try {
    await transitionRuntimeState(
      teamRunId,
      (state) => ({
        ...state,
        members: state.members.map((member) =>
          member.name === recipientName && member.sessionId === sessionID && member.status === "running"
            ? { ...member, status: "idle" }
            : member,
        ),
      }),
      config,
    )
  } catch (error) {
    log("[opencode-v2] team live wake could not restore member status", {
      event: "team-live-wake-revert-error",
      teamRunId,
      memberName: recipientName,
      sessionID,
      error: errorMessage(error),
    })
  }
}

// Stock 2.5.1 public SessionDomain: an idle session starts a new execution only with resume: true;
// the mailbox injector then turns the synthetic hint turn into one request carrying the peer envelope.
// shortcut: busy is inferred from millisecond time.busy > time.idle; upgrade if a public session status API lands.
function isSessionBusy(info: SessionInfo): boolean {
  const { busy, idle } = info.time
  return busy !== undefined && (idle === undefined || busy > idle)
}

function logSkipped(
  reason: string,
  input: { teamRunId: string; memberName?: string; sessionID?: string; error?: unknown },
): void {
  log("[opencode-v2] team live wake skipped", {
    event: "team-live-wake-skipped",
    reason,
    ...input,
    ...(input.error === undefined ? {} : { error: errorMessage(input.error) }),
  })
}

async function wakeRecipient(
  ctx: TeamLiveWakeContext,
  config: TeamModeConfig,
  teamRunId: string,
  recipientName: string,
  callerSessionID: string | undefined,
): Promise<void> {
  const claimed = await claimIdleRecipient(teamRunId, recipientName, config)
  if (claimed === null) return
  const { member, sessionID } = claimed
  let admitted = false
  try {
    if (sessionID === callerSessionID) {
      logSkipped("caller-session", { teamRunId, memberName: recipientName, sessionID })
      return
    }
    let info: SessionInfo
    try {
      info = await ctx.session.get({ sessionID })
    } catch (error) {
      logSkipped("session-unavailable", { teamRunId, memberName: recipientName, sessionID, error })
      return
    }
    if (isSessionBusy(info)) {
      logSkipped("session-busy", { teamRunId, memberName: recipientName, sessionID })
      return
    }
    if (info.outcome === "failed") {
      logSkipped("session-failed", { teamRunId, memberName: recipientName, sessionID })
      return
    }
    const unreadMessages = await listUnreadMessages(teamRunId, recipientName, config)
    if (unreadMessages.length === 0) {
      logSkipped("no-unread", { teamRunId, memberName: recipientName, sessionID })
      return
    }
    await applyTeamMemberSelection(ctx, sessionID, member)
    await ctx.session.synthetic({
      sessionID,
      text: buildTeamIdleWakeHint(unreadMessages.length),
      description: "Team idle wake hint",
      metadata: {
        source: "omo-team-live-wake",
        teamRunId,
        memberName: recipientName,
        unreadCount: unreadMessages.length,
      },
      delivery: "queue",
      resume: true,
    })
    admitted = true
    log("[opencode-v2] team live wake sent", {
      event: "team-mode-live-wake",
      teamRunId,
      memberName: recipientName,
      sessionID,
      unreadCount: unreadMessages.length,
    })
  } catch (error) {
    log("[opencode-v2] team live wake failed", {
      event: "team-live-wake-error",
      teamRunId,
      memberName: recipientName,
      sessionID,
      error: errorMessage(error),
    })
  } finally {
    if (!admitted) await revertClaimedRecipient(teamRunId, recipientName, sessionID, config)
  }
}

export async function wakeIdleTeamRecipients(
  ctx: TeamLiveWakeContext,
  config: TeamModeConfig,
  input: TeamLiveWakeInput,
): Promise<void> {
  if (input.deliveredTo.length === 0) return
  if (typeof ctx.session?.synthetic !== "function" || typeof ctx.session?.get !== "function") {
    logSkipped("session-api-unavailable", { teamRunId: input.teamRunId })
    return
  }
  for (const recipientName of input.deliveredTo) {
    try {
      await wakeRecipient(ctx, config, input.teamRunId, recipientName, input.callerSessionID)
    } catch (error) {
      log("[opencode-v2] team live wake failed", {
        event: "team-live-wake-error",
        teamRunId: input.teamRunId,
        memberName: recipientName,
        error: errorMessage(error),
      })
    }
  }
}
