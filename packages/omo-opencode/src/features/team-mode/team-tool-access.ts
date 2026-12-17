import type { TeamModeConfig } from "../../config/schema/team-mode"
import { lookupTeamSession } from "./team-session-registry"
import type { RuntimeState } from "./types"
import { listActiveTeams, loadRuntimeState } from "./team-state-store"

const ACTIVE_RUNTIME_STATUSES = new Set<RuntimeState["status"]>(["creating", "active", "shutdown_requested"])

export type TeamParticipant =
  { role: "neither" } | { role: "lead"; teamRunId: string } | { role: "member"; teamRunId: string; memberName: string }

function resolveParticipantFromRegistry(sessionID: string): TeamParticipant | undefined {
  const entry = lookupTeamSession(sessionID)
  if (!entry) return undefined
  if (entry.role === "lead") {
    return { role: "lead", teamRunId: entry.teamRunId }
  }
  return { role: "member", teamRunId: entry.teamRunId, memberName: entry.memberName }
}

export async function resolveTeamParticipant(sessionID: string, config: TeamModeConfig): Promise<TeamParticipant> {
  const fromRegistry = resolveParticipantFromRegistry(sessionID)
  if (fromRegistry) {
    return fromRegistry
  }

  const activeTeams = await listActiveTeams(config)

  for (const activeTeam of activeTeams) {
    const runtimeState = await loadRuntimeState(activeTeam.teamRunId, config)
    if (!ACTIVE_RUNTIME_STATUSES.has(runtimeState.status)) {
      continue
    }

    if (runtimeState.leadSessionId === sessionID) {
      return { role: "lead", teamRunId: runtimeState.teamRunId }
    }

    const matchedMember = runtimeState.members.find((member) => member.sessionId === sessionID)
    if (matchedMember) {
      return {
        role: "member",
        teamRunId: runtimeState.teamRunId,
        memberName: matchedMember.name,
      }
    }
  }

  return { role: "neither" }
}

const UNIVERSAL_TOOL_NAMES = new Set([
  "team_send_message",
  "team_task_create",
  "team_task_list",
  "team_task_update",
  "team_task_get",
  "team_status",
])

function isTeamParticipant(participant: TeamParticipant, teamRunId: string | undefined): boolean {
  return (participant.role === "lead" || participant.role === "member") && participant.teamRunId === teamRunId
}

export function assertTeamToolGating(input: {
  readonly toolName: string
  readonly participant: TeamParticipant
  readonly teamRunId?: string
  readonly memberName?: string
}): void {
  const { toolName, participant, teamRunId, memberName } = input
  if (toolName === "team_create") {
    if (participant.role !== "neither") {
      throw new Error(`team_create denied: session is already a participant of team ${participant.teamRunId}`)
    }
    return
  }
  const isLeadOfTargetTeam = participant.role === "lead" && participant.teamRunId === teamRunId
  const isTargetMember =
    participant.role === "member" && participant.teamRunId === teamRunId && participant.memberName === memberName
  if (toolName === "team_delete" || toolName === "team_shutdown_request") {
    if (!isLeadOfTargetTeam) throw new Error(`${toolName} is lead-only`)
    return
  }
  if (toolName === "team_approve_shutdown" || toolName === "team_reject_shutdown") {
    if (!isLeadOfTargetTeam && !isTargetMember) {
      throw new Error(`${toolName}: caller must be target member or team lead`)
    }
    return
  }
  if (toolName === "team_list") return
  if (UNIVERSAL_TOOL_NAMES.has(toolName)) {
    if (isTeamParticipant(participant, teamRunId)) return
    throw new Error(
      teamRunId === undefined
        ? `team-mode tool ${toolName} requires teamRunId argument`
        : `team-mode tool ${toolName} denied: not a participant of team ${teamRunId}`,
    )
  }
}
