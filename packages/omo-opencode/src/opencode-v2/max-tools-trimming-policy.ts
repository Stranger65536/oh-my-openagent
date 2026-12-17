import { LOW_PRIORITY_TOOL_ORDER } from "../plugin/tool-registry-trimming"

// Tools registered by the OpenCode 2 preview modules. Public ToolEditor exposes no plugin/native provenance, so
// matching is by name: a native or third-party tool sharing one of these names is treated as OmO and counted.
export const OMO_V2_PLUGIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "session_list",
  "session_read",
  "session_search",
  "session_info",
  "interactive_bash",
  "look_at",
  "create_goal",
  "update_goal",
  "get_goal",
  "task_create",
  "task_get",
  "task_list",
  "task_update",
  "monitor_start",
  "monitor_stop",
  "monitor_list",
  "monitor_output",
  "team_list",
  "team_status",
  "team_task_create",
  "team_task_get",
  "team_task_list",
  "team_task_update",
  "team_send_message",
  "team_shutdown_request",
  "team_approve_shutdown",
  "team_reject_shutdown",
  "team_create",
  "team_delete",
  "skill_mcp",
])

const LOW_PRIORITY_TOOL_NAMES: ReadonlySet<string> = new Set(LOW_PRIORITY_TOOL_ORDER)

export function normalizeMaxTools(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined
}

export interface VisibleToolRef {
  readonly id: string
  readonly name: string
}

export function selectToolIdsToRemove(
  tools: readonly VisibleToolRef[],
  maxTools: number,
  pluginToolNames: ReadonlySet<string> = OMO_V2_PLUGIN_TOOL_NAMES,
): string[] {
  const cap = normalizeMaxTools(maxTools)
  if (cap === undefined) return []

  const idsByName = new Map<string, string[]>()
  for (const tool of tools) {
    if (!pluginToolNames.has(tool.name)) continue
    const ids = idsByName.get(tool.name) ?? []
    ids.push(tool.id)
    idsByName.set(tool.name, ids)
  }
  const pluginNames = [...idsByName.keys()]
  const pluginToolCount = [...idsByName.values()].reduce((sum, ids) => sum + ids.length, 0)
  if (pluginToolCount <= cap) return []

  const present = new Set(pluginNames)
  const removableNames = [
    ...LOW_PRIORITY_TOOL_ORDER.filter((name) => present.has(name)),
    ...pluginNames.filter((name) => !LOW_PRIORITY_TOOL_NAMES.has(name)).sort(),
  ]
  return removableNames.flatMap((name) => idsByName.get(name) ?? []).slice(0, pluginToolCount - cap)
}
