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
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"
import { toPreviewTool } from "./preview-tool"
import { cleanupWithTeamMemberSystemHook } from "./team-member-system"
import { createV2TeamCreateTool } from "./team-create"
import { assertV2TeamDeleteAccess, createV2TeamDeleteTool } from "./team-delete"
import { wakeIdleTeamRecipients, type TeamLiveWakeContext } from "./team-live-wake"

type LegacyToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>

function stringArg(args: unknown, key: string): string | undefined {
  return isPlainRecord(args) && typeof args[key] === "string" ? args[key] : undefined
}

async function assertV1TeamGate(
  name: string,
  args: unknown,
  sessionID: string | undefined,
  config: TeamModeConfig,
): Promise<void> {
  if (name === "team_delete") {
    await assertV2TeamDeleteAccess(args, sessionID, config)
    return
  }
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

function sendWakeTargets(result: LegacyToolResult): { deliveredTo: string[] } | undefined {
  const text = typeof result === "string" ? result : result.output
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isPlainRecord(parsed) || !Array.isArray(parsed.deliveredTo)) return undefined
    if (parsed.deliveredTo.some((value) => typeof value !== "string")) return undefined
    return { deliveredTo: parsed.deliveredTo.filter((value): value is string => typeof value === "string") }
  } catch {
    return undefined
  }
}

function withTeamLiveWake(
  definition: ToolDefinition,
  config: TeamModeConfig,
  wake: TeamLiveWakeContext | undefined,
): ToolDefinition {
  if (wake === undefined || typeof wake.session.synthetic !== "function" || typeof wake.session.get !== "function") {
    return definition
  }
  return {
    ...definition,
    execute: async (args, context) => {
      const result = await definition.execute(args, context)
      const target = sendWakeTargets(result)
      const teamRunId = stringArg(args, "teamRunId")
      if (target === undefined || teamRunId === undefined) {
        log("[opencode-v2] team live wake skipped: send result unreadable", {
          event: "team-live-wake-skipped",
          reason: "send-result",
        })
        return result
      }
      try {
        await wakeIdleTeamRecipients(wake, config, {
          teamRunId,
          deliveredTo: target.deliveredTo,
          callerSessionID: context?.sessionID,
        })
      } catch (error) {
        log("[opencode-v2] team live wake after send failed", {
          event: "team-live-wake-error",
          teamRunId,
          error: errorMessage(error),
        })
      }
      return result
    },
  }
}

type TeamToolsContext = Pick<Plugin.Context, "location" | "tool"> &
  Partial<Pick<Plugin.Context, "session" | "agent" | "model">>

// shortcut: stock OpenCode 2.5.1 V2 exposes no plugin client (team_status concurrency is always zero); team_create reuses V1 createTeamCreateTool with public session/agent/model adapters and no tmux layout or V1 BackgroundManager notifications/concurrency, team_delete reuses V1 deleteTeam with a public-session cleanup adapter, and team_send_message wakes already-idle recipients through the public session synthetic API and leaves delivery to the mailbox injector.
function buildTeamTools(
  ctx: TeamToolsContext,
  fullConfig: OhMyOpenCodeConfig,
  config: TeamModeConfig,
  gatingEnabled: boolean,
  wake: TeamLiveWakeContext | undefined,
): Info[] {
  const directory = ctx.location.directory
  const gated = (name: string, definition: ToolDefinition) =>
    gatingEnabled ? withTeamGate(name, definition, config) : definition
  return [
    toPreviewTool("team_create", gated("team_create", createV2TeamCreateTool(ctx, fullConfig, config)), directory),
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
      withTeamLiveWake(gated("team_send_message", createTeamSendMessageTool(config, undefined)), config, wake),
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
    toPreviewTool("team_delete", gated("team_delete", createV2TeamDeleteTool(config, wake?.session)), directory),
  ]
}

export async function registerTeamTools(
  ctx: TeamToolsContext,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  const teamConfig = config?.team_mode
  if (!config || !teamConfig?.enabled || ctx.location.workspaceID) return
  const disabled = new Set(config?.disabled_tools ?? [])
  const gatingEnabled = !config?.disabled_hooks?.includes("team-tool-gating")
  const wake: TeamLiveWakeContext | undefined =
    ctx.session === undefined
      ? undefined
      : {
          session: ctx.session,
          ...(ctx.agent === undefined ? {} : { agent: ctx.agent }),
          ...(ctx.model === undefined ? {} : { model: ctx.model }),
        }
  const tools = buildTeamTools(ctx, config, teamConfig, gatingEnabled, wake).filter(({ name }) => !disabled.has(name))
  if (tools.length === 0) return

  const registration = await ctx.tool.transform((editor) => {
    for (const tool of tools) editor.add(tool)
  })
  return cleanupWithTeamMemberSystemHook(ctx.session === undefined ? undefined : { session: ctx.session }, () =>
    registration.dispose(),
  )
}
