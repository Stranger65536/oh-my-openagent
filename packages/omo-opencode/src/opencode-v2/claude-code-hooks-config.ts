import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { loadClaudeHooksConfig } from "../hooks/claude-code-hooks/config"
import { loadPluginExtendedConfig, type PluginExtendedConfig } from "../hooks/claude-code-hooks/config-loader"
import type { ClaudeHooksConfig } from "../hooks/claude-code-hooks/types"

export const CLAUDE_HOOK_CONTEXT_KEY = "oh-my-openagent.claude-code-hooks"
const HOOK_NAME = "claude-code-hooks"

export type ClaudeHookConfigs = {
  readonly hooks: ClaudeHooksConfig | null
  readonly extended: PluginExtendedConfig
}

export function shouldRegisterClaudeCodeHooks(
  ctx: Pick<Plugin.Context, "location">,
  config: OhMyOpenCodeConfig | undefined,
): boolean {
  if (!config || ctx.location.workspaceID) return false
  if (config.claude_code?.hooks === false) return false
  return !config.disabled_hooks?.includes(HOOK_NAME)
}

export async function loadClaudeHookConfigs(directory: string): Promise<ClaudeHookConfigs> {
  const [hooks, extended] = await Promise.all([
    loadClaudeHooksConfig(undefined, directory),
    loadPluginExtendedConfig(directory),
  ])
  return { hooks, extended }
}

// Stock OpenCode 2.5.1 registers the shell tool as "shell"; V1 delivered the same tool as "bash".
export function claudeHookToolName(tool: string): string {
  return tool === "shell" ? "bash" : tool
}
