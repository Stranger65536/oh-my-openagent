import type { ToolDefinition } from "@opencode-ai/plugin/tool"
import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import type { TeamModeConfig } from "../config/schema/team-mode"
import { createTeamCreateTool } from "../features/team-mode/tools/lifecycle-create-tool"
import type { TeamCreateExecutorConfig } from "../features/team-mode/tools/lifecycle-inline-spec"
import { createTeamBackgroundManager } from "./team-create-background"
import { createTeamCreateClient, readTeamCreateAvailableModels } from "./team-create-client"

export type TeamCreatePreviewContext = Pick<Plugin.Context, "location"> &
  Partial<Pick<Plugin.Context, "session" | "agent" | "model">>

// V1 createTeamCreateTool owns spec loading/validation, caller eligibility, participant checks, runtime state and rollback.
// shortcut: the V2 preview omits V1 tmux layout visualization, the V1 BackgroundManager notification/concurrency/fallback/tool-loop circuit-breaker loop, and per-turn member tool restrictions (public session.prompt has no tools field); member system content rides on prompt metadata and a public context hook, and rollback interrupts+removes member sessions.
export function createV2TeamCreateTool(
  ctx: TeamCreatePreviewContext,
  config: OhMyOpenCodeConfig,
  teamConfig: TeamModeConfig,
): ToolDefinition {
  const directory = ctx.location.directory
  const client = createTeamCreateClient(ctx, config, directory)
  const manager = createTeamBackgroundManager(ctx, directory)
  const baseExecutorConfig: TeamCreateExecutorConfig = {
    userCategories: config.categories,
    sisyphusJuniorModel: config.agents?.["sisyphus-junior"]?.model,
    agentOverrides: config.agents,
    claudeCodeAgentsEnabled: config.claude_code?.agents ?? true,
  }
  const definition = createTeamCreateTool(teamConfig, client, manager, undefined, baseExecutorConfig)
  return {
    ...definition,
    execute: async (rawArgs, toolContext) => {
      const availableModelsCatalog = await readTeamCreateAvailableModels(ctx, config)
      const executorConfig =
        availableModelsCatalog === undefined ? baseExecutorConfig : { ...baseExecutorConfig, availableModelsCatalog }
      const executeDefinition = createTeamCreateTool(teamConfig, client, manager, undefined, executorConfig)
      return executeDefinition.execute(rawArgs, toolContext)
    },
  }
}
