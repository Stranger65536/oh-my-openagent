import { tool, type ToolContext as LegacyToolContext, type ToolDefinition } from "@opencode-ai/plugin/tool"
import type { Plugin } from "@opencode/plugin"
import type { Info } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { isTaskSystemEnabled } from "../shared/task-system-enabled"
import { createTaskCreateTool, createTaskGetTool, createTaskList, createTaskUpdateTool } from "../tools/task"

const TASK_TOOL_NAMES = ["task_create", "task_get", "task_list", "task_update"] as const
type TaskToolName = (typeof TASK_TOOL_NAMES)[number]

function toPreviewTool(name: TaskToolName, definition: ToolDefinition, directory: string): Info {
  return {
    name,
    description: definition.description,
    input: tool.schema.object(definition.args),
    options: { codemode: false },
    execute: async (args, context) => {
      const result = await definition.execute(args, {
        sessionID: context.sessionID,
        messageID: context.messageID,
        agent: context.agent,
        directory,
        worktree: directory,
        abort: context.signal,
        metadata: () => {},
        ask: async () => {},
      } satisfies LegacyToolContext)
      return typeof result === "string"
        ? { content: result }
        : { content: result.output, ...(result.metadata ? { metadata: result.metadata } : {}) }
    },
  }
}

// shortcut: stock OpenCode 2.5.1 exposes no plugin session todo API, so V2 task tools skip V1 todo sync; wire it if a public session todo API lands.
function buildTaskTools(config: OhMyOpenCodeConfig, directory: string): Info[] {
  return [
    toPreviewTool("task_create", createTaskCreateTool(config, undefined), directory),
    toPreviewTool("task_get", createTaskGetTool(config), directory),
    toPreviewTool("task_list", createTaskList(config), directory),
    toPreviewTool("task_update", createTaskUpdateTool(config, undefined), directory),
  ]
}

export async function registerTaskTools(
  ctx: Pick<Plugin.Context, "location" | "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || !isTaskSystemEnabled(config) || ctx.location.workspaceID) return
  const disabled = new Set(config.disabled_tools ?? [])
  const tools = buildTaskTools(config, ctx.location.directory).filter((tool) => !disabled.has(tool.name))
  if (tools.length === 0) return

  const registration = await ctx.tool.transform((editor) => {
    for (const tool of tools) editor.add(tool)
  })
  return () => registration.dispose()
}
