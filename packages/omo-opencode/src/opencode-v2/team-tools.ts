import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { ToolDefinition } from "@opencode-ai/plugin/tool"
import type { Plugin } from "@opencode/plugin"
import type { Info } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig, TeamModeConfig } from "../config"
import { assertTeamToolParticipant } from "../features/team-mode/team-tool-access"
import { createTeamListTool, createTeamStatusTool } from "../features/team-mode/tools/query"
import {
  createTeamTaskCreateTool,
  createTeamTaskGetTool,
  createTeamTaskListTool,
  createTeamTaskUpdateTool,
} from "../features/team-mode/tools/tasks"
import { toPreviewTool } from "./preview-tool"

function withTeamGate(name: string, definition: ToolDefinition, config: TeamModeConfig): ToolDefinition {
  return {
    ...definition,
    execute: async (args, context) => {
      const teamRunId = isPlainRecord(args) && typeof args.teamRunId === "string" ? args.teamRunId : undefined
      await assertTeamToolParticipant(name, teamRunId, context?.sessionID, config)
      return definition.execute(args, context)
    },
  }
}

// shortcut: stock OpenCode 2.5.1 V2 exposes no plugin client, so these file-state tools pass undefined client and team_status concurrency is always zero; lifecycle/messaging team tools stay V1-only until a public V2 client lands.
function buildTeamTools(config: TeamModeConfig, directory: string, gatingEnabled: boolean): Info[] {
  const gated = (name: string, definition: ToolDefinition) =>
    gatingEnabled ? withTeamGate(name, definition, config) : definition
  return [
    toPreviewTool(
      "team_list",
      createTeamListTool(config, undefined, { resolveProjectRoot: () => directory }),
      directory,
    ),
    toPreviewTool("team_status", gated("team_status", createTeamStatusTool(config, undefined)), directory),
    toPreviewTool(
      "team_task_create",
      gated("team_task_create", createTeamTaskCreateTool(config, undefined)),
      directory,
    ),
    toPreviewTool("team_task_get", gated("team_task_get", createTeamTaskGetTool(config, undefined)), directory),
    toPreviewTool("team_task_list", gated("team_task_list", createTeamTaskListTool(config, undefined)), directory),
    toPreviewTool(
      "team_task_update",
      gated("team_task_update", createTeamTaskUpdateTool(config, undefined)),
      directory,
    ),
  ]
}

export async function registerTeamTools(
  ctx: Pick<Plugin.Context, "location" | "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  const teamConfig = config?.team_mode
  if (!teamConfig?.enabled || ctx.location.workspaceID) return
  const disabled = new Set(config?.disabled_tools ?? [])
  const gatingEnabled = !config?.disabled_hooks?.includes("team-tool-gating")
  const tools = buildTeamTools(teamConfig, ctx.location.directory, gatingEnabled).filter(
    ({ name }) => !disabled.has(name),
  )
  if (tools.length === 0) return

  const registration = await ctx.tool.transform((editor) => {
    for (const tool of tools) editor.add(tool)
  })
  return () => registration.dispose()
}
