import type { Plugin } from "@opencode/plugin"
import type { TeamModeConfig } from "../config/schema/team-mode"
import { findResolvedMemberSession } from "../features/team-mode/member-session-resolution"
import { requeuePendingLiveDeliveries } from "../features/team-mode/team-mailbox/pending-delivery-recovery"
import { loadRuntimeState, transitionRuntimeState } from "../features/team-mode/team-state-store/store"
import { unregisterTeamSession } from "../features/team-mode/team-session-registry"
import { createTeamLeadOrphanHandler } from "../hooks/team-session-events/team-lead-orphan-handler"
import { createTeamMemberErrorHandler } from "../hooks/team-session-events/team-member-error-handler"
import { createTeamMemberStatusHandler } from "../hooks/team-session-events/team-member-status-handler"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"

export type TeamLifecycleEvent =
  | { readonly type: "session.execution.succeeded"; readonly data: { readonly sessionID: string } }
  | {
      readonly type: "session.execution.failed"
      readonly data: { readonly sessionID: string; readonly error?: unknown }
    }
  | {
      readonly type: "session.execution.interrupted"
      readonly data: { readonly sessionID: string; readonly reason?: string }
    }
  | { readonly type: "session.deleted"; readonly data: { readonly sessionID: string } }

type TeamMemberEventHandlerContext = Pick<Plugin.Context, "session">

async function handleInterrupted(config: TeamModeConfig, sessionID: string, reason: string | undefined): Promise<void> {
  try {
    const runtimeMember = await findResolvedMemberSession(sessionID, config, "team member interrupted handler")
    if (runtimeMember === null) return
    const runtimeState = await loadRuntimeState(runtimeMember.teamRunId, config)
    const memberEntry = runtimeState.members.find((member) => member.name === runtimeMember.memberName)
    if (memberEntry === undefined) return
    if (memberEntry.sessionId !== undefined && memberEntry.sessionId !== sessionID) {
      log("[opencode-v2] team member interrupted skipped: session already replaced", {
        event: "team-mode-member-interrupted-stale",
        teamRunId: runtimeState.teamRunId,
        memberName: runtimeMember.memberName,
        sessionID,
        currentSessionID: memberEntry.sessionId,
      })
      return
    }

    const previousStatus = memberEntry.status
    let messageIdsToRequeue: readonly string[] = []
    const nextRuntimeState = await transitionRuntimeState(
      runtimeState.teamRunId,
      (currentRuntimeState) => ({
        ...currentRuntimeState,
        members: currentRuntimeState.members.map((member) => {
          if (member.name !== runtimeMember.memberName) return member
          if (member.sessionId !== undefined && member.sessionId !== sessionID) return member
          messageIdsToRequeue = member.pendingInjectedMessageIds
          return {
            ...member,
            ...(member.status === "running" ? { status: "idle" as const } : {}),
            pendingInjectedMessageIds: [],
          }
        }),
      }),
      config,
    )

    if (messageIdsToRequeue.length > 0) {
      await requeuePendingLiveDeliveries(
        nextRuntimeState.teamRunId,
        runtimeMember.memberName,
        messageIdsToRequeue,
        config,
      )
    }
    const nextMember = nextRuntimeState.members.find((member) => member.name === runtimeMember.memberName)
    log("[opencode-v2] team member execution interrupted", {
      event: "team-mode-member-interrupted",
      teamRunId: nextRuntimeState.teamRunId,
      teamName: nextRuntimeState.teamName,
      memberName: runtimeMember.memberName,
      sessionID,
      reason,
      previousStatus,
      nextStatus: nextMember?.status,
      requeuedCount: messageIdsToRequeue.length,
    })
  } catch (error) {
    log("[opencode-v2] team member interrupted handler failed", {
      event: "team-mode-member-interrupted-handler-error",
      sessionID,
      reason,
      error: errorMessage(error),
    })
  }
}

export function createTeamMemberEventHandler(
  ctx: TeamMemberEventHandlerContext,
  config: TeamModeConfig,
): (event: TeamLifecycleEvent) => Promise<void> {
  const statusHandler = createTeamMemberStatusHandler(config)
  const leadOrphanHandler = createTeamLeadOrphanHandler(config)
  const errorHandler = createTeamMemberErrorHandler(config, {
    client: {
      session: {
        messages: async ({ path: { id } }) => ({ data: await ctx.session.context({ sessionID: id }) }),
      },
    },
  })

  return async (event: TeamLifecycleEvent): Promise<void> => {
    if (event.type === "session.execution.succeeded") {
      await statusHandler({ event: { type: "session.idle", properties: { sessionID: event.data.sessionID } } })
      return
    }
    if (event.type === "session.execution.failed") {
      await errorHandler({
        event: {
          type: "session.error",
          properties: {
            sessionID: event.data.sessionID,
            error: new Error(errorMessage(event.data.error)),
          },
        },
      })
      return
    }
    if (event.type === "session.execution.interrupted") {
      await handleInterrupted(config, event.data.sessionID, event.data.reason)
      return
    }
    if (event.type === "session.deleted") {
      await leadOrphanHandler({ event: { type: "session.deleted", properties: { sessionID: event.data.sessionID } } })
      await statusHandler({ event: { type: "session.deleted", properties: { sessionID: event.data.sessionID } } })
      unregisterTeamSession(event.data.sessionID)
    }
  }
}
