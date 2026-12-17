import { loadAllPluginComponents } from "@oh-my-opencode/claude-code-compat-core/claude-code-plugin-loader"
import type { Mcp, Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import {
  loadMcpConfigs,
  resetAdditionalAllowedMcpEnvVars,
  setAdditionalAllowedMcpEnvVars,
} from "../features/claude-code-mcp-loader"
import { createBuiltinMcps } from "../mcp"
import { loadPluginComponentsWithTimeout } from "./plugin-components-loader"

type LegacyOAuthConfig = { clientId?: string; scopes?: string[] }
type LegacyRemoteConfig = {
  type: "remote"
  url: string
  enabled?: boolean
  headers?: Record<string, string>
  oauth?: false | LegacyOAuthConfig
}
type LegacyLocalConfig = {
  type: "local"
  command: string[]
  enabled?: boolean
  cwd?: string
  environment?: Record<string, string>
}
export type LegacyMcpConfig = LegacyRemoteConfig | LegacyLocalConfig

type McpDefaultsDeps = {
  loadMcpConfigs?: typeof loadMcpConfigs
  createBuiltinMcps?: typeof createBuiltinMcps
  loadPluginComponents?: typeof loadAllPluginComponents
}

async function loadPluginMcpServers(
  config: OhMyOpenCodeConfig,
  loadComponents: typeof loadAllPluginComponents,
): Promise<Record<string, LegacyMcpConfig>> {
  const result = await loadPluginComponentsWithTimeout({
    config,
    loader: loadComponents,
    logLabel: "[opencode-v2] Claude plugin MCP loading failed",
    clearCache: true,
  })
  return result.status === "ok" ? result.components.mcpServers : {}
}

const activeAllowlists = new Map<symbol, readonly string[]>()

function applyActiveAllowlist(): void {
  const latest = [...activeAllowlists.values()].at(-1)
  if (latest) setAdditionalAllowedMcpEnvVars([...latest])
  else resetAdditionalAllowedMcpEnvVars()
}

function releaseAllowlist(token: symbol): void {
  activeAllowlists.delete(token)
  applyActiveAllowlist()
}

function toHostOAuth(oauth: false | LegacyOAuthConfig | undefined): Mcp.OAuthConfig | false | undefined {
  if (oauth === undefined || oauth === false) return oauth
  const mapped = {
    ...(oauth.clientId === undefined ? {} : { client_id: oauth.clientId }),
    ...(oauth.scopes !== undefined && oauth.scopes.length > 0 ? { scope: oauth.scopes.join(" ") } : {}),
  }
  return Object.keys(mapped).length === 0 ? undefined : mapped
}

export function toHostMcpConfig(server: LegacyMcpConfig): Mcp.ServerConfig {
  const disabled = server.enabled === false
  if (server.type === "remote") {
    const oauth = toHostOAuth(server.oauth)
    return {
      type: "remote",
      url: server.url,
      disabled,
      ...(server.headers === undefined ? {} : { headers: { ...server.headers } }),
      ...(oauth === undefined ? {} : { oauth }),
    }
  }
  return {
    type: "local",
    command: [...server.command],
    disabled,
    ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
    ...(server.environment === undefined ? {} : { environment: { ...server.environment } }),
  }
}

export async function registerMcpDefaults(
  ctx: Pick<Plugin.Context, "mcp" | "location">,
  config: OhMyOpenCodeConfig | undefined,
  deps: McpDefaultsDeps = {},
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return

  const disabledMcps = config.disabled_mcps ?? []
  const cwd = ctx.location.directory
  const token = Symbol("mcp-allowlist")
  activeAllowlists.set(token, config.mcp_env_allowlist ?? [])
  applyActiveAllowlist()

  let registration: Awaited<ReturnType<typeof ctx.mcp.transform>>
  try {
    const builtins = (deps.createBuiltinMcps ?? createBuiltinMcps)(disabledMcps, config, { cwd })
    // V1 gates only .mcp.json on claude_code.mcp; plugin components follow claude_code.plugins.
    const claudeServers: Record<string, LegacyMcpConfig> =
      config.claude_code?.mcp === false
        ? {}
        : (await (deps.loadMcpConfigs ?? loadMcpConfigs)(disabledMcps, { cwd })).servers
    const pluginServers = await loadPluginMcpServers(config, deps.loadPluginComponents ?? loadAllPluginComponents)

    const additions = new Map<string, Mcp.ServerConfig>()
    for (const [name, server] of Object.entries(builtins)) {
      additions.set(name, toHostMcpConfig(server))
    }
    for (const [name, server] of Object.entries(claudeServers)) {
      additions.set(name, toHostMcpConfig(server))
    }
    // Host-native rows win via missing-only insertion; among additions V1 order applies: builtins < .mcp.json < plugin components.
    for (const [name, server] of Object.entries(pluginServers)) {
      additions.set(name, toHostMcpConfig(server))
    }
    for (const name of disabledMcps) additions.delete(name)

    registration = await ctx.mcp.transform((editor) => {
      for (const [name, server] of additions) {
        if (editor.get(name) === undefined) editor.set(name, structuredClone(server))
      }
      // shortcut: stock 2.5.1 ctx.mcp.transform has no final veto; a later companion transform can re-add a disabled name (issue .13), upgrade when the host exposes a final policy hook.
      for (const name of disabledMcps) editor.remove(name)
    })
  } catch (error) {
    releaseAllowlist(token)
    throw error
  }

  let released = false
  return async () => {
    if (released) return
    released = true
    try {
      await registration.dispose()
    } finally {
      releaseAllowlist(token)
    }
  }
}
