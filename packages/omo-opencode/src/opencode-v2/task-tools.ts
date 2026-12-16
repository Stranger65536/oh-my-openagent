import type { Plugin } from "@opencode/plugin"
import type { Info } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { isTaskSystemEnabled } from "../shared/task-system-enabled"
import { createTaskCreateTool, createTaskGetTool, createTaskList, createTaskUpdateTool } from "../tools/task"
import { toPreviewTool } from "./preview-tool"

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
