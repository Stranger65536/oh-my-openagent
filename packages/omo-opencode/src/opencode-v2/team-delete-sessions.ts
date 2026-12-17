import type { Plugin } from "@opencode/plugin"
import type { BackgroundTask } from "../features/background-agent/types"
import type { DeleteTeamBackgroundManager } from "../features/team-mode/team-runtime/delete-team"
import { DELETABLE_MEMBER_STATUSES } from "../features/team-mode/team-runtime/shutdown-helpers"
import type { RuntimeState, RuntimeStateMember } from "../features/team-mode/types"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"

type PublicSession = Plugin.Context["session"]

type ActiveMember = {
  readonly member: RuntimeStateMember
  readonly sessionID: string
}

function memberTaskId(teamRunId: string, memberName: string): string {
  return `team-member:${teamRunId}:${memberName}`
}

function activeMemberSessions(runtimeState: RuntimeState, busySessions?: ReadonlyMap<string, boolean>): ActiveMember[] {
  return runtimeState.members.flatMap((member) => {
    if (member.agentType === "leader") return []
    if (member.sessionId === undefined || member.sessionId.length === 0) return []
    if (!busySessions?.get(member.sessionId) && DELETABLE_MEMBER_STATUSES.has(member.status)) return []
    return [{ member, sessionID: member.sessionId }]
  })
}

function memberTask(runtimeState: RuntimeState, active: ActiveMember): BackgroundTask {
  const { member } = active
  return {
    id: memberTaskId(runtimeState.teamRunId, member.name),
    sessionId: active.sessionID,
    parentSessionId: runtimeState.leadSessionId ?? "",
    parentMessageId: `team-create:${runtimeState.teamRunId}:${member.name}`,
    teamRunId: runtimeState.teamRunId,
    description: `team member ${member.name}`,
    prompt: "",
    agent: member.subagent_type ?? member.agentType,
    status: member.status === "pending" ? "pending" : "running",
  }
}

async function interruptMemberSession(
  session: PublicSession | undefined,
  runtimeState: RuntimeState,
  sessionID: string,
): Promise<boolean> {
  if (typeof session?.interrupt !== "function") {
    log("[opencode-v2] team delete session cleanup skipped: public session interrupt unavailable", {
      event: "team-delete-session-cleanup-skipped",
      teamRunId: runtimeState.teamRunId,
      sessionID,
    })
    return false
  }
  try {
    const result = await session.interrupt({ sessionID })
    if (!result.interrupted) {
      log("[opencode-v2] team delete session interrupt not applied", {
        event: "team-delete-session-interrupt-not-applied",
        teamRunId: runtimeState.teamRunId,
        sessionID,
      })
    }
    return result.interrupted
  } catch (error) {
    log("[opencode-v2] team delete session interrupt failed", {
      event: "team-delete-session-interrupt-error",
      teamRunId: runtimeState.teamRunId,
      sessionID,
      error: errorMessage(error),
    })
    return false
  }
}

// V1 deleteTeam cancels team background tasks before force teardown; the V2 preview has no BackgroundManager,
// so active runtime member sessions stand in for those tasks and are interrupted through the public session API.
export function createTeamSessionCleanupAdapter(
  session: PublicSession | undefined,
  runtimeState: RuntimeState,
  busySessions?: ReadonlyMap<string, boolean>,
): DeleteTeamBackgroundManager {
  const activeMembers = activeMemberSessions(runtimeState, busySessions)
  const tasks = activeMembers.map((active) => memberTask(runtimeState, active))
  const sessionByTaskId = new Map(
    activeMembers.map((active) => [memberTaskId(runtimeState.teamRunId, active.member.name), active.sessionID]),
  )
  return {
    getTasksByParentSession: (sessionID) =>
      runtimeState.leadSessionId !== undefined && sessionID === runtimeState.leadSessionId ? tasks : [],
    cancelTask: async (taskId) => {
      const sessionID = sessionByTaskId.get(taskId)
      if (sessionID === undefined) return false
      return interruptMemberSession(session, runtimeState, sessionID)
    },
  }
}
