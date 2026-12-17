import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { clearPluginComponentsCache } from "@oh-my-opencode/claude-code-compat-core/claude-code-plugin-loader"
import type { OhMyOpenCodeConfig } from "../config"
import { createProtectedAgentNameSet } from "../plugin-handlers/agent-override-protection"
import { clearConfigLoadErrors, getConfigLoadErrors } from "../shared/config-errors"
import { resolveCustomAgents, type PluginComponentsLoader } from "./custom-agent-sources"

const ENV_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_PLUGINS_HOME",
  "CLAUDE_SETTINGS_PATH",
  "XDG_CONFIG_HOME",
  "OPENCODE_CONFIG_DIR",
] as const
let envSnapshot: Record<string, string | undefined> = {}

beforeEach(() => {
  envSnapshot = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  clearPluginComponentsCache()
  clearConfigLoadErrors()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = envSnapshot[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  clearPluginComponentsCache()
  clearConfigLoadErrors()
})

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}

function writeText(file: string, value: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, value)
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-custom-agents-"))
  const project = join(root, "project")
  const claudeDir = join(root, "claude")
  const pluginsHome = join(root, "plugins")
  const xdgConfig = join(root, "xdg")
  mkdirSync(join(project, ".claude", "agents"), { recursive: true })
  mkdirSync(join(project, ".opencode", "agents"), { recursive: true })
  mkdirSync(join(claudeDir, "agents"), { recursive: true })
  mkdirSync(join(xdgConfig, "opencode", "agents"), { recursive: true })
  mkdirSync(pluginsHome, { recursive: true })
  process.env.CLAUDE_CONFIG_DIR = claudeDir
  process.env.CLAUDE_PLUGINS_HOME = pluginsHome
  process.env.CLAUDE_SETTINGS_PATH = join(root, "settings.json")
  process.env.XDG_CONFIG_HOME = xdgConfig
  delete process.env.OPENCODE_CONFIG_DIR
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return { root, project, claudeDir, pluginsHome, xdgConfig }
}

function installPlugin(env: ReturnType<typeof createFixture>, name = "qa-plugin"): string {
  const pluginDir = join(env.pluginsHome, name)
  writeJson(join(pluginDir, ".claude-plugin", "plugin.json"), { name, version: "1.0.0" })
  mkdirSync(join(pluginDir, "agents"), { recursive: true })
  writeJson(join(env.pluginsHome, "installed_plugins.json"), [
    {
      name,
      marketplace: "local",
      scope: "user",
      version: "1.0.0",
      installPath: pluginDir,
      lastUpdated: "2026-12-17T00:00:00.000Z",
    },
  ])
  return pluginDir
}

function resolve(
  env: ReturnType<typeof createFixture>,
  config: OhMyOpenCodeConfig = {},
  options: {
    protectedNames?: string[]
    disabled?: string[]
    loadComponents?: PluginComponentsLoader
  } = {},
) {
  return resolveCustomAgents({
    config,
    directory: env.project,
    protectedAgentNames: createProtectedAgentNameSet(options.protectedNames ?? []),
    disabledAgentNames: new Set((options.disabled ?? []).map((name) => name.toLowerCase())),
    loadComponents: options.loadComponents,
  })
}

describe("OpenCode 2 custom agent sources", () => {
  test("#given Claude user and project agents #when resolving #then loads both with scope descriptions and migrated permissions", async () => {
    const env = createFixture()
    writeText(
      join(env.claudeDir, "agents", "qa-user.md"),
      "---\nname: qa-user\ndescription: QA user agent\ntools: Bash,Read\n---\nUser prompt sentinel.",
    )
    writeText(
      join(env.project, ".claude", "agents", "qa-project.md"),
      "---\nname: qa-project\ndescription: QA project agent\nmode: primary\nmodel: fixture/project-model\n---\nProject prompt sentinel.",
    )

    const result = await resolve(env)

    expect(result["qa-user"]).toMatchObject({
      description: "(user) QA user agent",
      mode: "subagent",
      prompt: "User prompt sentinel.",
      permission: { bash: "allow", read: "allow" },
    })
    expect(result["qa-user"]).not.toHaveProperty("tools")
    expect(result["qa-project"]).toMatchObject({
      description: "(project) QA project agent",
      mode: "primary",
      prompt: "Project prompt sentinel.",
      model: "fixture/project-model",
    })
  })

  test("#given claude_code.agents false #when resolving #then skips Claude agents and keeps OpenCode agents", async () => {
    const env = createFixture()
    writeText(join(env.claudeDir, "agents", "qa-user.md"), "---\nname: qa-user\ndescription: user\n---\nUser.")
    writeText(
      join(env.project, ".claude", "agents", "qa-project.md"),
      "---\nname: qa-project\ndescription: project\n---\nProject.",
    )
    writeText(
      join(env.project, ".opencode", "agents", "qa-opencode.md"),
      "---\nname: qa-opencode\ndescription: opencode\n---\nOpenCode.",
    )

    const result = await resolve(env, { claude_code: { agents: false } })

    expect(Object.keys(result)).toEqual(["qa-opencode"])
    expect(result["qa-opencode"]).toMatchObject({ description: "(opencode-project) opencode", mode: "subagent" })
  })

  test("#given anthropic_provider #when Claude agents use aliases #then maps the alias to that provider", async () => {
    const env = createFixture()
    writeText(
      join(env.claudeDir, "agents", "qa-user.md"),
      "---\nname: qa-user\ndescription: user\nmodel: sonnet\n---\nUser.",
    )
    writeText(
      join(env.project, ".claude", "agents", "qa-project.md"),
      "---\nname: qa-project\ndescription: project\nmodel: opus\n---\nProject.",
    )

    const result = await resolve(env, { claude_code: { anthropic_provider: "custom" } })

    expect(result["qa-user"]?.model).toBe("custom/claude-sonnet-5-5")
    expect(result["qa-project"]?.model).toBe("custom/claude-opus-5-5")
  })

  test("#given OpenCode global and project agents #when resolving #then loads both and project overrides global", async () => {
    const env = createFixture()
    writeText(
      join(env.xdgConfig, "opencode", "agents", "qa-global.md"),
      "---\nname: qa-global\ndescription: global\n---\nGlobal.",
    )
    writeText(
      join(env.project, ".opencode", "agents", "qa-project.md"),
      "---\nname: qa-project\ndescription: project\n---\nProject.",
    )
    writeText(
      join(env.xdgConfig, "opencode", "agents", "shared-name.md"),
      "---\nname: shared-name\ndescription: global\n---\nFrom global.",
    )
    writeText(
      join(env.project, ".opencode", "agents", "shared-name.md"),
      "---\nname: shared-name\ndescription: project\n---\nFrom project.",
    )

    const result = await resolve(env)

    expect(result["qa-global"]).toMatchObject({ description: "(opencode) global", prompt: "Global." })
    expect(result["qa-project"]).toMatchObject({ description: "(opencode-project) project", prompt: "Project." })
    expect(result["shared-name"]?.prompt).toBe("From project.")
  })

  test("#given agent_definitions markdown and JSON #when resolving #then loads definitions and overrides project agents", async () => {
    const env = createFixture()
    const markdownPath = join(env.root, "defs", "qa-def-md.md")
    const jsonPath = join(env.root, "defs", "qa-def-json.json")
    writeText(
      markdownPath,
      "---\nname: qa-def-md\ndescription: Definition markdown\nmodel: opus\ntools: read\n---\nDefinition markdown prompt.",
    )
    writeJson(jsonPath, {
      name: "qa-def-json",
      description: "Definition JSON",
      prompt: "Definition JSON prompt.",
      model: "fixture/json-model",
      mode: "primary",
      tools: ["read"],
    })
    writeText(
      join(env.project, ".opencode", "agents", "qa-shared.md"),
      "---\nname: qa-shared\ndescription: project\n---\nFrom project.",
    )
    writeText(
      join(env.root, "defs", "qa-shared.md"),
      "---\nname: qa-shared\ndescription: definition\n---\nFrom definition.",
    )

    const result = await resolve(env, {
      agent_definitions: [markdownPath, jsonPath, join(env.root, "defs", "qa-shared.md")],
      claude_code: { anthropic_provider: "custom" },
    })

    expect(result["qa-def-md"]).toMatchObject({
      description: "(definition-file) Definition markdown",
      prompt: "Definition markdown prompt.",
      model: "custom/claude-opus-5-5",
      mode: "subagent",
      permission: { read: "allow" },
    })
    expect(result["qa-def-json"]).toMatchObject({
      description: "(definition-file) Definition JSON",
      prompt: "Definition JSON prompt.",
      model: "fixture/json-model",
      mode: "primary",
    })
    expect(result["qa-shared"]?.prompt).toBe("From definition.")
  })

  test("#given OpenCode config inline agents #when resolving #then loads inline and config definition agents over other sources", async () => {
    const env = createFixture()
    writeText(
      join(env.project, ".opencode", "agents", "shared-name.md"),
      "---\nname: shared-name\ndescription: project\n---\nFrom project.",
    )
    writeText(
      join(env.project, ".opencode", "defs", "from-config.md"),
      "---\nname: qa-config-def\ndescription: Config definition\n---\nFrom config definition.",
    )
    writeJson(join(env.project, ".opencode", "opencode.json"), {
      agent: {
        "qa-inline": {
          description: "QA inline",
          prompt: "Inline prompt.",
          model: "fixture/inline-model",
          mode: "primary",
          tools: "read",
        },
        "shared-name": { description: "Config inline", prompt: "From config.", model: "fixture/worker" },
      },
      agent_definitions: ["./defs/from-config.md"],
    })

    const result = await resolve(env)

    expect(result["qa-inline"]).toMatchObject({
      description: "(opencode-config) QA inline",
      mode: "primary",
      prompt: "Inline prompt.",
      model: "fixture/inline-model",
      permission: { read: "allow" },
    })
    expect(result["qa-config-def"]).toMatchObject({
      description: "(opencode-config) Config definition",
      prompt: "From config definition.",
      mode: "subagent",
    })
    expect(result["shared-name"]?.prompt).toBe("From config.")
  })

  test("#given every source defines the same name #when resolving step by step #then later sources override earlier ones in V1 order", async () => {
    const env = createFixture()
    const defPath = join(env.root, "defs", "shared-name.md")
    const loadComponents: PluginComponentsLoader = async () => ({
      agents: { "shared-name": { description: "plugin", prompt: "from-plugin", mode: "subagent" } },
    })
    const result = async (config: OhMyOpenCodeConfig = {}) =>
      (await resolve(env, config, { loadComponents }))["shared-name"]?.prompt

    expect(await result()).toBe("from-plugin")

    writeText(
      join(env.claudeDir, "agents", "shared-name.md"),
      "---\nname: shared-name\ndescription: user\n---\nfrom-user",
    )
    expect(await result()).toBe("from-user")

    writeText(
      join(env.xdgConfig, "opencode", "agents", "shared-name.md"),
      "---\nname: shared-name\ndescription: global\n---\nfrom-opencode-global",
    )
    expect(await result()).toBe("from-opencode-global")

    writeText(
      join(env.project, ".claude", "agents", "shared-name.md"),
      "---\nname: shared-name\ndescription: project\n---\nfrom-project",
    )
    expect(await result()).toBe("from-project")

    writeText(
      join(env.project, ".opencode", "agents", "shared-name.md"),
      "---\nname: shared-name\ndescription: opencode-project\n---\nfrom-opencode-project",
    )
    expect(await result()).toBe("from-opencode-project")

    writeText(defPath, "---\nname: shared-name\ndescription: definition\n---\nfrom-definition")
    const withDefinitions = { agent_definitions: [defPath] }
    expect(await result(withDefinitions)).toBe("from-definition")

    writeJson(join(env.project, ".opencode", "opencode.json"), {
      agent: { "shared-name": { description: "config", prompt: "from-opencode-config" } },
    })
    expect(await result(withDefinitions)).toBe("from-opencode-config")
  })

  test("#given custom agents collide with protected builtins #when resolving #then filters exact, case, alias, underscore and suffix variants", async () => {
    const env = createFixture()
    for (const name of [
      "oracle",
      "SiSyPhUs",
      "multimodal_looker",
      "Sisyphus - Ultraworker",
      "sisyphus_junior",
      "custom-oracle",
    ]) {
      writeText(
        join(env.claudeDir, "agents", `${name}.md`),
        `---\nname: "${name}"\ndescription: custom\n---\nCustom ${name}.`,
      )
    }

    const result = await resolve(
      env,
      {},
      { protectedNames: ["sisyphus", "oracle", "multimodal-looker", "sisyphus-junior"] },
    )

    expect(Object.keys(result)).toEqual(["custom-oracle"])
  })

  test("#given disabled_agents #when resolving #then filters custom agents case-insensitively", async () => {
    const env = createFixture()
    writeText(
      join(env.claudeDir, "agents", "disabled-agent.md"),
      "---\nname: disabled-agent\ndescription: disabled\n---\nDisabled.",
    )
    writeText(
      join(env.project, ".opencode", "agents", "Disabled-Agent.md"),
      "---\nname: Disabled-Agent\ndescription: disabled\n---\nDisabled.",
    )
    writeText(
      join(env.project, ".opencode", "agents", "keep-agent.md"),
      "---\nname: keep-agent\ndescription: keep\n---\nKeep.",
    )

    const result = await resolve(env, {}, { disabled: ["DISABLED-AGENT"] })

    expect(Object.keys(result)).toEqual(["keep-agent"])
  })

  test("#given plugin agents with legacy fields #when resolving #then migrates tools/permissions, mode and model object", async () => {
    const env = createFixture()
    const loadComponents: PluginComponentsLoader = async () => ({
      agents: {
        "plugin:tools": { description: "tools", prompt: "Tools.", tools: { bash: false, read: true } },
        "plugin:permission": {
          description: "permission",
          prompt: "Permission.",
          mode: "primary",
          permission: { delegate_task: "deny", read: "ask" },
        },
        "plugin:model": { description: "model", prompt: "Model.", model: { providerID: "fixture", modelID: "worker" } },
      },
    })

    const result = await resolve(env, {}, { loadComponents })

    expect(result["plugin:tools"]).toMatchObject({
      mode: "subagent",
      permission: { bash: "deny", read: "allow" },
    })
    expect(result["plugin:tools"]).not.toHaveProperty("tools")
    expect(result["plugin:permission"]).toMatchObject({
      mode: "primary",
      permission: { task: "deny", read: "ask" },
    })
    expect(result["plugin:permission"]?.permission).not.toHaveProperty("delegate_task")
    expect(result["plugin:model"]?.model).toBe("fixture/worker")
  })

  test("#given an installed plugin agent #when resolving #then loads it with provider mapping and migrated tools", async () => {
    const env = createFixture()
    const pluginDir = installPlugin(env)
    writeText(
      join(pluginDir, "agents", "worker.md"),
      "---\ndescription: Plugin worker\nmodel: opus\ntools: Read\n---\nPlugin worker prompt.",
    )

    const result = await resolve(env, { claude_code: { anthropic_provider: "custom" } })

    expect(result["qa-plugin:worker"]).toMatchObject({
      description: "(plugin: qa-plugin) Plugin worker",
      mode: "subagent",
      prompt: "Plugin worker prompt.",
      model: "custom/claude-opus-5-5",
      permission: { read: "allow" },
    })
  })

  test("#given an installed plugin agent changes #when resolving again #then the fresh plugin agent loads", async () => {
    const env = createFixture()
    const pluginDir = installPlugin(env)
    const agentFile = join(pluginDir, "agents", "worker.md")
    writeText(agentFile, "---\ndescription: First\n---\nFIRST_PROMPT")
    expect((await resolve(env))["qa-plugin:worker"]?.prompt).toBe("FIRST_PROMPT")

    writeText(agentFile, "---\ndescription: Second\n---\nSECOND_PROMPT")
    expect((await resolve(env))["qa-plugin:worker"]?.prompt).toBe("SECOND_PROMPT")
  })

  test("#given claude_code.plugins false #when resolving #then does not call the plugin loader", async () => {
    const env = createFixture()
    let calls = 0
    const loadComponents: PluginComponentsLoader = async () => {
      calls += 1
      return { agents: { "plugin:should-not-load": { description: "nope", prompt: "Nope." } } }
    }

    const result = await resolve(env, { claude_code: { plugins: false } }, { loadComponents })

    expect(calls).toBe(0)
    expect(result).toEqual({})
  })

  test("#given plugins_override and anthropic_provider #when resolving #then passes both to the plugin loader", async () => {
    const env = createFixture()
    let received: unknown
    const loadComponents: PluginComponentsLoader = async (options) => {
      received = options
      return { agents: {} }
    }

    await resolve(
      env,
      { claude_code: { anthropic_provider: "custom", plugins_override: { "qa-plugin@local": false } } },
      { loadComponents },
    )

    expect(received).toEqual({
      enabledPluginsOverride: { "qa-plugin@local": false },
      anthropicProvider: "custom",
    })
  })

  test("#given plugins_override disables an installed plugin #when resolving #then its agents are absent", async () => {
    const env = createFixture()
    const pluginDir = installPlugin(env)
    writeText(join(pluginDir, "agents", "worker.md"), "---\ndescription: Plugin worker\n---\nPlugin worker prompt.")

    expect(
      (await resolve(env, { claude_code: { plugins_override: { "qa-plugin@local": false } } }))["qa-plugin:worker"],
    ).toBeUndefined()
    expect(
      (await resolve(env, { claude_code: { plugins_override: { "qa-plugin@local": true } } }))["qa-plugin:worker"],
    ).toBeDefined()
  })

  test("#given plugin loading times out #when resolving #then returns no plugin agents and records the load error", async () => {
    const env = createFixture()
    const loadComponents: PluginComponentsLoader = () => new Promise(() => {})

    const result = await resolve(env, { experimental: { plugin_load_timeout_ms: 10 } }, { loadComponents })

    expect(result).toEqual({})
    expect(getConfigLoadErrors()).toContainEqual({
      path: "plugin-loading",
      error: "Plugin loading timed out after 10ms",
    })
  })

  test("#given plugin loading rejects #when resolving #then returns no plugin agents and records the load error", async () => {
    const env = createFixture()
    const loadComponents: PluginComponentsLoader = async () => {
      throw new Error("plugin loader exploded")
    }

    const result = await resolve(env, {}, { loadComponents })

    expect(result).toEqual({})
    expect(getConfigLoadErrors()).toContainEqual({ path: "plugin-loading", error: "plugin loader exploded" })
  })
})
