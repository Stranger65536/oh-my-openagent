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

export function isTeamParticipant(participant: TeamParticipant, teamRunId: string | undefined): boolean {
  return (participant.role === "lead" || participant.role === "member") && participant.teamRunId === teamRunId
}

export async function assertTeamToolParticipant(
  toolName: string,
  teamRunId: string | undefined,
  sessionID: string | undefined,
  config: TeamModeConfig,
): Promise<void> {
  if (toolName === "team_list") return
  if (teamRunId === undefined) {
    throw new Error(`team-mode tool ${toolName} requires teamRunId argument`)
  }
  const participant =
    sessionID === undefined
      ? ({ role: "neither" } satisfies TeamParticipant)
      : await resolveTeamParticipant(sessionID, config)
  if (isTeamParticipant(participant, teamRunId)) return
  throw new Error(`team-mode tool ${toolName} denied: not a participant of team ${teamRunId}`)
}
