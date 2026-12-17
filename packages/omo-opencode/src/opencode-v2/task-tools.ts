import type { Plugin } from "@opencode/plugin"
import type { Info } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { isTaskSystemEnabled } from "../shared/task-system-enabled"
import { createTaskCreateTool, createTaskGetTool, createTaskList, createTaskUpdateTool } from "../tools/task"
import { toPreviewTool } from "./preview-tool"
import { readRosterConfig } from "./register-agents"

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
  if (!config || ctx.location.workspaceID) return undefined
  const directory = ctx.location.directory

  const registration = await ctx.tool.transform((editor) => {
    const result = readRosterConfig(directory, { substituteDisabledProviderModels: false })
    const liveConfig = result.valid && result.config ? result.config : config
    if (!isTaskSystemEnabled(liveConfig)) return
    const disabled = new Set(liveConfig.disabled_tools ?? [])
    const tools = buildTaskTools(liveConfig, directory).filter((tool) => !disabled.has(tool.name))
    for (const tool of tools) editor.add(tool)
  })
  return () => registration.dispose()
}
