import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { ToolDefinition } from "@opencode-ai/plugin/tool"
import type { Plugin } from "@opencode/plugin"
import type { Info } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig, TeamModeConfig } from "../config"
import { assertTeamToolGating, resolveTeamParticipant } from "../features/team-mode/team-tool-access"
import {
  createTeamApproveShutdownTool,
  createTeamRejectShutdownTool,
  createTeamShutdownRequestTool,
} from "../features/team-mode/tools/lifecycle-shutdown-tools"
import { createTeamSendMessageTool } from "../features/team-mode/tools/messaging"
import { createTeamListTool, createTeamStatusTool } from "../features/team-mode/tools/query"
import {
  createTeamTaskCreateTool,
  createTeamTaskGetTool,
  createTeamTaskListTool,
  createTeamTaskUpdateTool,
} from "../features/team-mode/tools/tasks"
import { toPreviewTool } from "./preview-tool"

function stringArg(args: unknown, key: string): string | undefined {
  return isPlainRecord(args) && typeof args[key] === "string" ? args[key] : undefined
}

async function assertV1TeamGate(
  name: string,
  args: unknown,
  sessionID: string | undefined,
  config: TeamModeConfig,
): Promise<void> {
  const participant =
    sessionID === undefined ? ({ role: "neither" } as const) : await resolveTeamParticipant(sessionID, config)
  assertTeamToolGating({
    toolName: name,
    participant,
    teamRunId: stringArg(args, "teamRunId"),
    memberName: stringArg(args, "memberName"),
  })
}

function withTeamGate(name: string, definition: ToolDefinition, config: TeamModeConfig): ToolDefinition {
  return {
    ...definition,
    execute: async (args, context) => {
      await assertV1TeamGate(name, args, context?.sessionID, config)
      return definition.execute(args, context)
    },
  }
}

// shortcut: stock OpenCode 2.5.1 V2 exposes no plugin client, so team messaging persists to the mailbox without live wake and team_status concurrency is always zero; team_create/team_delete stay V1-only until a public V2 client and background manager land.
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
    toPreviewTool(
      "team_send_message",
      gated("team_send_message", createTeamSendMessageTool(config, undefined)),
      directory,
    ),
    toPreviewTool(
      "team_shutdown_request",
      gated("team_shutdown_request", createTeamShutdownRequestTool(config, undefined)),
      directory,
    ),
    toPreviewTool(
      "team_approve_shutdown",
      gated("team_approve_shutdown", createTeamApproveShutdownTool(config, undefined)),
      directory,
    ),
    toPreviewTool(
      "team_reject_shutdown",
      gated("team_reject_shutdown", createTeamRejectShutdownTool(config, undefined)),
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
