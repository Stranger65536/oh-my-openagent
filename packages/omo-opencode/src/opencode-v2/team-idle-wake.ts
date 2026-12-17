import type { Plugin } from "@opencode/plugin"
import type { SessionIdle } from "@opencode/plugin/promise/session"
import type { TeamModeConfig } from "../config/schema/team-mode"
import { findResolvedMemberSession } from "../features/team-mode/member-session-resolution"
import { listUnreadMessages } from "../features/team-mode/team-mailbox/inbox"
import { loadRuntimeState } from "../features/team-mode/team-state-store/store"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"
import { ackPendingLiveDeliveries } from "./team-idle-pending"
import { applyTeamMemberSelection } from "./team-member-routing"

export type TeamIdleWakeContext = Pick<Plugin.Context, "session"> & Partial<Pick<Plugin.Context, "agent" | "model">>

export type TeamIdleWakeOptions = {
  readonly now?: () => number
  readonly duplicateSuppressionMs?: number
}

const WAKE_HINT_DUPLICATE_SUPPRESSION_MS = 30_000
const MAX_SUPPRESSED_BATCHES = 256

export function buildTeamIdleWakeHint(unreadCount: number): string {
  return `You have ${unreadCount} new team messages. They will be injected on your next turn.`
}

function buildWakeHintBatchKey(teamRunId: string, memberName: string, messageIds: string[]): string {
  return `${teamRunId}:${memberName}:${messageIds.toSorted().join(",")}`
}

function pruneSuppressedBatches(map: Map<string, number>, now: number): void {
  for (const [key, suppressedUntil] of map) {
    if (suppressedUntil <= now) map.delete(key)
  }
}

function rememberSuppressedBatch(
  map: Map<string, number>,
  batchKey: string,
  suppressedUntil: number,
  now: number,
): void {
  pruneSuppressedBatches(map, now)
  while (map.size >= MAX_SUPPRESSED_BATCHES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  map.set(batchKey, suppressedUntil)
}

export function createTeamIdleWakeHandler(
  ctx: TeamIdleWakeContext,
  config: TeamModeConfig,
  options: TeamIdleWakeOptions = {},
): (event: SessionIdle) => Promise<void> {
  const recentWakeHintBatches = new Map<string, number>()
  const now = options.now ?? Date.now
  const duplicateSuppressionMs = options.duplicateSuppressionMs ?? WAKE_HINT_DUPLICATE_SUPPRESSION_MS

  return async (event: SessionIdle): Promise<void> => {
    const sessionID = String(event.sessionID)
    if (event.background.some((work) => String(work.sessionID) === sessionID)) {
      log("[opencode-v2] team idle wake hint skipped while background work is running", {
        event: "team-mode-idle-wake-hint-background",
        sessionID,
      })
      return
    }
    try {
      const runtimeMember = await findResolvedMemberSession(sessionID, config, "team idle wake hint")
      if (runtimeMember === null) return

      const runtimeState = await loadRuntimeState(runtimeMember.teamRunId, config)
      const memberEntry = runtimeState.members.find((member) => member.name === runtimeMember.memberName)
      if (memberEntry === undefined) return

      const pendingInjectedMessageIds = [...memberEntry.pendingInjectedMessageIds]
      if (pendingInjectedMessageIds.length > 0) {
        const ackResult = await ackPendingLiveDeliveries(
          ctx,
          sessionID,
          runtimeState.teamRunId,
          memberEntry.name,
          pendingInjectedMessageIds,
          config,
        )
        if (ackResult.ackedCount > 0) {
          log("[opencode-v2] team idle handled pending live delivery ack", {
            event: "team-mode-idle-pending-ack",
            teamRunId: runtimeState.teamRunId,
            memberName: memberEntry.name,
            sessionID,
            ...ackResult,
          })
        }
      }

      const latestRuntimeState = await loadRuntimeState(runtimeMember.teamRunId, config)
      const latestMemberEntry = latestRuntimeState.members.find((member) => member.name === runtimeMember.memberName)
      if (latestMemberEntry === undefined) return
      if (
        latestMemberEntry.status === "errored" ||
        latestMemberEntry.status === "completed" ||
        latestMemberEntry.status === "shutdown_approved"
      ) {
        log("[opencode-v2] team idle wake hint skipped because member is not idle", {
          event: "team-mode-idle-member-not-idle",
          teamRunId: latestRuntimeState.teamRunId,
          memberName: latestMemberEntry.name,
          sessionID,
          status: latestMemberEntry.status,
        })
        return
      }

      const unreadMessages = await listUnreadMessages(latestRuntimeState.teamRunId, latestMemberEntry.name, config)
      if (unreadMessages.length === 0) {
        log("[opencode-v2] team idle handled without wake hint", {
          event: "team-mode-idle-ack-only",
          teamRunId: latestRuntimeState.teamRunId,
          memberName: latestMemberEntry.name,
          sessionID,
          ackedCount: pendingInjectedMessageIds.length,
        })
        return
      }

      const currentTime = now()
      const batchKey = buildWakeHintBatchKey(
        latestRuntimeState.teamRunId,
        latestMemberEntry.name,
        unreadMessages.map((message) => message.messageId),
      )
      pruneSuppressedBatches(recentWakeHintBatches, currentTime)
      if (recentWakeHintBatches.has(batchKey)) {
        log("[opencode-v2] team idle wake hint skipped for recently hinted unread batch", {
          event: "team-mode-idle-wake-hint-duplicate-suppressed",
          teamRunId: latestRuntimeState.teamRunId,
          memberName: latestMemberEntry.name,
          sessionID,
          unreadCount: unreadMessages.length,
        })
        return
      }

      await applyTeamMemberSelection(ctx, sessionID, latestMemberEntry)
      await ctx.session.synthetic({
        sessionID,
        text: buildTeamIdleWakeHint(unreadMessages.length),
        description: "Team idle wake hint",
        metadata: {
          source: "omo-team-idle-wake",
          teamRunId: latestRuntimeState.teamRunId,
          memberName: latestMemberEntry.name,
          unreadCount: unreadMessages.length,
        },
        delivery: "queue",
        resume: false,
      })
      rememberSuppressedBatch(recentWakeHintBatches, batchKey, currentTime + duplicateSuppressionMs, currentTime)

      log("[opencode-v2] team idle wake hint sent", {
        event: "team-mode-idle-wake-hint",
        teamRunId: latestRuntimeState.teamRunId,
        memberName: latestMemberEntry.name,
        sessionID,
        unreadCount: unreadMessages.length,
        ackedCount: pendingInjectedMessageIds.length,
      })
    } catch (error) {
      log("[opencode-v2] team idle wake hint failed", {
        event: "team-mode-idle-wake-hint-error",
        sessionID,
        error: errorMessage(error),
      })
    }
  }
}
