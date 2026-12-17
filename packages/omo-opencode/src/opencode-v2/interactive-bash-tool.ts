import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { log } from "../shared/logger"
import { interactive_bash } from "../tools/interactive-bash/tools"
import { getTmuxPath } from "../tools/interactive-bash/tmux-path-resolver"
import { toPreviewTool } from "./preview-tool"

export const INTERACTIVE_BASH_TOOL_NAME = "interactive_bash"
export const TMUX_PROBE_TIMEOUT_MS = 2_000

export interface InteractiveBashToolDeps {
  resolveTmuxPath?: () => Promise<string | null>
  probeTimeoutMs?: number
}

async function isTmuxAvailable(resolveTmuxPath: () => Promise<string | null>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const tmuxPath = await Promise.race([
      resolveTmuxPath(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
      }),
    ])
    return typeof tmuxPath === "string" && tmuxPath.length > 0
  } catch (error) {
    log("[opencode-v2] interactive_bash tmux availability probe failed", { error: String(error) })
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function registerInteractiveBashTool(
  ctx: Pick<Plugin.Context, "location" | "tool">,
  config: OhMyOpenCodeConfig | undefined,
  deps: InteractiveBashToolDeps = {},
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return
  if (config.disabled_tools?.includes(INTERACTIVE_BASH_TOOL_NAME)) return

  const tmuxAvailable = await isTmuxAvailable(
    deps.resolveTmuxPath ?? getTmuxPath,
    deps.probeTimeoutMs ?? TMUX_PROBE_TIMEOUT_MS,
  )
  if (!tmuxAvailable) return

  const registration = await ctx.tool.transform((editor) => {
    editor.add(toPreviewTool(INTERACTIVE_BASH_TOOL_NAME, interactive_bash, ctx.location.directory))
  })
  let active = true
  return async () => {
    if (!active) return
    active = false
    await registration.dispose()
  }
}
