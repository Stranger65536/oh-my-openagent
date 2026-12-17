import { expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { getAllowedMcpEnvVars, resetAdditionalAllowedMcpEnvVars } from "../features/claude-code-mcp-loader"
import { createLspMcpConfig } from "../mcp/lsp"
import { clearConfigLoadErrors, getConfigLoadErrors } from "../shared/config-errors"
import { registerMcpDefaults, toHostMcpConfig } from "./mcp-defaults"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

function setEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value))
}

function emptyPluginResult() {
  return { commands: {}, skills: {}, agents: {}, mcpServers: {}, hooksConfigs: [], plugins: [], errors: [] }
}

function fixture({
  native,
  options = { experimentalV2: true },
}: {
  native?: Parameters<typeof createMcpTestHost>[0]
  options?: Plugin.Context["options"]
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-mcp-"))
  const directory = join(root, "project")
  const home = join(root, "home")
  const configDir = join(directory, ".omo")
  const configFile = join(configDir, "omo.json")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(home, { recursive: true })
  onTestFinished(() => {
    resetAdditionalAllowedMcpEnvVars()
    rmSync(root, { recursive: true, force: true })
  })

  const host = createMcpTestHost(native)
  const context = {
    app: { version: "2.5.1" },
    options,
    location: { directory },
    mcp: host.mcp,
    tool: createToolHookTestHost().tool,
    session: createSessionHookTestHost().session,
    agent: {
      async transform() {
        return { async dispose() {} }
      },
    },
    model: {
      async list() {
        return { data: [] }
      },
      async default() {
        return { data: undefined }
      },
    },
    event: {
      async *subscribe() {
        yield* []
      },
    },
  } as Plugin.Context
  const installedPlugins: Array<Record<string, unknown>> = []

  return {
    ...host,
    directory,
    home,
    write(config: unknown = {}) {
      writeFileSync(configFile, JSON.stringify({ "[opencode]": config }))
    },
    writeUser(config: unknown = {}) {
      writeJson(join(home, ".omo/omo.json"), { "[opencode]": config })
    },
    writeProject(relative: string, content: unknown) {
      writeJson(join(directory, relative), content)
    },
    writeHome(relative: string, content: unknown) {
      writeJson(join(home, relative), content)
    },
    writeClaudeSettings(settings: unknown) {
      writeJson(join(home, ".claude", "settings.json"), settings)
    },
    installPlugin(
      options: {
        name?: string
        marketplace?: string
        scope?: "user" | "project" | "local"
        projectPath?: string
        mcpServers?: Record<string, unknown>
      } = {},
    ) {
      const name = options.name ?? "qa-plugin"
      const marketplace = options.marketplace ?? "local"
      const installPath = join(home, ".claude", "plugins", name)
      writeJson(join(installPath, ".claude-plugin", "plugin.json"), { name, version: "1.0.0" })
      writeJson(join(installPath, ".mcp.json"), { mcpServers: options.mcpServers ?? {} })
      installedPlugins.push({
        name,
        marketplace,
        scope: options.scope ?? "user",
        version: "1.0.0",
        installPath,
        lastUpdated: "2026-12-17T00:00:00.000Z",
        ...(options.projectPath === undefined ? {} : { projectPath: options.projectPath }),
      })
      writeJson(join(home, ".claude", "plugins", "installed_plugins.json"), installedPlugins)
      return {
        installPath,
        writeMcp(mcpServers: Record<string, unknown>) {
          writeJson(join(installPath, ".mcp.json"), { mcpServers })
        },
      }
    },
    async setup() {
      const saved = {
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
        CLAUDE_PLUGINS_HOME: process.env.CLAUDE_PLUGINS_HOME,
        CLAUDE_SETTINGS_PATH: process.env.CLAUDE_SETTINGS_PATH,
        OPENCODE_DISABLE_CLAUDE_CODE: process.env.OPENCODE_DISABLE_CLAUDE_CODE,
        OPENCODE_DISABLE_CLAUDE_CODE_PLUGINS: process.env.OPENCODE_DISABLE_CLAUDE_CODE_PLUGINS,
      }
      process.env.HOME = home
      process.env.USERPROFILE = home
      delete process.env.CLAUDE_CONFIG_DIR
      delete process.env.CLAUDE_PLUGINS_HOME
      delete process.env.CLAUDE_SETTINGS_PATH
      delete process.env.OPENCODE_DISABLE_CLAUDE_CODE
      delete process.env.OPENCODE_DISABLE_CLAUDE_CODE_PLUGINS
      let cleanup: Awaited<ReturnType<typeof opencodeV2Server.setup>>
      try {
        cleanup = await opencodeV2Server.setup(context)
      } finally {
        setEnv("HOME", saved.HOME)
        setEnv("USERPROFILE", saved.USERPROFILE)
        setEnv("CLAUDE_CONFIG_DIR", saved.CLAUDE_CONFIG_DIR)
        setEnv("CLAUDE_PLUGINS_HOME", saved.CLAUDE_PLUGINS_HOME)
        setEnv("CLAUDE_SETTINGS_PATH", saved.CLAUDE_SETTINGS_PATH)
        setEnv("OPENCODE_DISABLE_CLAUDE_CODE", saved.OPENCODE_DISABLE_CLAUDE_CODE)
        setEnv("OPENCODE_DISABLE_CLAUDE_CODE_PLUGINS", saved.OPENCODE_DISABLE_CLAUDE_CODE_PLUGINS)
      }
      let dispose = cleanup
      const stop = async () => {
        const active = dispose
        dispose = undefined
        await active?.()
      }
      onTestFinished(stop)
      return stop
    },
  }
}

const nativeEnabled = {
  type: "remote",
  url: "http://127.0.0.1:1001/native",
  oauth: false,
  disabled: false,
  headers: { "x-source": "native" },
} as const
const nativeDisabled = { type: "local", command: ["fixture", "mcp"], disabled: true } as const
const companion = { type: "remote", url: "http://127.0.0.1:1002/companion", disabled: false } as const
const nativeLsp = { type: "local", command: ["native-lsp", "mcp"], disabled: false } as const
const allBuiltins = ["websearch", "context7", "grep_app", "lsp"]

test("adds missing built-in defaults while native rows win, including local lsp", async () => {
  // given
  const host = fixture({ native: { websearch: nativeEnabled, context7: nativeDisabled } })
  host.write()

  // when
  const stop = await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    websearch: nativeEnabled,
    context7: nativeDisabled,
    grep_app: { type: "remote", url: "https://mcp.grep.app", disabled: false, oauth: false },
    lsp: toHostMcpConfig(createLspMcpConfig({ cwd: host.directory })),
  })
  await stop()
  expect(host.snapshot()).toEqual({ websearch: nativeEnabled, context7: nativeDisabled })
})

test.each([true, false])(
  "keeps a companion in either order during preview reload (companion first: %s)",
  async (first) => {
    // given
    const host = fixture({ native: { websearch: nativeEnabled, context7: nativeDisabled } })
    const otherLocation = fixture()
    const addCompanion = () => host.mcp.transform((editor) => editor.set("context7", companion))
    if (first) await addCompanion()
    host.write()
    otherLocation.write()

    // when
    const stop = await host.setup()
    if (!first) await addCompanion()
    await otherLocation.setup()

    // then
    expect(host.snapshot()).toMatchObject({
      websearch: nativeEnabled,
      context7: companion,
      grep_app: { type: "remote" },
    })
    expect(otherLocation.snapshot().context7).toMatchObject({ type: "remote", url: "https://mcp.context7.com/mcp" })

    await stop()
    expect(host.snapshot()).toEqual({ websearch: nativeEnabled, context7: companion })
    host.write({ disabled_mcps: ["websearch", "grep_app", "lsp"] })
    await host.setup()
    expect(host.snapshot()).toEqual({ context7: companion })
    expect(otherLocation.snapshot().grep_app).toMatchObject({ type: "remote", url: "https://mcp.grep.app" })
  },
)

test.each([
  { label: "preview off", options: { experimentalV2: false }, config: {} },
  { label: "preview unset", options: {}, config: {} },
  { label: "invalid OmO config", options: { experimentalV2: true }, config: { disabled_mcps: "websearch" } },
])("leaves only native rows with $label", async ({ options, config }) => {
  // given
  const host = fixture({ options, native: { websearch: nativeEnabled } })
  host.writeProject(".mcp.json", { mcpServers: { imported: { command: "fixture-imported" } } })
  host.write(config)

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual({ websearch: nativeEnabled })
})

test.each([
  { label: "Exa needs no key", provider: "exa", key: undefined, url: "https://mcp.exa.ai/mcp?tools=web_search_exa" },
  {
    label: "Exa forwards an optional key",
    provider: "exa",
    key: "synthetic-exa-key",
    url: "https://mcp.exa.ai/mcp?tools=web_search_exa",
  },
  { label: "Tavily is skipped without a key", provider: "tavily", key: undefined, url: undefined },
  {
    label: "Tavily uses its required key",
    provider: "tavily",
    key: "synthetic-tavily-key",
    url: "https://mcp.tavily.com/mcp/",
  },
])("builds websearch with V1 provider settings: $label", async ({ provider, key, url }) => {
  // given
  const env = provider === "exa" ? "EXA_API_KEY" : "TAVILY_API_KEY"
  if (key === undefined) delete process.env[env]
  else process.env[env] = key
  const host = fixture()
  host.write({ websearch: { provider }, disabled_mcps: ["context7", "grep_app", "lsp"] })

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual(
    url === undefined
      ? {}
      : {
          websearch: {
            type: "remote",
            url,
            disabled: false,
            oauth: false,
            ...(key === undefined ? {} : { headers: { Authorization: `Bearer ${key}` } }),
          },
        },
  )
})

test("imports Claude .mcp.json local and remote servers with allowlisted env expansion", async () => {
  // given
  process.env.CUSTOM_TOKEN = "expanded-token"
  process.env.OTHER_TOKEN = "other-secret"
  const host = fixture()
  host.writeProject(".mcp.json", {
    mcpServers: {
      localSrv: {
        type: "stdio",
        command: "fixture-mcp",
        args: ["--flag"],
        env: { ALLOWED: "${CUSTOM_TOKEN}", BLOCKED: "${OTHER_TOKEN:-fallback}" },
      },
      remoteSrv: {
        type: "http",
        url: "http://127.0.0.1:9/mcp?key=${CUSTOM_TOKEN}",
        headers: { Authorization: "Bearer ${CUSTOM_TOKEN}" },
        oauth: { clientId: "client-1", scopes: ["read", "write"] },
      },
    },
  })
  host.writeUser({ disabled_mcps: allBuiltins, mcp_env_allowlist: ["CUSTOM_TOKEN"] })

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    localSrv: {
      type: "local",
      command: ["fixture-mcp", "--flag"],
      disabled: false,
      environment: { ALLOWED: "expanded-token", BLOCKED: "fallback" },
    },
    remoteSrv: {
      type: "remote",
      url: "http://127.0.0.1:9/mcp?key=expanded-token",
      disabled: false,
      headers: { Authorization: "Bearer expanded-token" },
      oauth: { client_id: "client-1", scope: "read write" },
    },
  })
})

test("resets the MCP env allowlist when the preview cleans up", async () => {
  // given
  process.env.CUSTOM_TOKEN = "expanded-token"
  const host = fixture()
  host.writeProject(".mcp.json", {
    mcpServers: { localSrv: { command: "fixture-mcp", env: { TOKEN: "${CUSTOM_TOKEN}" } } },
  })
  host.writeUser({ disabled_mcps: allBuiltins, mcp_env_allowlist: ["CUSTOM_TOKEN"] })
  const stop = await host.setup()
  expect(host.snapshot().localSrv).toMatchObject({ environment: { TOKEN: "expanded-token" } })

  // when
  await stop()
  host.writeUser({ disabled_mcps: allBuiltins })
  await host.setup()

  // then
  expect(host.snapshot().localSrv).toMatchObject({ environment: { TOKEN: "" } })
})

test("skips Claude .mcp.json import when claude_code.mcp is false while keeping builtins", async () => {
  // given
  const host = fixture()
  host.writeProject(".mcp.json", { mcpServers: { imported: { command: "fixture-imported" } } })
  host.write({ claude_code: { mcp: false }, disabled_mcps: ["websearch", "lsp"] })

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    context7: { type: "remote", url: "https://mcp.context7.com/mcp", disabled: false, oauth: false },
    grep_app: { type: "remote", url: "https://mcp.grep.app", disabled: false, oauth: false },
  })
})

test("applies Claude .mcp.json scope precedence and disabled entries", async () => {
  // given
  const host = fixture()
  host.writeHome(".claude.json", {
    mcpServers: {
      shared: { command: "user-legacy" },
      userOnly: { command: "user-only" },
    },
  })
  host.writeHome(".claude/.mcp.json", { mcpServers: { shared: { command: "user-claude" } } })
  host.writeProject(".mcp.json", {
    mcpServers: {
      shared: { command: "project" },
      projectOnly: { command: "project-only" },
    },
  })
  host.writeProject(".claude/.mcp.json", {
    mcpServers: {
      shared: { command: "local" },
      projectOnly: { command: "project-only", disabled: true },
    },
  })
  host.write({ disabled_mcps: allBuiltins })

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    shared: { type: "local", command: ["local"], disabled: false },
    userOnly: { type: "local", command: ["user-only"], disabled: false },
  })
})

test("lets .mcp.json override builtins while host-native rows win over both", async () => {
  // given
  const host = fixture({ native: { context7: nativeEnabled } })
  host.writeProject(".mcp.json", {
    mcpServers: {
      context7: { type: "http", url: "http://127.0.0.1:9/claude-context7" },
      grep_app: { type: "http", url: "http://127.0.0.1:9/claude-grep" },
    },
  })
  host.write({ disabled_mcps: ["websearch", "lsp"] })

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    context7: nativeEnabled,
    grep_app: { type: "remote", url: "http://127.0.0.1:9/claude-grep", disabled: false },
  })
})

test("hard-removes disabled_mcps names from native and imported rows", async () => {
  // given
  const host = fixture({
    native: {
      websearch: nativeEnabled,
      context7: nativeDisabled,
      customNative: companion,
      lsp: nativeLsp,
    },
  })
  host.writeProject(".mcp.json", {
    mcpServers: {
      removedClaude: { command: "fixture-removed" },
      keptClaude: { command: "fixture-kept" },
    },
  })
  host.write({ disabled_mcps: ["websearch", "customNative", "lsp", "removedClaude", "grep_app"] })

  // when
  const stop = await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    context7: nativeDisabled,
    keptClaude: { type: "local", command: ["fixture-kept"], disabled: false },
  })
  await stop()
  expect(host.snapshot()).toEqual({
    websearch: nativeEnabled,
    context7: nativeDisabled,
    customNative: companion,
    lsp: nativeLsp,
  })
})

test("registers built-in local lsp with resolved cwd and environment paths", async () => {
  // given
  const host = fixture()
  host.write({ disabled_mcps: ["websearch", "context7", "grep_app"] })

  // when
  await host.setup()

  // then
  const expectedLegacy = createLspMcpConfig({ cwd: host.directory })
  expect(host.snapshot()).toEqual({ lsp: toHostMcpConfig(expectedLegacy) })
  const lsp = host.snapshot().lsp
  expect(lsp).toMatchObject({
    type: "local",
    command: expectedLegacy.command,
    disabled: !expectedLegacy.enabled,
    cwd: host.directory,
  })
  if (lsp.type !== "local") throw new Error("expected local lsp config")
  expect(lsp.environment?.LSP_TOOLS_MCP_CWD).toBe(host.directory)
  const projectConfigs = lsp.environment?.LSP_TOOLS_MCP_PROJECT_CONFIG?.split(delimiter) ?? []
  expect(projectConfigs).toEqual([
    resolve(host.directory, ".opencode/lsp.json"),
    resolve(host.directory, ".omo/lsp.json"),
    resolve(host.directory, ".omo/lsp-client.json"),
  ])
})

test("keeps host-native lsp instead of adding builtin and removes it when disabled", async () => {
  // given
  const host = fixture({ native: { lsp: nativeLsp } })
  host.write({ disabled_mcps: ["websearch", "context7", "grep_app"] })

  // when
  const stop = await host.setup()

  // then
  expect(host.snapshot()).toEqual({ lsp: nativeLsp })
  await stop()
  host.write({ disabled_mcps: ["websearch", "context7", "grep_app", "lsp"] })
  await host.setup()
  expect(host.snapshot()).toEqual({})
})

test("converts V1 local and remote MCP shapes to host config", () => {
  // given
  const local = {
    type: "local" as const,
    command: ["node", "/opt/lsp/cli.js", "mcp"],
    enabled: true,
    cwd: "/workspace/project",
    environment: { LSP_TOOLS_MCP_CWD: "/workspace/project" },
  }
  const disabledLocal = { type: "local" as const, command: ["fixture"], enabled: false }
  const remote = {
    type: "remote" as const,
    url: "http://127.0.0.1:9/mcp",
    enabled: true,
    headers: { "x-test": "yes" },
    oauth: false as const,
  }
  const disabledRemote = {
    type: "remote" as const,
    url: "http://127.0.0.1:9/mcp",
    enabled: false,
    oauth: { clientId: "client-1", scopes: ["read", "write"] },
  }

  // when
  const hostLocal = toHostMcpConfig(local)
  const hostDisabledLocal = toHostMcpConfig(disabledLocal)
  const hostRemote = toHostMcpConfig(remote)
  const hostDisabledRemote = toHostMcpConfig(disabledRemote)

  // then
  expect(hostLocal).toEqual({
    type: "local",
    command: ["node", "/opt/lsp/cli.js", "mcp"],
    disabled: false,
    cwd: "/workspace/project",
    environment: { LSP_TOOLS_MCP_CWD: "/workspace/project" },
  })
  expect(hostLocal.type === "local" && hostLocal.command).not.toBe(local.command)
  expect(hostDisabledLocal).toEqual({ type: "local", command: ["fixture"], disabled: true })
  expect(hostRemote).toEqual({
    type: "remote",
    url: "http://127.0.0.1:9/mcp",
    disabled: false,
    headers: { "x-test": "yes" },
    oauth: false,
  })
  expect(hostDisabledRemote).toEqual({
    type: "remote",
    url: "http://127.0.0.1:9/mcp",
    disabled: true,
    oauth: { client_id: "client-1", scope: "read write" },
  })
})

test("#given two active registrations #when either one cleans up #then the process allowlist restores the survivor", async () => {
  // given
  const hostA = createMcpTestHost()
  const hostB = createMcpTestHost()
  const deps = {
    createBuiltinMcps: () => ({}),
    loadMcpConfigs: async () => ({ servers: {}, loadedServers: [] }),
    loadPluginComponents: async () => emptyPluginResult(),
  }
  const ctxA = { mcp: hostA.mcp, location: { directory: "/a" } } as Pick<Plugin.Context, "mcp" | "location">
  const ctxB = { mcp: hostB.mcp, location: { directory: "/b" } } as Pick<Plugin.Context, "mcp" | "location">
  const cleanupA = await registerMcpDefaults(ctxA, { mcp_env_allowlist: ["A_TOKEN"] }, deps)
  const cleanupB = await registerMcpDefaults(ctxB, { mcp_env_allowlist: ["B_TOKEN"] }, deps)

  // when the newest registration releases first
  await cleanupB?.()

  // then the surviving registration's allowlist is restored
  expect(getAllowedMcpEnvVars().has("A_TOKEN")).toBe(true)
  expect(getAllowedMcpEnvVars().has("B_TOKEN")).toBe(false)
  await cleanupA?.()
  expect(getAllowedMcpEnvVars().has("A_TOKEN")).toBe(false)
})

test("#given a surviving registration #when another setup fails in a loader or transform #then its allowlist is restored", async () => {
  // given
  const hostA = createMcpTestHost()
  const deps = {
    createBuiltinMcps: () => ({}),
    loadMcpConfigs: async () => ({ servers: {}, loadedServers: [] }),
    loadPluginComponents: async () => emptyPluginResult(),
  }
  const ctxA = { mcp: hostA.mcp, location: { directory: "/a" } } as Pick<Plugin.Context, "mcp" | "location">
  const cleanupA = await registerMcpDefaults(ctxA, { mcp_env_allowlist: ["A_TOKEN"] }, deps)
  const ctxLoaderFail = { mcp: createMcpTestHost().mcp, location: { directory: "/b" } } as Pick<
    Plugin.Context,
    "mcp" | "location"
  >
  const ctxTransformFail = {
    mcp: {
      transform: async () => {
        throw new Error("transform boom")
      },
    },
    location: { directory: "/c" },
  } as unknown as Pick<Plugin.Context, "mcp" | "location">

  // when
  await expect(
    registerMcpDefaults(
      ctxLoaderFail,
      { mcp_env_allowlist: ["B_TOKEN"] },
      {
        ...deps,
        loadMcpConfigs: async () => {
          throw new Error("loader boom")
        },
      },
    ),
  ).rejects.toThrow("loader boom")
  expect(getAllowedMcpEnvVars().has("A_TOKEN")).toBe(true)
  expect(getAllowedMcpEnvVars().has("B_TOKEN")).toBe(false)
  await expect(registerMcpDefaults(ctxTransformFail, { mcp_env_allowlist: ["C_TOKEN"] }, deps)).rejects.toThrow(
    "transform boom",
  )

  // then
  expect(getAllowedMcpEnvVars().has("A_TOKEN")).toBe(true)
  expect(getAllowedMcpEnvVars().has("C_TOKEN")).toBe(false)
  await cleanupA?.()
  expect(getAllowedMcpEnvVars().has("A_TOKEN")).toBe(false)
})

test("#given a non-local workspace #when registered #then no MCP transform or loader runs", async () => {
  // given
  const host = createMcpTestHost({ nativeEnabled })
  const ctx = {
    mcp: host.mcp,
    location: { directory: "/workspace/project", workspaceID: "wrk_fixture" },
  } as Pick<Plugin.Context, "mcp" | "location">
  let called = false

  // when
  const cleanup = await registerMcpDefaults(
    ctx,
    { disabled_mcps: ["grep_app"], mcp_env_allowlist: ["CUSTOM"] },
    {
      createBuiltinMcps: () => {
        called = true
        return {}
      },
      loadMcpConfigs: async () => {
        called = true
        return { servers: {}, loadedServers: [] }
      },
      loadPluginComponents: async () => {
        called = true
        return emptyPluginResult()
      },
    },
  )

  // then
  expect(cleanup).toBeUndefined()
  expect(called).toBe(false)
  expect(host.snapshot()).toEqual({ nativeEnabled })
})

test("passes workspace cwd and disabled list to loaders and registers injected rows", async () => {
  // given
  const host = createMcpTestHost({ websearch: nativeEnabled })
  let builtinCall: { disabled: string[] | undefined; options: unknown } | undefined
  let loaderCall: { disabled: string[] | undefined; options: unknown } | undefined
  let pluginOptions: unknown
  const ctx = {
    mcp: host.mcp,
    location: { directory: "/workspace/project" },
  } as Pick<Plugin.Context, "mcp" | "location">
  const config = { disabled_mcps: ["grep_app"], mcp_env_allowlist: ["CUSTOM"] }

  // when
  const cleanup = await registerMcpDefaults(ctx, config, {
    createBuiltinMcps: (disabled = [], _config, options) => {
      builtinCall = { disabled, options }
      return {
        lsp: {
          type: "local" as const,
          command: ["node", "/opt/lsp/cli.js", "mcp"],
          enabled: true,
          cwd: "/workspace/project",
          environment: { LSP_TOOLS_MCP_CWD: "/workspace/project" },
        },
      }
    },
    loadMcpConfigs: async (disabled = [], options) => {
      loaderCall = { disabled, options }
      return {
        servers: {
          claudeSrv: { type: "remote", url: "http://127.0.0.1:9/claude", enabled: true },
        },
        loadedServers: [],
      }
    },
    loadPluginComponents: async (options) => {
      pluginOptions = options
      return {
        ...emptyPluginResult(),
        mcpServers: {
          "qa-plugin:pluginSrv": { type: "remote", url: "http://127.0.0.1:9/plugin", enabled: true },
        },
      }
    },
  })

  // then
  expect(builtinCall).toEqual({ disabled: ["grep_app"], options: { cwd: "/workspace/project" } })
  expect(loaderCall).toEqual({ disabled: ["grep_app"], options: { cwd: "/workspace/project" } })
  expect(pluginOptions).toEqual({ enabledPluginsOverride: undefined, anthropicProvider: undefined })
  expect(host.snapshot()).toEqual({
    websearch: nativeEnabled,
    lsp: {
      type: "local",
      command: ["node", "/opt/lsp/cli.js", "mcp"],
      disabled: false,
      cwd: "/workspace/project",
      environment: { LSP_TOOLS_MCP_CWD: "/workspace/project" },
    },
    claudeSrv: { type: "remote", url: "http://127.0.0.1:9/claude", disabled: false },
    "qa-plugin:pluginSrv": { type: "remote", url: "http://127.0.0.1:9/plugin", disabled: false },
  })
  await cleanup?.()
  expect(host.snapshot()).toEqual({ websearch: nativeEnabled })
})

test("imports plugin component MCP servers with path resolution, namespacing and allowlisted env expansion", async () => {
  // given
  process.env.CUSTOM_TOKEN = "expanded-token"
  process.env.OTHER_TOKEN = "other-secret"
  const host = fixture()
  const plugin = host.installPlugin({
    mcpServers: {
      localSrv: {
        type: "stdio",
        command: "${CLAUDE_PLUGIN_ROOT}/bin/server.js",
        args: ["--config", "${CLAUDE_PLUGIN_ROOT}/mcp.json"],
        env: { ALLOWED: "${CUSTOM_TOKEN}", BLOCKED: "${OTHER_TOKEN:-fallback}" },
      },
      remoteSrv: {
        type: "http",
        url: "http://127.0.0.1:9/plugin?key=${CUSTOM_TOKEN}",
        headers: { Authorization: "Bearer ${CUSTOM_TOKEN}" },
        oauth: { clientId: "plugin-client", scopes: ["read"] },
      },
    },
  })
  host.writeUser({ disabled_mcps: allBuiltins, mcp_env_allowlist: ["CUSTOM_TOKEN"] })

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    "qa-plugin:localSrv": {
      type: "local",
      command: [`${plugin.installPath}/bin/server.js`, "--config", `${plugin.installPath}/mcp.json`],
      disabled: false,
      environment: { ALLOWED: "expanded-token", BLOCKED: "fallback" },
    },
    "qa-plugin:remoteSrv": {
      type: "remote",
      url: "http://127.0.0.1:9/plugin?key=expanded-token",
      disabled: false,
      headers: { Authorization: "Bearer expanded-token" },
      oauth: { client_id: "plugin-client", scope: "read" },
    },
  })
})

test("skips disabled plugin MCP entries and local-scope entries outside the current cwd", async () => {
  // given
  const host = fixture()
  host.installPlugin({
    mcpServers: {
      enabled: { command: "fixture-enabled" },
      disabledEntry: { command: "fixture-disabled", disabled: true },
      matchingLocal: { command: "fixture-matching", scope: "local", projectPath: process.cwd() },
      otherLocal: { command: "fixture-other", scope: "local", projectPath: join(host.home, "other-project") },
      missingPathLocal: { command: "fixture-missing-path", scope: "local" },
    },
  })
  host.writeUser({ disabled_mcps: allBuiltins })

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    "qa-plugin:enabled": { type: "local", command: ["fixture-enabled"], disabled: false },
    "qa-plugin:matchingLocal": { type: "local", command: ["fixture-matching"], disabled: false },
  })
})

test.each([
  {
    label: "plugins false skips plugin loading",
    config: { claude_code: { plugins: false } },
    settings: undefined,
    expected: {},
  },
  {
    label: "Claude settings disable the plugin",
    config: {},
    settings: { enabledPlugins: { "qa-plugin@local": false } },
    expected: {},
  },
  {
    label: "plugins_override false disables the plugin",
    config: { claude_code: { plugins_override: { "qa-plugin@local": false } } },
    settings: undefined,
    expected: {},
  },
  {
    label: "plugins_override true beats Claude settings",
    config: { claude_code: { plugins_override: { "qa-plugin@local": true } } },
    settings: { enabledPlugins: { "qa-plugin@local": false } },
    expected: {
      "qa-plugin:pluginSrv": { type: "local", command: ["fixture-plugin"], disabled: false },
    },
  },
])("respects plugin gates: $label", async ({ config, settings, expected }) => {
  // given
  const host = fixture()
  host.installPlugin({ mcpServers: { pluginSrv: { command: "fixture-plugin" } } })
  if (settings) host.writeClaudeSettings(settings)
  host.write({ ...config, disabled_mcps: allBuiltins })

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual(expected)
})

test("#given plugin config options #when registered #then plugin loader receives them and its servers register", async () => {
  // given
  const host = createMcpTestHost()
  const ctx = { mcp: host.mcp, location: { directory: "/workspace/project" } } as Pick<
    Plugin.Context,
    "mcp" | "location"
  >
  let received: unknown

  // when
  const cleanup = await registerMcpDefaults(
    ctx,
    { claude_code: { plugins_override: { "qa-plugin@local": true }, anthropic_provider: "custom" } },
    {
      createBuiltinMcps: () => ({}),
      loadMcpConfigs: async () => ({ servers: {}, loadedServers: [] }),
      loadPluginComponents: async (options) => {
        received = options
        return {
          ...emptyPluginResult(),
          mcpServers: {
            "qa-plugin:srv": { type: "remote", url: "http://127.0.0.1:9/plugin", enabled: true },
          },
        }
      },
    },
  )

  // then
  expect(received).toEqual({
    enabledPluginsOverride: { "qa-plugin@local": true },
    anthropicProvider: "custom",
  })
  expect(host.snapshot()).toEqual({
    "qa-plugin:srv": { type: "remote", url: "http://127.0.0.1:9/plugin", disabled: false },
  })
  await cleanup?.()
  expect(host.snapshot()).toEqual({})
})

test("#given claude_code.plugins false #when registered #then plugin loader is skipped", async () => {
  // given
  const host = createMcpTestHost()
  const ctx = { mcp: host.mcp, location: { directory: "/workspace/project" } } as Pick<
    Plugin.Context,
    "mcp" | "location"
  >
  let calls = 0

  // when
  const cleanup = await registerMcpDefaults(
    ctx,
    { claude_code: { plugins: false } },
    {
      createBuiltinMcps: () => ({}),
      loadMcpConfigs: async () => ({ servers: {}, loadedServers: [] }),
      loadPluginComponents: async () => {
        calls += 1
        return emptyPluginResult()
      },
    },
  )

  // then
  expect(calls).toBe(0)
  await cleanup?.()
})

test("#given plugin loader hangs #when plugin_load_timeout_ms elapses #then failure is contained and other MCP rows register", async () => {
  // given
  clearConfigLoadErrors()
  onTestFinished(clearConfigLoadErrors)
  const host = createMcpTestHost({ websearch: nativeEnabled })
  const ctx = { mcp: host.mcp, location: { directory: "/workspace/project" } } as Pick<
    Plugin.Context,
    "mcp" | "location"
  >

  // when
  const started = Date.now()
  const cleanup = await registerMcpDefaults(
    ctx,
    { experimental: { plugin_load_timeout_ms: 5 } },
    {
      createBuiltinMcps: () => ({
        context7: { type: "remote", url: "http://127.0.0.1:9/context7", enabled: true },
      }),
      loadMcpConfigs: async () => ({
        servers: { claudeSrv: { type: "remote", url: "http://127.0.0.1:9/claude", enabled: true } },
        loadedServers: [],
      }),
      loadPluginComponents: () => new Promise<never>(() => {}),
    },
  )

  // then
  expect(Date.now() - started).toBeLessThan(1000)
  expect(host.snapshot()).toEqual({
    websearch: nativeEnabled,
    context7: { type: "remote", url: "http://127.0.0.1:9/context7", disabled: false },
    claudeSrv: { type: "remote", url: "http://127.0.0.1:9/claude", disabled: false },
  })
  expect(getConfigLoadErrors()).toContainEqual({
    path: "plugin-loading",
    error: "Plugin loading timed out after 5ms",
  })
  await cleanup?.()
})

test("#given plugin loader throws a non-Error #when registered #then failure is contained and recorded", async () => {
  // given
  clearConfigLoadErrors()
  onTestFinished(clearConfigLoadErrors)
  const host = createMcpTestHost()
  const ctx = { mcp: host.mcp, location: { directory: "/workspace/project" } } as Pick<
    Plugin.Context,
    "mcp" | "location"
  >

  // when
  const cleanup = await registerMcpDefaults(
    ctx,
    {},
    {
      createBuiltinMcps: () => ({}),
      loadMcpConfigs: async () => ({ servers: {}, loadedServers: [] }),
      loadPluginComponents: async () => {
        throw "plugin boom"
      },
    },
  )

  // then
  expect(host.snapshot()).toEqual({})
  expect(getConfigLoadErrors()).toContainEqual({ path: "plugin-loading", error: "plugin boom" })
  await cleanup?.()
})

test("lets plugin component servers override .mcp.json exact keys while host-native rows win over both", async () => {
  // given
  const host = fixture({ native: { "qa-plugin:nativeSrv": nativeEnabled } })
  host.installPlugin({
    mcpServers: {
      shared: { type: "http", url: "http://127.0.0.1:9/plugin-shared" },
      nativeSrv: { type: "http", url: "http://127.0.0.1:9/plugin-native" },
    },
  })
  host.writeProject(".mcp.json", {
    mcpServers: {
      "qa-plugin:shared": { type: "http", url: "http://127.0.0.1:9/mcp-json-shared" },
      "qa-plugin:nativeSrv": { type: "http", url: "http://127.0.0.1:9/mcp-json-native" },
    },
  })
  host.write({ disabled_mcps: ["websearch", "context7", "grep_app", "lsp"] })

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    "qa-plugin:nativeSrv": nativeEnabled,
    "qa-plugin:shared": { type: "remote", url: "http://127.0.0.1:9/plugin-shared", disabled: false },
  })
})

test("keeps plugin component MCP servers when claude_code.mcp is false while skipping .mcp.json", async () => {
  // given
  const host = fixture()
  host.installPlugin({ mcpServers: { pluginSrv: { command: "fixture-plugin" } } })
  host.writeProject(".mcp.json", { mcpServers: { mcpJsonSrv: { command: "fixture-mcp-json" } } })
  host.write({ claude_code: { mcp: false }, disabled_mcps: allBuiltins })

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    "qa-plugin:pluginSrv": { type: "local", command: ["fixture-plugin"], disabled: false },
  })
})

test("hard-removes namespaced plugin servers and native rows named in disabled_mcps, restoring native rows on cleanup", async () => {
  // given
  const host = fixture({ native: { websearch: nativeEnabled, customNative: companion } })
  host.installPlugin({
    mcpServers: {
      removedSrv: { type: "http", url: "http://127.0.0.1:9/removed" },
      keptSrv: { command: "fixture-kept" },
    },
  })
  host.write({ disabled_mcps: [...allBuiltins, "customNative", "qa-plugin:removedSrv"] })

  // when
  const stop = await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    "qa-plugin:keptSrv": { type: "local", command: ["fixture-kept"], disabled: false },
  })
  await stop()
  expect(host.snapshot()).toEqual({ websearch: nativeEnabled, customNative: companion })
})

test("picks up changed plugin MCP servers after cleanup and re-setup", async () => {
  // given
  const host = fixture()
  const plugin = host.installPlugin({ mcpServers: { first: { command: "fixture-first" } } })
  host.write({ disabled_mcps: allBuiltins })
  const stop = await host.setup()
  expect(host.snapshot()).toEqual({
    "qa-plugin:first": { type: "local", command: ["fixture-first"], disabled: false },
  })

  // when
  await stop()
  expect(host.snapshot()).toEqual({})
  plugin.writeMcp({ second: { command: "fixture-second" } })
  await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    "qa-plugin:second": { type: "local", command: ["fixture-second"], disabled: false },
  })
})
