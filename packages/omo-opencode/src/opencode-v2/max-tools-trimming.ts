import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { normalizeMaxTools, selectToolIdsToRemove } from "./max-tools-trimming-policy"

// shortcut: public ToolEditor has no plugin/native provenance, so max_tools matches the fixed OmO preview tool names by name; native or third-party tools with other names stay untouched, while a colliding name is indistinguishable and is capped.
export async function registerMaxToolsTrimming(
  ctx: Pick<Plugin.Context, "location" | "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return
  const maxTools = normalizeMaxTools(config.experimental?.max_tools)
  if (maxTools === undefined) return

  const registration = await ctx.tool.transform((editor) => {
    for (const id of selectToolIdsToRemove(editor.list(), maxTools)) editor.remove(id)
  })
  let active = true
  return async () => {
    if (!active) return
    active = false
    const results = await Promise.allSettled([Promise.resolve().then(() => registration.dispose())])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 max_tools cleanup failed")
  }
}
