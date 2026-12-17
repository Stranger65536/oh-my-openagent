import { loadAllPluginComponents } from "@oh-my-opencode/claude-code-compat-core/claude-code-plugin-loader"
import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { loadClaudeHooksConfig } from "../hooks/claude-code-hooks/config"
import { loadPluginExtendedConfig, type PluginExtendedConfig } from "../hooks/claude-code-hooks/config-loader"
import type { ClaudeHooksConfig, PluginHooksConfig } from "../hooks/claude-code-hooks/types"
import { addConfigLoadError } from "../shared/config-errors"
import { log } from "../shared/logger"

export const CLAUDE_HOOK_CONTEXT_KEY = "oh-my-openagent.claude-code-hooks"
const HOOK_NAME = "claude-code-hooks"
const DEFAULT_PLUGIN_LOAD_TIMEOUT_MS = 10_000

export type ClaudeHookConfigs = {
  readonly hooks: ClaudeHooksConfig | null
  readonly extended: PluginExtendedConfig
}

export type ClaudePluginHooksResult = {
  readonly hooksConfigs: PluginHooksConfig[]
  readonly retryableLoadFailure?: true
}

type PluginComponentLoader = typeof loadAllPluginComponents

export async function loadClaudePluginHooksConfigs(
  config: OhMyOpenCodeConfig | undefined,
  loadComponents: PluginComponentLoader = loadAllPluginComponents,
): Promise<ClaudePluginHooksResult> {
  if (config?.claude_code?.plugins === false) {
    return { hooksConfigs: [] }
  }
  const timeoutMs = config?.experimental?.plugin_load_timeout_ms ?? DEFAULT_PLUGIN_LOAD_TIMEOUT_MS
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`Plugin loading timed out after ${timeoutMs}ms`)), timeoutMs)
  })
  try {
    const components = await Promise.race([
      loadComponents({
        enabledPluginsOverride: config?.claude_code?.plugins_override,
        anthropicProvider: config?.claude_code?.anthropic_provider,
      }),
      timeout,
    ]).finally(() => {
      if (timeoutId) clearTimeout(timeoutId)
    })
    if (components.plugins.length > 0) {
      log(`[opencode-v2] Loaded ${components.plugins.length} Claude Code plugins`, {
        plugins: components.plugins.map((plugin) => `${plugin.name}@${plugin.version}`),
      })
    }
    if (components.errors.length > 0) {
      log("[opencode-v2] Claude plugin load errors", { errors: components.errors })
    }
    return { hooksConfigs: components.hooksConfigs }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    log("[opencode-v2] Claude plugin loading failed", { error: errorMessage })
    addConfigLoadError({ path: "plugin-loading", error: errorMessage })
    return { hooksConfigs: [], retryableLoadFailure: true }
  }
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
