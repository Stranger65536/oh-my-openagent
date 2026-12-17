import type { Plugin } from "@opencode/plugin"
import type { ToolEditor } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import {
  BLOCKED_TOOLS,
  HOOK_NAME as TASKS_TODOWRITE_DISABLER_HOOK,
  REPLACEMENT_MESSAGE,
} from "../hooks/tasks-todowrite-disabler/constants"
import { TODOWRITE_DESCRIPTION } from "../hooks/todo-description-override/description"
import { log } from "../shared/logger"
import { isTaskSystemEnabled } from "../shared/task-system-enabled"
import { readRosterConfig } from "./register-agents"

const TODO_DESCRIPTION_OVERRIDE_HOOK = "todo-description-override"
const TODO_TOOL_NAMES = new Set(["todowrite", "todoread"])

function isHookEnabled(config: OhMyOpenCodeConfig, hookName: string): boolean {
  return !config.disabled_hooks?.includes(hookName)
}

function isTodoTool(tool: { id: string; name: string }): boolean {
  return TODO_TOOL_NAMES.has(tool.id.toLowerCase()) || TODO_TOOL_NAMES.has(tool.name.toLowerCase())
}

function applyTodoToolPolicy(editor: ToolEditor, config: OhMyOpenCodeConfig): void {
  if (isTaskSystemEnabled(config)) {
    for (const tool of editor.list()) {
      if (isTodoTool(tool)) editor.remove(tool.id)
    }
    return
  }
  if (!isHookEnabled(config, TODO_DESCRIPTION_OVERRIDE_HOOK)) return
  editor.update("todowrite", (tool) => {
    tool.description = TODOWRITE_DESCRIPTION
  })
}

export async function registerTodoToolPolicy(
  ctx: Pick<Plugin.Context, "location" | "tool" | "event">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return undefined

  const directory = ctx.location.directory
  let currentConfig = config
  let active = true
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let watching: Promise<void> | undefined

  const cleanup = async () => {
    if (!active) return
    active = false
    stop.abort()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 todo tool policy cleanup failed")
  }

  try {
    watching = (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: ["config.updated"], signal: stop.signal })) {
          if (!active || stop.signal.aborted) return
          if (event.location && event.location.directory !== directory) continue
          const result = readRosterConfig(directory, { substituteDisabledProviderModels: false })
          if (!result.valid || !result.config) continue
          currentConfig = result.config
          if (!active) return
          if (typeof ctx.tool.reload === "function") {
            try {
              await ctx.tool.reload()
            } catch (error) {
              if (active && !stop.signal.aborted) {
                log("[opencode-v2] todo tool policy could not reload tools", { error: String(error) })
              }
            }
          }
          if (!active) return
        }
      } catch (error) {
        if (active && !stop.signal.aborted) {
          log("[opencode-v2] todo tool policy config watcher failed", { error: String(error) })
        }
      }
    })()

    registrations.push(
      await ctx.tool.transform((editor) => {
        if (!active) return
        applyTodoToolPolicy(editor, currentConfig)
      }),
    )

    registrations.push(
      await ctx.tool.hook("execute.before", (event) => {
        if (!active) return
        if (!isHookEnabled(currentConfig, TASKS_TODOWRITE_DISABLER_HOOK)) return
        if (!isTaskSystemEnabled(currentConfig)) return
        if (BLOCKED_TOOLS.some((blocked) => blocked.toLowerCase() === event.tool.toLowerCase())) {
          throw new Error(REPLACEMENT_MESSAGE)
        }
      }),
    )
    return cleanup
  } catch (error) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 todo tool policy setup and cleanup failed")
    }
    throw error
  }
}
