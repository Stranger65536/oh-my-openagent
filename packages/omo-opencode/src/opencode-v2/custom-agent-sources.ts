import type { AgentConfig } from "@opencode-ai/sdk"
import { loadAllPluginComponents } from "@oh-my-opencode/claude-code-compat-core/claude-code-plugin-loader"
import type { OhMyOpenCodeConfig } from "../config"
import {
  loadAgentDefinitions,
  loadOpencodeGlobalAgents,
  loadOpencodeProjectAgents,
  loadProjectAgents,
  loadUserAgents,
  readOpencodeConfigAgents,
} from "../features/claude-code-agent-loader"
import { filterProtectedAgentOverrides } from "../plugin-handlers/agent-override-protection"
import { migrateAgentConfig } from "../shared/permission-compat"
import {
  loadPluginComponentsWithTimeout,
  type PluginComponentsLoader as GenericPluginComponentsLoader,
} from "./plugin-components-loader"

type PluginAgentComponents = { agents: Record<string, unknown> }
export type PluginComponentsLoader = GenericPluginComponentsLoader<PluginAgentComponents>
export type CustomAgentMap = Record<string, AgentConfig | undefined>

export type ResolveCustomAgentsParams = {
  config: OhMyOpenCodeConfig
  directory: string
  protectedAgentNames: ReadonlySet<string>
  disabledAgentNames: ReadonlySet<string>
  loadComponents?: PluginComponentsLoader
}

async function loadPluginAgentSource(
  config: OhMyOpenCodeConfig,
  loadComponents: PluginComponentsLoader,
): Promise<Record<string, unknown>> {
  const result = await loadPluginComponentsWithTimeout({
    config,
    loader: loadComponents,
    logLabel: "[opencode-v2] Claude plugin agent loading failed",
    clearCache: true,
  })
  return result.status === "ok" ? result.components.agents : {}
}

function normalizeAgentModel(agent: Record<string, unknown>): void {
  const model = agent.model
  if (!model || typeof model !== "object") return
  const ref = model as { providerID?: unknown; modelID?: unknown }
  if (typeof ref.providerID === "string" && typeof ref.modelID === "string") {
    agent.model = `${ref.providerID}/${ref.modelID}`
  }
}

function migrateAgentEntry(value: unknown): AgentConfig | undefined {
  if (!value || typeof value !== "object") return undefined
  const migrated = migrateAgentConfig(value as Record<string, unknown>)
  if (!migrated.mode) migrated.mode = "subagent"
  normalizeAgentModel(migrated)
  return migrated as AgentConfig
}

export async function resolveCustomAgents(params: ResolveCustomAgentsParams): Promise<CustomAgentMap> {
  const { config, directory } = params
  const includeClaudeAgents = config.claude_code?.agents ?? true
  const anthropicProvider = config.claude_code?.anthropic_provider
  const pluginAgents = await loadPluginAgentSource(config, params.loadComponents ?? loadAllPluginComponents)
  const sources: Array<Record<string, unknown>> = [
    pluginAgents,
    includeClaudeAgents ? loadUserAgents(anthropicProvider) : {},
    loadOpencodeGlobalAgents(),
    includeClaudeAgents ? loadProjectAgents(directory, anthropicProvider) : {},
    loadOpencodeProjectAgents(directory),
    config.agent_definitions
      ? loadAgentDefinitions(config.agent_definitions, "definition-file", anthropicProvider)
      : {},
    readOpencodeConfigAgents(directory),
  ]
  const merged: Record<string, unknown> = {}
  for (const source of sources) Object.assign(merged, source)

  const protectedFiltered = filterProtectedAgentOverrides(merged, params.protectedAgentNames)
  const result: CustomAgentMap = {}
  for (const [name, value] of Object.entries(protectedFiltered)) {
    if (params.disabledAgentNames.has(name.toLowerCase())) continue
    result[name] = migrateAgentEntry(value)
  }
  return result
}
