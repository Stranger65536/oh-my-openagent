import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { ToolDefinition } from "@opencode-ai/plugin/tool"
import type { Plugin } from "@opencode/plugin"
import type { TeamModeConfig } from "../config/schema/team-mode"
import { resolveParticipant } from "../features/team-mode/tools/lifecycle-participant"
import { assertTeamDeleteAllowed, createTeamDeleteTool } from "../features/team-mode/tools/lifecycle-shutdown-tools"
import { listActiveTeams, loadRuntimeState } from "../features/team-mode/team-state-store/store"
import {
  approveShutdown,
  deleteTeam,
  rejectShutdown,
  requestShutdownOfMember,
} from "../features/team-mode/team-runtime/shutdown"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { createTeamSessionCleanupAdapter } from "./team-delete-sessions"

type TeamDeleteSession = Plugin.Context["session"]

function sessionBusy(info: unknown): boolean {
  if (!isPlainRecord(info)) return false
  const time = info.time
  if (!isPlainRecord(time)) return false
  const busy = time.busy
  const idle = time.idle
  return typeof busy === "number" && Number.isFinite(busy) && (typeof idle !== "number" || busy > idle)
}

async function readBusySessions(
  session: TeamDeleteSession | undefined,
  runtimeState: Awaited<ReturnType<typeof loadRuntimeState>>,
): Promise<ReadonlyMap<string, boolean>> {
  const busySessions = new Map<string, boolean>()
  if (typeof session?.get !== "function") return busySessions
  await Promise.all(
    runtimeState.members.map(async (member) => {
      if (member.agentType === "leader" || member.sessionId === undefined || member.sessionId.length === 0) return
      try {
        const info = await session.get({ sessionID: member.sessionId })
        if (sessionBusy(info)) busySessions.set(member.sessionId, true)
      } catch (error) {
        log("[opencode-v2] team delete session activity lookup failed", {
          sessionID: member.sessionId,
          errorType: errorType(error),
        })
      }
    }),
  )
  return busySessions
}

export async function assertV2TeamDeleteAccess(
  args: unknown,
  sessionID: string | undefined,
  config: TeamModeConfig,
): Promise<void> {
  const teamRunId = isPlainRecord(args) && typeof args.teamRunId === "string" ? args.teamRunId : undefined
  if (teamRunId === undefined || teamRunId.length === 0 || sessionID === undefined) {
    throw new Error("team_delete is lead-only")
  }
  const force = isPlainRecord(args) && args.force === true
  const { runtimeState, participant } = await resolveParticipant(teamRunId, sessionID, config, {
    listActiveTeams,
    loadRuntimeState,
  })
  assertTeamDeleteAllowed(runtimeState, participant, force)
}

export function createV2TeamDeleteTool(config: TeamModeConfig, session: TeamDeleteSession | undefined): ToolDefinition {
  return createTeamDeleteTool(config, undefined, undefined, undefined, {
    listActiveTeams,
    loadRuntimeState,
    requestShutdownOfMember,
    approveShutdown,
    rejectShutdown,
    deleteTeam: async (teamRunId, deleteConfig, tmuxMgr, _backgroundManager, options) => {
      const runtimeState = await loadRuntimeState(teamRunId, deleteConfig)
      const busySessions = await readBusySessions(session, runtimeState)
      const cleanup = createTeamSessionCleanupAdapter(session, runtimeState, busySessions)
      return await deleteTeam(teamRunId, deleteConfig, tmuxMgr, cleanup, options)
    },
  })
}
