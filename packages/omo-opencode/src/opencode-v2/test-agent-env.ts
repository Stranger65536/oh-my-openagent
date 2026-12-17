import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { clearPluginComponentsCache } from "@oh-my-opencode/claude-code-compat-core/claude-code-plugin-loader"
import { clearConfigLoadErrors } from "../shared/config-errors"

const ENV_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_PLUGINS_HOME",
  "CLAUDE_SETTINGS_PATH",
  "XDG_CONFIG_HOME",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_DISABLE_CLAUDE_CODE",
  "OPENCODE_DISABLE_CLAUDE_CODE_PLUGINS",
] as const

type EnvValues = Partial<Record<(typeof ENV_KEYS)[number], string>>
type IsolationContext = { readonly root: string; readonly values: EnvValues }

export type AgentDiscoveryEnv = {
  readonly root: string
  readonly claudeDir: string
  readonly pluginsHome: string
  readonly xdgConfig: string
  readonly cleanup: () => void
}

const activeContexts: IsolationContext[] = []
let baseline: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> | undefined

function applyActiveEnvironment(): void {
  if (activeContexts.length === 0) {
    if (baseline) {
      for (const key of ENV_KEYS) {
        const value = baseline[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  } else {
    const values = activeContexts.at(-1)?.values ?? {}
    for (const key of ENV_KEYS) {
      const value = values[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  clearPluginComponentsCache()
  clearConfigLoadErrors()
}

export function isolateAgentDiscoveryEnv(): AgentDiscoveryEnv {
  if (activeContexts.length === 0) {
    baseline = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  }
  const root = mkdtempSync(join(tmpdir(), "omo-v2-agent-env-"))
  const claudeDir = join(root, "claude")
  const pluginsHome = join(root, "plugins")
  const xdgConfig = join(root, "xdg")
  mkdirSync(join(claudeDir, "agents"), { recursive: true })
  mkdirSync(pluginsHome, { recursive: true })
  mkdirSync(join(xdgConfig, "opencode", "agents"), { recursive: true })
  const context: IsolationContext = {
    root,
    values: {
      CLAUDE_CONFIG_DIR: claudeDir,
      CLAUDE_PLUGINS_HOME: pluginsHome,
      CLAUDE_SETTINGS_PATH: join(root, "settings.json"),
      XDG_CONFIG_HOME: xdgConfig,
    },
  }
  activeContexts.push(context)
  applyActiveEnvironment()
  let active = true
  const cleanup = () => {
    if (!active) return
    active = false
    const index = activeContexts.indexOf(context)
    if (index !== -1) activeContexts.splice(index, 1)
    applyActiveEnvironment()
    rmSync(root, { recursive: true, force: true })
  }
  return { root, claudeDir, pluginsHome, xdgConfig, cleanup }
}
