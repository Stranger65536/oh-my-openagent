import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { createBuiltinMcps } from "../mcp"

export async function registerMcpDefaults(
  ctx: Pick<Plugin.Context, "mcp">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config) return

  // The local LSP definition may bootstrap a runtime and is outside the preview.
  const builtins = createBuiltinMcps([...(config.disabled_mcps ?? []), "lsp"], config)
  const defaults = Object.entries(builtins).flatMap(([name, { enabled, ...server }]) =>
    server.type === "remote" ? [[name, { ...server, disabled: !enabled }] as const] : [],
  )
  if (defaults.length === 0) return

  const registration = await ctx.mcp.transform((editor) => {
    for (const [name, server] of defaults) {
      if (editor.get(name) === undefined) editor.set(name, structuredClone(server))
    }
  })
  return () => registration.dispose()
}
