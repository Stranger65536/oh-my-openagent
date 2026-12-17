import type { Plugin } from "@opencode/plugin"
import type { TeamModeConfig } from "../config/schema/team-mode"
import { ackMessages } from "../features/team-mode/team-mailbox/ack"
import { findDeliveredMessageIds } from "../features/team-mode/team-mailbox/pending-delivery-recovery"
import { transitionRuntimeState } from "../features/team-mode/team-state-store/store"

type PendingAckContext = Pick<Plugin.Context, "session">

async function claimPendingMessageAcks(
  teamRunId: string,
  memberName: string,
  messageIds: readonly string[],
  config: TeamModeConfig,
): Promise<string[]> {
  if (messageIds.length === 0) return []

  let claimedMessageIds: string[] = []
  const candidateMessageIds = new Set(messageIds)
  await transitionRuntimeState(
    teamRunId,
    (currentRuntimeState) => {
      const currentMember = currentRuntimeState.members.find((member) => member.name === memberName)
      if (currentMember === undefined) {
        claimedMessageIds = []
        return currentRuntimeState
      }

      claimedMessageIds = currentMember.pendingInjectedMessageIds.filter((messageId) =>
        candidateMessageIds.has(messageId),
      )
      if (claimedMessageIds.length === 0) return currentRuntimeState

      const claimedMessageIdSet = new Set(claimedMessageIds)
      return {
        ...currentRuntimeState,
        members: currentRuntimeState.members.map((member) =>
          member.name === memberName
            ? {
                ...member,
                pendingInjectedMessageIds: member.pendingInjectedMessageIds.filter(
                  (messageId) => !claimedMessageIdSet.has(messageId),
                ),
              }
            : member,
        ),
      }
    },
    config,
  )

  return claimedMessageIds
}

async function findContextDeliveredMessageIds(
  ctx: PendingAckContext,
  sessionID: string,
  messageIds: readonly string[],
): Promise<Set<string>> {
  if (messageIds.length === 0) return new Set()
  return findDeliveredMessageIds(
    {
      session: {
        messages: async ({ path: { id } }) => ({ data: await ctx.session.context({ sessionID: id }) }),
      },
    },
    sessionID,
    messageIds,
  )
}

type PendingAckResult = {
  readonly ackedCount: number
  readonly contextVerifiedCount: number
}

// shortcut: V2 mailbox injector injects request-only envelopes that never enter stored
// ctx.session.context(), so public history cannot confirm delivery; ack claimed pending ids on a
// successful idle turn and requeue them only on failed/interrupted execution.
export async function ackPendingLiveDeliveries(
  ctx: PendingAckContext,
  sessionID: string,
  teamRunId: string,
  memberName: string,
  messageIds: readonly string[],
  config: TeamModeConfig,
): Promise<PendingAckResult> {
  const claimedMessageIds = await claimPendingMessageAcks(teamRunId, memberName, messageIds, config)
  if (claimedMessageIds.length === 0) return { ackedCount: 0, contextVerifiedCount: 0 }
  const verifiedMessageIds = await findContextDeliveredMessageIds(ctx, sessionID, claimedMessageIds)
  await ackMessages(teamRunId, memberName, claimedMessageIds, config)
  return { ackedCount: claimedMessageIds.length, contextVerifiedCount: verifiedMessageIds.size }
}
