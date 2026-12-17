import type { Hooks, PluginInput } from "@opencode-ai/plugin"

import type { TeamModeConfig } from "../../config/schema/team-mode"
import { assertTeamToolGating, resolveTeamParticipant } from "../../features/team-mode/team-tool-access"

function getStringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === "string" ? value : undefined
}

export function createTeamToolGating(_ctx: PluginInput, config: TeamModeConfig | undefined): Hooks {
  return {
    "tool.execute.before": async (
      input: { tool: string; sessionID: string; callID: string },
      output: { args: Record<string, unknown> },
    ): Promise<void> => {
      if (!config?.enabled) {
        return
      }

      const toolName = input.tool
      if (!toolName.startsWith("team_") && toolName !== "delegate-task") {
        return
      }

      const participant = await resolveTeamParticipant(input.sessionID, config)

      if (toolName === "delegate-task") {
        return
      }

      assertTeamToolGating({
        toolName,
        participant,
        teamRunId: getStringArg(output.args, "teamRunId"),
        memberName: getStringArg(output.args, "memberName"),
      })
    },
  }
}
