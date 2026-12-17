import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "bun:test"
import { clearPluginComponentsCache } from "@oh-my-opencode/claude-code-compat-core/claude-code-plugin-loader"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Agent, Model, type Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionContext, SessionIdle, SessionPrompt } from "@opencode/plugin/promise/session"
import { CallID, Error as ToolError, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import {
  clearClaudeHooksConfigCache,
  loadClaudeHooksConfig,
  resetPluginHooksState,
  setPluginHooksConfigs,
} from "../hooks/claude-code-hooks/config"
import { clearPluginExtendedConfigCache } from "../hooks/claude-code-hooks/config-loader"
import { clearAllStopHookActive, getStopHookActive } from "../hooks/claude-code-hooks/stop"
import { clearConfigLoadErrors, getConfigLoadErrors } from "../shared/config-errors"
import { registerClaudeCodeHooks } from "./claude-code-hooks"
import { CLAUDE_HOOK_CONTEXT_KEY } from "./claude-code-hooks-config"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type AssertInput = Parameters<Plugin.Context["permission"]["assert"]>[0]
type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
type ContextMessage = SessionContext["messages"][number]
type BeforeEvent = ToolHooks["execute.before"]
type AfterEvent = ToolHooks["execute.after"]
type LoggedHook = {
  readonly mode: string
  readonly stdin: Record<string, unknown>
  readonly args: string[]
  readonly pluginRoot: string | null
}

const ENV_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_PLUGINS_HOME",
  "CLAUDE_SETTINGS_PATH",
  "XDG_CONFIG_HOME",
  "OPENCODE_CONFIG_DIR",
] as const
const HOOK_SCRIPT = `import fs from "node:fs"
const [mode, logFile, ...rest] = process.argv.slice(2)
let input = ""
for await (const chunk of process.stdin) input += chunk
const stdin = input ? JSON.parse(input) : null
fs.appendFileSync(logFile, JSON.stringify({ mode, stdin, args: rest, pluginRoot: process.env.CLAUDE_PLUGIN_ROOT ?? null }) + "\\n")
const out = (value) => process.stdout.write(value)
const err = (value) => process.stderr.write(value)
switch (mode) {
  case "prompt-context": out(rest[0] ?? "PROMPT_CONTEXT"); break
  case "plugin-prompt": out(rest[0] ?? "PLUGIN_PROMPT_CONTEXT"); break
  case "pretool-log": break
  case "prompt-block": out(JSON.stringify({ decision: "block", reason: rest[0] ?? "blocked by prompt hook" })); process.exit(2)
  case "pretool-deny": err(rest[0] ?? "denied by pre hook"); process.exit(2)
  case "pretool-ask": err(rest[0] ?? "ask by pre hook"); process.exit(1)
  case "pretool-ask-modify": out(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: rest[1] ?? "ASK_REASON", updatedInput: { path: rest[0] ?? "updated.txt" } } })); break
  case "pretool-modify": out(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { path: rest[0] ?? "updated.txt" } } })); break
  case "posttool-warning": err(rest[0] ?? "warning"); process.exit(2)
  case "posttool-message": out(rest[0] ?? "message"); break
  case "posttool-context": out(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: rest[0] ?? "context" } })); break
  case "posttool-failure-message": out(rest[0] ?? "failure message"); break
  case "precompact-context": out(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreCompact", additionalContext: rest } })); break
  case "stop-block": out(JSON.stringify({ decision: "block", reason: rest[0] ?? "stop reason", inject_prompt: rest[1] ?? "STOP_INJECT" })); break
  case "stop-exit2": err(rest[0] ?? "stop exit2"); process.exit(2)
  case "stop-allow": break
  default: break
}
`

let envSnapshot: Record<string, string | undefined> = {}
let sequence = 0

beforeEach(() => {
  envSnapshot = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  clearClaudeHooksConfigCache()
  clearPluginExtendedConfigCache()
  clearPluginComponentsCache()
  resetPluginHooksState()
  clearConfigLoadErrors()
  clearAllStopHookActive()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = envSnapshot[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  clearClaudeHooksConfigCache()
  clearPluginExtendedConfigCache()
  clearPluginComponentsCache()
  resetPluginHooksState()
  clearConfigLoadErrors()
  clearAllStopHookActive()
})

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}

function quote(value: string): string {
  return `"${value}"`
}

function commandFor(fixture: { script: string; logFile: string }, mode: string, ...args: string[]): string {
  return [process.execPath, fixture.script, mode, fixture.logFile, ...args].map(quote).join(" ")
}

function commandMatcher(
  fixture: { script: string; logFile: string },
  matcher: string,
  mode: string,
  ...args: string[]
) {
  return { matcher, hooks: [{ type: "command", command: commandFor(fixture, mode, ...args) }] }
}

function createFixture(
  options: {
    sessionParent?: Record<string, string>
    sessionOutcome?: Record<string, string>
    syntheticError?: Error
    permission?: "allow" | "deny" | "missing"
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-claude-hooks-"))
  const project = join(root, "project")
  const claudeDir = join(root, "claude")
  const pluginsHome = join(root, "claude-plugins")
  const pluginSettingsPath = join(root, "plugin-settings.json")
  const pluginDir = join(pluginsHome, "qa-plugin")
  const xdgConfig = join(root, "xdg-config")
  const logFile = join(root, "hook-log.jsonl")
  const script = join(root, "fixture-hook.mjs")
  mkdirSync(join(project, ".claude"), { recursive: true })
  mkdirSync(join(project, ".omo"), { recursive: true })
  mkdirSync(join(project, ".opencode"), { recursive: true })
  mkdirSync(claudeDir, { recursive: true })
  mkdirSync(pluginsHome, { recursive: true })
  mkdirSync(xdgConfig, { recursive: true })
  writeFileSync(logFile, "")
  writeFileSync(script, HOOK_SCRIPT)
  process.env.CLAUDE_CONFIG_DIR = claudeDir
  process.env.CLAUDE_PLUGINS_HOME = pluginsHome
  process.env.CLAUDE_SETTINGS_PATH = pluginSettingsPath
  process.env.XDG_CONFIG_HOME = xdgConfig
  delete process.env.OPENCODE_CONFIG_DIR

  const tools = createToolHookTestHost()
  const sessions = createSessionHookTestHost()
  const bus = createEventBusTestHost({ directory: project })
  const permissionCalls: AssertInput[] = []
  const syntheticCalls: SyntheticInput[] = []
  const cleanups: Array<() => Promise<void> | void> = []
  const sessionParents = options.sessionParent ?? {}
  const sessionOutcomes = options.sessionOutcome ?? {}

  const permission =
    options.permission === "missing"
      ? undefined
      : {
          assert: async (input: AssertInput) => {
            permissionCalls.push(input)
            const denied =
              options.permission === "deny" || input.resources.some((resource) => resource.includes("deny-permission"))
            if (denied) throw new Error(`Permission denied: ${input.action}`)
          },
        }
  const session = {
    ...sessions.session,
    async get({ sessionID }: { sessionID: string }) {
      const outcome = sessionOutcomes[sessionID]
      return unsafeTestValue<SessionInfo>({
        id: sessionID,
        parentID: sessionParents[sessionID],
        outcome,
        agent: "build",
        model: { providerID: "openai", id: "gpt-5.4" },
        cost: 0,
        tokens: {},
        time: { created: 1, updated: 1 },
        location: { directory: project },
      })
    },
    async synthetic(input: SyntheticInput) {
      syntheticCalls.push(input)
      if (options.syntheticError) throw options.syntheticError
      return unsafeTestValue({
        id: "synthetic-fixture",
        sessionID: input.sessionID,
        type: "synthetic",
        time: { created: 1 },
        payload: { text: input.text },
        delivery: input.delivery ?? "queue",
      })
    },
  }
  const context = unsafeTestValue<Parameters<typeof registerClaudeCodeHooks>[0]>({
    location: { directory: project },
    session,
    tool: tools.tool,
    permission,
    event: bus.event,
  })

  onTestFinished(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup()
    clearAllStopHookActive()
    rmSync(root, { recursive: true, force: true })
  })

  async function start(config: OhMyOpenCodeConfig | undefined = {}) {
    const cleanup = await registerClaudeCodeHooks(context, config)
    if (cleanup) cleanups.push(cleanup)
    return cleanup
  }

  function setHooks(scope: "user" | "project" | "local", hooks: Record<string, unknown>) {
    const file =
      scope === "user"
        ? join(claudeDir, "settings.json")
        : scope === "project"
          ? join(project, ".claude", "settings.json")
          : join(project, ".claude", "settings.local.json")
    writeJson(file, { hooks })
  }

  function setDisabledHooks(scope: "user" | "project", disabledHooks: Record<string, string[]>) {
    const file =
      scope === "user"
        ? join(xdgConfig, "opencode", "opencode-cc-plugin.json")
        : join(project, ".opencode", "opencode-cc-plugin.json")
    writeJson(file, { disabledHooks })
  }

  function setOmoConfig(config: Record<string, unknown>) {
    writeJson(join(project, ".omo", "omo.json"), { "[opencode]": config })
  }

  function setEnabledPlugins(enabledPlugins: Record<string, boolean>) {
    writeJson(pluginSettingsPath, { enabledPlugins })
  }

  function writePluginHooks(marker: string) {
    const command = [
      quote(process.execPath),
      quote("${CLAUDE_PLUGIN_ROOT}/plugin-hook.mjs"),
      "plugin-prompt",
      quote(logFile),
      quote(marker),
    ].join(" ")
    writeJson(join(pluginDir, "hooks", "hooks.json"), {
      hooks: {
        UserPromptSubmit: [{ matcher: "*", hooks: [{ type: "command", command }] }],
      },
    })
  }

  function installPlugin(options: { marker?: string } = {}) {
    mkdirSync(join(pluginDir, ".claude-plugin"), { recursive: true })
    mkdirSync(join(pluginDir, "hooks"), { recursive: true })
    writeJson(join(pluginDir, ".claude-plugin", "plugin.json"), { name: "qa-plugin", version: "1.0.0" })
    writeFileSync(join(pluginDir, "plugin-hook.mjs"), HOOK_SCRIPT)
    writePluginHooks(options.marker ?? "PLUGIN_CONTEXT")
    writeJson(join(pluginsHome, "installed_plugins.json"), [
      {
        name: "qa-plugin",
        marketplace: "local",
        scope: "user",
        version: "1.0.0",
        installPath: pluginDir,
        lastUpdated: "2026-12-17T00:00:00.000Z",
      },
    ])
  }

  function writeBrokenInstalledPlugins() {
    writeJson(join(pluginsHome, "installed_plugins.json"), {
      version: 2,
      plugins: { "qa-plugin@local": ["broken-installation"] },
    })
  }

  function logs(mode?: string): LoggedHook[] {
    const entries = readFileSync(logFile, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LoggedHook)
    return mode === undefined ? entries : entries.filter((entry) => entry.mode === mode)
  }

  function clearLog(): void {
    writeFileSync(logFile, "")
  }

  return {
    root,
    project,
    claudeDir,
    pluginsHome,
    pluginDir,
    xdgConfig,
    logFile,
    script,
    tools,
    sessions,
    bus,
    context,
    permissionCalls,
    syntheticCalls,
    start,
    setHooks,
    setDisabledHooks,
    setOmoConfig,
    setEnabledPlugins,
    writePluginHooks,
    installPlugin,
    writeBrokenInstalledPlugins,
    logs,
    clearLog,
  }
}

function promptEvent(sessionID: string, text: string, messageID = `msg_prompt_${++sequence}`): SessionPrompt {
  return unsafeTestValue<SessionPrompt>({
    sessionID,
    messageID,
    prompt: { text },
    delivery: "queue",
  })
}

function userMessage(id: string | undefined, text: string, metadata?: Record<string, unknown>): ContextMessage {
  return unsafeTestValue<ContextMessage>({
    ...(id === undefined ? {} : { id }),
    role: "user",
    content: [{ type: "text", text }],
    ...(metadata === undefined ? {} : { metadata }),
  })
}

function contextEvent(sessionID: string, messages: ContextMessage[]): SessionContext {
  return unsafeTestValue<SessionContext>({
    sessionID,
    agent: "build",
    model: Model.Ref.parse("openai/gpt-5.4"),
    system: [],
    messages,
    options: {},
    tools: {},
  })
}

function beforeEvent(id: string, tool: string, input: unknown, sessionID = "ses_tool"): BeforeEvent {
  return unsafeTestValue<BeforeEvent>({
    tool,
    input,
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID,
    messageID: `msg_${id}`,
    id: CallID.make(id),
  })
}

function completedEvent(id: string, tool: string, input: unknown, result: Result, sessionID = "ses_tool"): AfterEvent {
  return unsafeTestValue<AfterEvent>({
    tool,
    input,
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID,
    messageID: `msg_${id}`,
    id: CallID.make(id),
    status: "completed",
    result,
  })
}

function erroredEvent(id: string, tool: string, input: unknown, message: string, sessionID = "ses_tool"): AfterEvent {
  return unsafeTestValue<AfterEvent>({
    tool,
    input,
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID,
    messageID: `msg_${id}`,
    id: CallID.make(id),
    status: "error",
    error: new ToolError({ message }),
  })
}

function compactionEvent(sessionID = "ses_compact"): SessionCompaction {
  return unsafeTestValue<SessionCompaction>({
    sessionID,
    agent: Agent.ID.make("build"),
    model: Model.Ref.parse("openai/gpt-5.4"),
    system: [{ type: "text", text: "existing system" }],
    messages: [{ role: "user", content: [{ type: "text", text: "draft message" }] }],
    tools: {},
    options: {},
  })
}

function idleEvent(sessionID: string, background: SessionIdle["background"] = []): SessionIdle {
  return unsafeTestValue<SessionIdle>({ sessionID, background })
}

function resultText(result: Result): string {
  if (typeof result.content === "string") return result.content
  if (Array.isArray(result.content))
    return result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
  return ""
}

async function startLoopbackServer(): Promise<{
  url: string
  requests: Array<{ body: Record<string, unknown> }>
  close: () => Promise<void>
}> {
  const requests: Array<{ body: Record<string, unknown> }> = []
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>
    requests.push({ body })
    res.writeHead(200, { "content-type": "text/plain" }).end("HTTP_CONTEXT_MARKER")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}/hook`,
    requests,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe("OpenCode 2 Claude Code hooks gating and configuration", () => {
  test("#given preview gates disabled #when registration runs #then no hooks are registered", async () => {
    // given
    const fixture = createFixture()

    // when
    const missing = await registerClaudeCodeHooks(fixture.context, undefined)
    const disabled = await registerClaudeCodeHooks(fixture.context, { disabled_hooks: ["claude-code-hooks"] })
    const claudeDisabled = await registerClaudeCodeHooks(fixture.context, { claude_code: { hooks: false } })
    const workspace = createFixture()
    const nonLocal = await registerClaudeCodeHooks(
      unsafeTestValue({ ...workspace.context, location: { directory: workspace.project, workspaceID: "ws_1" } }),
      {},
    )

    // then
    expect(missing).toBeUndefined()
    expect(disabled).toBeUndefined()
    expect(claudeDisabled).toBeUndefined()
    expect(nonLocal).toBeUndefined()
  })

  test("#given settings in user, project and local files #when prompt runs #then hooks run in V1 precedence order from ctx directory", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("user", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "USER_MARK")],
    })
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "PROJECT_MARK")],
    })
    fixture.setHooks("local", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "LOCAL_MARK")],
    })
    await fixture.start()
    const event = promptEvent("ses_order", "hello")

    // when
    await fixture.sessions.dispatch("prompt", event)

    // then
    expect(fixture.logs().map((entry) => entry.args[0])).toEqual(["USER_MARK", "PROJECT_MARK", "LOCAL_MARK"])
    expect(event.prompt.text).toBe("hello")
    const metadata = event.metadata?.[CLAUDE_HOOK_CONTEXT_KEY] as { content?: string } | undefined
    expect(metadata?.content).toContain("USER_MARK")
    expect(metadata?.content?.indexOf("USER_MARK")).toBeLessThan(metadata?.content?.indexOf("PROJECT_MARK") ?? -1)
    expect(metadata?.content?.indexOf("PROJECT_MARK")).toBeLessThan(metadata?.content?.indexOf("LOCAL_MARK") ?? -1)
  })

  test("#given opencode-cc-plugin disabledHooks #when hooks run #then matching commands are skipped and project overrides user", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      UserPromptSubmit: [
        commandMatcher(fixture, "*", "prompt-context", "USER_SKIP"),
        commandMatcher(fixture, "*", "prompt-context", "USER_KEEP"),
      ],
    })
    fixture.setDisabledHooks("user", { UserPromptSubmit: ["USER_SKIP"] })
    await fixture.start()

    // when
    await fixture.sessions.dispatch("prompt", promptEvent("ses_disabled", "hello"))

    // then
    expect(fixture.logs().map((entry) => entry.args[0])).toEqual(["USER_KEEP"])

    // when project config overrides the user disabled list for that event
    fixture.setDisabledHooks("project", { UserPromptSubmit: ["USER_KEEP"] })
    const reloaded = createFixture()
    reloaded.setHooks("project", {
      UserPromptSubmit: [
        commandMatcher(reloaded, "*", "prompt-context", "USER_SKIP"),
        commandMatcher(reloaded, "*", "prompt-context", "USER_KEEP"),
      ],
    })
    reloaded.setDisabledHooks("user", { UserPromptSubmit: ["USER_SKIP"] })
    reloaded.setDisabledHooks("project", { UserPromptSubmit: ["USER_KEEP"] })
    await reloaded.start()
    await reloaded.sessions.dispatch("prompt", promptEvent("ses_disabled_override", "hello"))

    // then
    expect(reloaded.logs().map((entry) => entry.args[0])).toEqual(["USER_SKIP"])
  })

  test("#given cached settings #when settings change without cleanup #then cached hooks run and cleanup reloads the new hooks", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "HOOK_A")],
    })
    const cleanup = await fixture.start()
    await fixture.sessions.dispatch("prompt", promptEvent("ses_cache", "one"))
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "HOOK_B")],
    })

    // when
    await fixture.sessions.dispatch("prompt", promptEvent("ses_cache", "two"))

    // then cache reuses the original config inside the 30s TTL
    expect(fixture.logs().map((entry) => entry.args[0])).toEqual(["HOOK_A", "HOOK_A"])

    // when cleanup clears caches and a new registration loads the changed settings
    await cleanup?.()
    fixture.clearLog()
    await fixture.start()
    await fixture.sessions.dispatch("prompt", promptEvent("ses_cache", "three"))

    // then
    expect(fixture.logs().map((entry) => entry.args[0])).toEqual(["HOOK_B"])
  })

  test("#given cached settings #when config.updated fires #then stale hook settings are reloaded", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "CONFIG_A")],
    })
    await fixture.start()
    await fixture.sessions.dispatch("prompt", promptEvent("ses_config_event", "one"))
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "CONFIG_B")],
    })

    // when
    await fixture.bus.emit({ type: "config.updated", data: {} })
    await fixture.sessions.dispatch("prompt", promptEvent("ses_config_event", "two"))

    // then
    expect(fixture.logs().map((entry) => entry.args[0])).toEqual(["CONFIG_A", "CONFIG_B"])
  })

  test("#given no settings or extra config #when hook events run #then they are pass-through", async () => {
    // given
    const fixture = createFixture()
    await fixture.start()
    const prompt = promptEvent("ses_pass", "hello")
    const before = beforeEvent("call_pass", "read", { path: "a.txt" })
    const compaction = compactionEvent("ses_pass")
    const systemBefore = JSON.stringify(compaction.system)

    // when
    await fixture.sessions.dispatch("prompt", prompt)
    await fixture.sessions.dispatch("context", contextEvent("ses_pass", [userMessage("msg_1", "hello")]))
    await fixture.tools.dispatch("execute.before", before)
    await fixture.sessions.dispatch("compaction", compaction)
    await fixture.sessions.dispatch("experimental.idle", idleEvent("ses_pass"))

    // then
    expect(prompt.metadata).toBeUndefined()
    expect(prompt.prompt.text).toBe("hello")
    expect(before.input).toEqual({ path: "a.txt" })
    expect(JSON.stringify(compaction.system)).toBe(systemBefore)
    expect(fixture.syntheticCalls).toEqual([])
  })
})

describe("OpenCode 2 Claude Code plugin hooks", () => {
  test("#given installed plugin hooks config #when prompt runs #then plugin hooks merge after settings with CLAUDE_PLUGIN_ROOT", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "SETTINGS_MARKER")],
    })
    fixture.installPlugin({ marker: "PLUGIN_MARKER" })
    await fixture.start()
    const event = promptEvent("ses_plugin_merge", "hello plugin")

    // when
    await fixture.sessions.dispatch("prompt", event)

    // then
    expect(fixture.logs().map((entry) => entry.args[0])).toEqual(["SETTINGS_MARKER", "PLUGIN_MARKER"])
    const pluginEntry = fixture.logs("plugin-prompt")[0]
    expect(pluginEntry?.pluginRoot).toBe(fixture.pluginDir)
    expect(pluginEntry?.stdin).toMatchObject({
      hook_event_name: "UserPromptSubmit",
      cwd: fixture.project,
      prompt: "hello plugin",
      hook_source: "opencode-plugin",
    })
    const metadata = event.metadata?.[CLAUDE_HOOK_CONTEXT_KEY] as { content?: string } | undefined
    expect(metadata?.content).toContain("SETTINGS_MARKER")
    expect(metadata?.content).toContain("PLUGIN_MARKER")
    expect(metadata?.content?.indexOf("SETTINGS_MARKER")).toBeLessThan(
      metadata?.content?.indexOf("PLUGIN_MARKER") ?? -1,
    )
  })

  test("#given claude_code.plugins false #when prompt runs #then plugin hooks are skipped while settings hooks run", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "SETTINGS_ONLY")],
    })
    fixture.installPlugin({ marker: "PLUGIN_SKIPPED" })
    await fixture.start({ claude_code: { plugins: false } })

    // when
    await fixture.sessions.dispatch("prompt", promptEvent("ses_plugin_off", "hello"))

    // then
    expect(fixture.logs().map((entry) => entry.args[0])).toEqual(["SETTINGS_ONLY"])
  })

  test("#given plugins_override disables or enables a plugin #when prompt runs #then override wins over Claude enabledPlugins", async () => {
    // given
    const disabled = createFixture()
    disabled.setHooks("project", {
      UserPromptSubmit: [commandMatcher(disabled, "*", "prompt-context", "SETTINGS_OVERRIDE_OFF")],
    })
    disabled.installPlugin({ marker: "PLUGIN_OVERRIDE_OFF" })
    await disabled.start({ claude_code: { plugins_override: { "qa-plugin@local": false } } })

    // when
    await disabled.sessions.dispatch("prompt", promptEvent("ses_override_off", "hello"))

    // then
    expect(disabled.logs().map((entry) => entry.args[0])).toEqual(["SETTINGS_OVERRIDE_OFF"])

    // given settings disable the plugin but config override enables it
    const enabled = createFixture()
    enabled.setHooks("project", {
      UserPromptSubmit: [commandMatcher(enabled, "*", "prompt-context", "SETTINGS_OVERRIDE_ON")],
    })
    enabled.installPlugin({ marker: "PLUGIN_OVERRIDE_ON" })
    enabled.setEnabledPlugins({ "qa-plugin@local": false })
    await enabled.start({ claude_code: { plugins_override: { "qa-plugin@local": true } } })

    // when
    await enabled.sessions.dispatch("prompt", promptEvent("ses_override_on", "hello"))

    // then
    expect(enabled.logs().map((entry) => entry.args[0])).toEqual(["SETTINGS_OVERRIDE_ON", "PLUGIN_OVERRIDE_ON"])
  })

  test("#given cached plugin hooks #when plugin hooks file changes and config.updated fires #then refreshed plugin hooks run", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "SETTINGS_REFRESH")],
    })
    fixture.installPlugin({ marker: "PLUGIN_A" })
    await fixture.start()
    await fixture.sessions.dispatch("prompt", promptEvent("ses_plugin_refresh", "one"))

    // when the plugin file changes inside the cache TTL
    fixture.writePluginHooks("PLUGIN_B")
    await fixture.sessions.dispatch("prompt", promptEvent("ses_plugin_refresh", "two"))

    // then cached plugin hooks still run
    expect(fixture.logs("plugin-prompt").map((entry) => entry.args[0])).toEqual(["PLUGIN_A", "PLUGIN_A"])

    // when config.updated clears the caches
    await fixture.bus.emit({ type: "config.updated", data: {} })
    await fixture.sessions.dispatch("prompt", promptEvent("ses_plugin_refresh", "three"))

    // then refreshed plugin hooks run
    expect(fixture.logs("plugin-prompt").map((entry) => entry.args[0])).toEqual(["PLUGIN_A", "PLUGIN_A", "PLUGIN_B"])
  })

  test("#given plugin hooks loaded #when config.updated turns plugins off in live config #then plugin hooks are cleared", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "SETTINGS_LIVE")],
    })
    fixture.installPlugin({ marker: "PLUGIN_LIVE" })
    fixture.setOmoConfig({})
    await fixture.start()
    await fixture.sessions.dispatch("prompt", promptEvent("ses_live_config", "one"))
    expect(fixture.logs().map((entry) => entry.args[0])).toEqual(["SETTINGS_LIVE", "PLUGIN_LIVE"])

    // when
    fixture.setOmoConfig({ claude_code: { plugins: false } })
    await fixture.bus.emit({ type: "config.updated", data: {} })
    fixture.clearLog()
    await fixture.sessions.dispatch("prompt", promptEvent("ses_live_config", "two"))

    // then
    expect(fixture.logs().map((entry) => entry.args[0])).toEqual(["SETTINGS_LIVE"])
  })

  test("#given plugin loading fails #when hooks run and config.updated retries #then failure is contained and later plugin hooks load", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "SETTINGS_RETRY")],
    })
    fixture.writeBrokenInstalledPlugins()
    await fixture.start()
    await fixture.sessions.dispatch("prompt", promptEvent("ses_plugin_retry", "one"))

    // then the failure is contained and recorded for retry
    expect(fixture.logs().map((entry) => entry.args[0])).toEqual(["SETTINGS_RETRY"])
    expect(getConfigLoadErrors().some((error) => error.path === "plugin-loading" && error.error.length > 0)).toBe(true)

    // when the plugin fixture is fixed and config.updated retries
    fixture.installPlugin({ marker: "PLUGIN_RETRY_OK" })
    await fixture.bus.emit({ type: "config.updated", data: {} })
    fixture.clearLog()
    await fixture.sessions.dispatch("prompt", promptEvent("ses_plugin_retry", "two"))

    // then plugin hooks load on retry
    expect(fixture.logs().map((entry) => entry.args[0])).toEqual(["SETTINGS_RETRY", "PLUGIN_RETRY_OK"])
  })

  test("#given plugin hooks loaded #when cleanup runs #then plugin hook state is reset", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "SETTINGS_CLEANUP")],
    })
    fixture.installPlugin({ marker: "PLUGIN_CLEANUP" })
    const cleanup = await fixture.start()
    const withPlugin = await loadClaudeHooksConfig(undefined, fixture.project)

    // when
    await cleanup?.()

    // then
    expect(withPlugin?.UserPromptSubmit).toHaveLength(2)
    const afterCleanup = await loadClaudeHooksConfig(undefined, fixture.project)
    expect(afterCleanup?.UserPromptSubmit).toHaveLength(1)
  })

  test("#given another location has plugin hooks #when one location cleans up #then other location plugin hooks remain", async () => {
    // given
    const fixture = createFixture()
    fixture.installPlugin({ marker: "PLUGIN_OWN_LOCATION" })
    const cleanup = await fixture.start()
    const otherDirectory = join(fixture.root, "other-location")
    mkdirSync(otherDirectory, { recursive: true })
    setPluginHooksConfigs(otherDirectory, [
      {
        hooks: {
          UserPromptSubmit: [{ matcher: "*", hooks: [{ type: "command", command: "echo OTHER_LOCATION" }] }],
        },
      },
    ])

    // when
    await cleanup?.()

    // then
    const ownAfterCleanup = await loadClaudeHooksConfig(undefined, fixture.project)
    expect(ownAfterCleanup).toBeNull()
    const otherAfterCleanup = await loadClaudeHooksConfig(undefined, otherDirectory)
    expect(otherAfterCleanup?.UserPromptSubmit).toHaveLength(1)
    expect(otherAfterCleanup?.UserPromptSubmit?.[0]?.hooks?.[0]).toMatchObject({
      type: "command",
      command: "echo OTHER_LOCATION",
    })
  })
})

describe("OpenCode 2 Claude Code PreToolUse cwd", () => {
  test("#given boulder work tracks the session worktree #when shell runs without explicit cwd #then PreToolUse gets the tracked worktree", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      PreToolUse: [commandMatcher(fixture, "*", "pretool-log")],
    })
    await fixture.start()
    const trackedWorktree = join(fixture.root, "tracked-worktree")
    const explicitCwd = join(fixture.root, "explicit-cwd")
    mkdirSync(trackedWorktree, { recursive: true })
    mkdirSync(explicitCwd, { recursive: true })
    const state = {
      schema_version: 2,
      active_plan: ".omo/plans/plan.md",
      plan_name: "plan",
      status: "active",
      started_at: "2026-12-17T00:00:00.000Z",
      session_ids: ["opencode:ses_tool"],
      worktree_path: trackedWorktree,
    }
    writeJson(join(fixture.project, ".omo", "boulder.json"), state)

    // when
    await fixture.tools.dispatch("execute.before", beforeEvent("call_tracked", "shell", { command: "pwd" }))
    await fixture.tools.dispatch(
      "execute.before",
      beforeEvent("call_explicit", "shell", { command: "pwd", cwd: explicitCwd }),
    )
    await fixture.tools.dispatch(
      "execute.before",
      beforeEvent("call_workdir", "shell", { command: "pwd", workdir: explicitCwd }),
    )
    await fixture.tools.dispatch("execute.before", beforeEvent("call_read", "read", { path: "a.txt" }))

    // then
    const cwdByCall = Object.fromEntries(
      fixture.logs("pretool-log").map((entry) => [entry.stdin.tool_use_id, entry.stdin.cwd]),
    )
    expect(cwdByCall.call_tracked).toBe(trackedWorktree)
    expect(cwdByCall.call_explicit).toBe(explicitCwd)
    expect(cwdByCall.call_workdir).toBe(explicitCwd)
    expect(cwdByCall.call_read).toBe(fixture.project)

    // when the tracked worktree path is blank
    writeJson(join(fixture.project, ".omo", "boulder.json"), { ...state, worktree_path: "   " })
    await fixture.tools.dispatch("execute.before", beforeEvent("call_blank", "shell", { command: "pwd" }))

    // then it falls back to the location directory
    const blankEntry = fixture.logs("pretool-log").find((entry) => entry.stdin.tool_use_id === "call_blank")
    expect(blankEntry?.stdin.cwd).toBe(fixture.project)
  })
})

describe("OpenCode 2 Claude Code UserPromptSubmit hooks", () => {
  test("#given UserPromptSubmit command hook #when prompt runs #then V1 stdin is sent and context is injected request-only", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "CONTEXT_MARKER_1")],
    })
    await fixture.start()
    const event = promptEvent("ses_prompt", "hello world", "msg_fixed")

    // when
    await fixture.sessions.dispatch("prompt", event)
    const stdin = fixture.logs("prompt-context")[0]?.stdin ?? {}
    const metadata = event.metadata
    const context = contextEvent("ses_prompt", [userMessage("msg_fixed", "hello world", metadata)])
    await fixture.sessions.dispatch("context", context)

    // then
    expect(stdin).toMatchObject({
      session_id: "ses_prompt",
      cwd: fixture.project,
      permission_mode: "bypassPermissions",
      hook_event_name: "UserPromptSubmit",
      prompt: "hello world",
      session: { id: "ses_prompt" },
      hook_source: "opencode-plugin",
    })
    expect(event.prompt.text).toBe("hello world")
    const injected = context.messages[0]?.content[0]
    expect(injected?.type === "text" ? injected.text : "").toContain("<user-prompt-submit-hook>")
    expect(injected?.type === "text" ? injected.text : "").toContain("CONTEXT_MARKER_1")
    const original = context.messages[0]?.content[1]
    expect(original?.type === "text" ? original.text : "").toBe("hello world")

    // when a later turn's latest real user message has no admission metadata
    const later = contextEvent("ses_prompt", [userMessage("msg_next", "later prompt")])
    await fixture.sessions.dispatch("context", later)

    // then no hook context is injected into the later turn
    const laterText = later.messages[0]?.content.map((part) => (part.type === "text" ? part.text : "")).join("")
    expect(laterText).toBe("later prompt")
    expect(later.messages[0]?.content.length).toBe(1)
  })

  test("#given child sessions, internal initiator prompts and hook tags #when prompt runs #then UserPromptSubmit hooks are skipped", async () => {
    // given
    const fixture = createFixture({ sessionParent: { ses_child: "ses_parent" } })
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "SHOULD_NOT_RUN")],
    })
    await fixture.start()

    // when
    const child = promptEvent("ses_child", "child prompt")
    const internal = promptEvent("ses_parent", "<!-- OMO_INTERNAL_INITIATOR --> internal")
    const tagged = promptEvent("ses_parent", "<user-prompt-submit-hook>from hook</user-prompt-submit-hook>")
    const empty = promptEvent("ses_parent", "")
    await fixture.sessions.dispatch("prompt", child)
    await fixture.sessions.dispatch("prompt", internal)
    await fixture.sessions.dispatch("prompt", tagged)
    await fixture.sessions.dispatch("prompt", empty)

    // then
    expect(fixture.logs()).toEqual([])
    expect(child.metadata).toBeUndefined()
    expect(internal.metadata).toBeUndefined()
    expect(tagged.metadata).toBeUndefined()
    expect(empty.metadata).toBeUndefined()
  })

  test("#given hook returns block decision #when prompt runs #then the prompt hook rejects with the V1 reason", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-block", "blocked by prompt hook")],
    })
    await fixture.start()
    const event = promptEvent("ses_block", "blocked prompt")

    // when / then
    await expect(fixture.sessions.dispatch("prompt", event)).rejects.toThrow("blocked by prompt hook")
    expect(event.metadata).toBeUndefined()
    expect(event.prompt.text).toBe("blocked prompt")
  })

  test("#given loopback HTTP UserPromptSubmit hook #when prompt runs #then V1 dispatch sends stdin and injects response", async () => {
    // given
    const fixture = createFixture()
    const server = await startLoopbackServer()
    onTestFinished(async () => server.close())
    fixture.setHooks("project", {
      UserPromptSubmit: [{ matcher: "*", hooks: [{ type: "http", url: server.url, timeout: 5 }] }],
    })
    await fixture.start()
    const event = promptEvent("ses_http", "http prompt")

    // when
    await fixture.sessions.dispatch("prompt", event)

    // then
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0]?.body).toMatchObject({
      session_id: "ses_http",
      hook_event_name: "UserPromptSubmit",
      prompt: "http prompt",
      hook_source: "opencode-plugin",
    })
    const metadata = event.metadata?.[CLAUDE_HOOK_CONTEXT_KEY] as { content?: string } | undefined
    expect(metadata?.content).toContain("HTTP_CONTEXT_MARKER")
  })
})

describe("OpenCode 2 Claude Code tool hooks", () => {
  test("#given Bash PreToolUse deny hook #when shell tool runs #then V1 transformed name and snake_case input deny the tool", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      PreToolUse: [commandMatcher(fixture, "Bash", "pretool-deny", "BLOCKED_BY_PRE")],
    })
    await fixture.start()
    const event = beforeEvent("call_deny", "shell", { command: "echo hi", timeoutMs: 5 })

    // when / then
    await expect(fixture.tools.dispatch("execute.before", event)).rejects.toThrow("BLOCKED_BY_PRE")
    const stdin = fixture.logs("pretool-deny")[0]?.stdin ?? {}
    expect(stdin).toMatchObject({
      session_id: "ses_tool",
      cwd: fixture.project,
      permission_mode: "bypassPermissions",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "echo hi", timeout_ms: 5 },
      tool_use_id: "call_deny",
      hook_source: "opencode-plugin",
    })
    expect(fixture.permissionCalls).toEqual([])
  })

  test("#given disabled PreToolUse deny pattern #when tool hook is disabled by opencode-cc-plugin #then the deny hook is skipped", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      PreToolUse: [
        commandMatcher(fixture, "Read", "pretool-deny", "SKIP_DENY"),
        commandMatcher(fixture, "Read", "pretool-ask", "MATCH"),
      ],
    })
    fixture.setDisabledHooks("project", { PreToolUse: ["SKIP_DENY"] })
    await fixture.start()
    const event = beforeEvent("call_disabled", "read", { path: "a.txt" })

    // when
    await fixture.tools.dispatch("execute.before", event)

    // then
    expect(fixture.logs("pretool-deny")).toEqual([])
    expect(fixture.logs("pretool-ask").length).toBeGreaterThan(0)
    expect(fixture.permissionCalls).toHaveLength(1)
  })

  test("#given PreToolUse updatedInput #when the tool runs #then input is merged and the cached input reaches PostToolUse", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      PreToolUse: [commandMatcher(fixture, "Read", "pretool-modify", "updated.txt")],
      PostToolUse: [
        commandMatcher(fixture, "Read", "posttool-message", "POST_MSG"),
        commandMatcher(fixture, "Read", "posttool-warning", "POST_WARN"),
        commandMatcher(fixture, "Read", "posttool-context", "POST_CONTEXT"),
      ],
    })
    await fixture.start()
    const before = beforeEvent("call_update", "read", { path: "original.txt", limit: 10 })

    // when
    await fixture.tools.dispatch("execute.before", before)
    const after = completedEvent(
      "call_update",
      "read",
      { path: "original.txt" },
      {
        content: [{ type: "text", text: "native text" }],
        output: { structured: "keep" },
        metadata: { truncated: false },
      },
    )
    await fixture.tools.dispatch("execute.after", after)

    // then
    expect(before.input).toEqual({ path: "updated.txt", limit: 10 })
    expect(fixture.logs("pretool-modify")[0]?.stdin).toMatchObject({
      tool_name: "Read",
      tool_input: { path: "original.txt", limit: 10 },
    })
    const postStdin = fixture.logs("posttool-context")[0]?.stdin ?? {}
    expect(postStdin).toMatchObject({
      hook_event_name: "PostToolUse",
      tool_name: "Read",
      tool_input: { path: "updated.txt", limit: 10 },
      tool_use_id: "call_update",
      hook_source: "opencode-plugin",
    })
    if (after.status !== "completed") throw new Error("unexpected status")
    const text = resultText(after.result)
    expect(text).toStartWith("native text\n\n")
    expect(text).toContain("POST_WARN")
    expect(text.indexOf("POST_WARN")).toBeLessThan(text.indexOf("POST_CONTEXT"))
    expect(text.indexOf("POST_CONTEXT")).toBeLessThan(text.indexOf("POST_MSG"))
    expect(after.result.output).toEqual({ structured: "keep" })
    expect(after.result.metadata).toEqual({ truncated: false })
  })

  test("#given string tool content #when PostToolUse hook adds context #then structured output is preserved", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      PostToolUse: [commandMatcher(fixture, "Read", "posttool-context", "STRING_CONTEXT")],
    })
    await fixture.start()
    await fixture.tools.dispatch("execute.before", beforeEvent("call_string", "read", { path: "a.txt" }))
    const after = completedEvent(
      "call_string",
      "read",
      { path: "a.txt" },
      {
        content: "plain output",
        output: { structured: true },
      },
    )

    // when
    await fixture.tools.dispatch("execute.after", after)

    // then
    if (after.status !== "completed") throw new Error("unexpected status")
    expect(resultText(after.result)).toBe("plain output\n\nSTRING_CONTEXT")
    expect(after.result.output).toEqual({ structured: true })
  })

  test("#given PreToolUse ask decision #when permission allows or denies #then public permission.assert is called with mapped action and resources", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      PreToolUse: [
        commandMatcher(fixture, "Read", "pretool-ask", "ASK_REASON"),
        commandMatcher(fixture, "Bash", "pretool-ask", "SHELL_ASK"),
        commandMatcher(fixture, "Patch", "pretool-ask", "PATCH_ASK"),
      ],
    })
    await fixture.start()
    const readBefore = beforeEvent("call_ask_read", "read", { path: "ask.txt" })

    // when permission allows
    await fixture.tools.dispatch("execute.before", readBefore)

    // then
    expect(fixture.permissionCalls[0]).toEqual({
      sessionID: "ses_tool",
      agent: "build",
      action: "read",
      resources: ["ask.txt"],
      metadata: { hook: "claude-code-hooks", tool: "Read" },
      source: { type: "tool", messageID: "msg_call_ask_read", id: "call_ask_read" },
    })
    expect(readBefore.input).toEqual({ path: "ask.txt" })

    // when shell and patch ask decisions run
    await fixture.tools.dispatch("execute.before", beforeEvent("call_ask_shell", "shell", { command: "ls -la" }))
    await fixture.tools.dispatch(
      "execute.before",
      beforeEvent("call_ask_patch", "patch", {
        patchText: "*** Begin Patch\n*** Add File: ask-patch.txt\n+hello\n*** End Patch",
      }),
    )

    // then
    const shellAssert = fixture.permissionCalls[1]
    expect(shellAssert).toMatchObject({ action: "shell", resources: ["ls -la"] })
    const patchAssert = fixture.permissionCalls[2]
    expect(patchAssert).toMatchObject({ action: "edit", resources: ["ask-patch.txt"] })
    expect(JSON.stringify(patchAssert)).not.toContain("*** Begin Patch")

    // when permission rejects because the resource is denied
    const deniedBefore = beforeEvent("call_ask_denied", "read", { path: "deny-permission.txt" })
    await expect(fixture.tools.dispatch("execute.before", deniedBefore)).rejects.toThrow("ASK_REASON")
  })

  test("#given PreToolUse ask with updatedInput #when permission allows or denies #then assertion uses updated input and denial leaves input unchanged", async () => {
    const fixture = createFixture()
    fixture.setHooks("project", {
      PreToolUse: [commandMatcher(fixture, "Read", "pretool-ask-modify", "updated-secret.txt", "ASK_MODIFIED")],
    })
    await fixture.start()
    const before = beforeEvent("call_ask_modify", "read", { path: "public.txt" })

    await fixture.tools.dispatch("execute.before", before)

    expect(fixture.permissionCalls[0]?.resources).toEqual(["updated-secret.txt"])
    expect(before.input).toEqual({ path: "updated-secret.txt" })

    const deniedFixture = createFixture({ permission: "deny" })
    deniedFixture.setHooks("project", {
      PreToolUse: [commandMatcher(deniedFixture, "Read", "pretool-ask-modify", "updated-secret.txt", "ASK_DENIED")],
    })
    await deniedFixture.start()
    const deniedBefore = beforeEvent("call_ask_modify_denied", "read", { path: "public.txt" })

    await expect(deniedFixture.tools.dispatch("execute.before", deniedBefore)).rejects.toThrow("ASK_DENIED")
    expect(deniedFixture.permissionCalls[0]?.resources).toEqual(["updated-secret.txt"])
    expect(deniedBefore.input).toEqual({ path: "public.txt" })
  })

  test("#given public permission assert is missing #when PreToolUse asks #then the tool fails closed", async () => {
    // given
    const fixture = createFixture({ permission: "missing" })
    fixture.setHooks("project", {
      PreToolUse: [commandMatcher(fixture, "Read", "pretool-ask", "ASK_REASON")],
    })
    await fixture.start()

    // when / then
    await expect(
      fixture.tools.dispatch("execute.before", beforeEvent("call_ask_missing", "read", { path: "ask.txt" })),
    ).rejects.toThrow("ASK_REASON")
  })

  test("#given tool execution error #when PostToolUseFailure hook runs #then feedback is appended to the error message", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      PostToolUse: [commandMatcher(fixture, "Read", "posttool-message", "SHOULD_NOT_RUN")],
      PostToolUseFailure: [commandMatcher(fixture, "Read", "posttool-failure-message", "FAILURE_MESSAGE")],
    })
    await fixture.start()
    await fixture.tools.dispatch("execute.before", beforeEvent("call_error", "read", { path: "missing.txt" }))
    const after = erroredEvent("call_error", "read", { path: "missing.txt" }, "File not found")

    // when
    await fixture.tools.dispatch("execute.after", after)

    // then
    if (after.status !== "error") throw new Error("unexpected status")
    expect(after.error.message).toBe("File not found\n\nFAILURE_MESSAGE")
    expect(fixture.logs("posttool-message")).toEqual([])
    const failureStdin = fixture.logs("posttool-failure-message")[0]?.stdin ?? {}
    expect(failureStdin).toMatchObject({
      hook_event_name: "PostToolUseFailure",
      tool_name: "Read",
      tool_input: { path: "missing.txt" },
      tool_use_id: "call_error",
      error: "File not found",
      tool_response: { title: "read", output: "File not found" },
      hook_source: "opencode-plugin",
    })
  })
})

describe("OpenCode 2 Claude Code PreCompact and Stop hooks", () => {
  test("#given PreCompact hook #when compaction runs #then returned context is appended to event.system", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      PreCompact: [commandMatcher(fixture, "*", "precompact-context", "CTX_ONE", "CTX_TWO")],
    })
    await fixture.start()
    const event = compactionEvent("ses_compact")

    // when
    await fixture.sessions.dispatch("compaction", event)

    // then
    expect(event.system.map((part) => part.text)).toEqual(["existing system", "CTX_ONE", "CTX_TWO"])
    expect(event.result).toBeUndefined()
    expect(event.messages).toEqual([{ role: "user", content: [{ type: "text", text: "draft message" }] }])
    const stdin = fixture.logs("precompact-context")[0]?.stdin ?? {}
    expect(stdin).toMatchObject({
      session_id: "ses_compact",
      cwd: fixture.project,
      hook_event_name: "PreCompact",
      hook_source: "opencode-plugin",
    })
  })

  test("#given Stop hook blocks with inject_prompt #when idle fires #then synthetic resume is admitted once and stop_hook_active prevents loops", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      Stop: [commandMatcher(fixture, "*", "stop-block", "STOP_REASON", "STOP_PROMPT_MARKER")],
    })
    await fixture.start()

    // when first idle
    await fixture.sessions.dispatch("experimental.idle", idleEvent("ses_stop"))
    const firstStdin = fixture.logs("stop-block")[0]?.stdin ?? {}

    // then
    expect(firstStdin).toMatchObject({
      session_id: "ses_stop",
      cwd: fixture.project,
      hook_event_name: "Stop",
      stop_hook_active: false,
      hook_source: "opencode-plugin",
    })
    expect(fixture.syntheticCalls).toHaveLength(1)
    expect(fixture.syntheticCalls[0]).toMatchObject({
      sessionID: "ses_stop",
      text: "STOP_PROMPT_MARKER",
      delivery: "queue",
      resume: true,
      metadata: { source: "omo-claude-code-stop" },
    })
    expect(getStopHookActive("ses_stop")).toBe(true)

    // when idle fires again while stop_hook_active is true
    await fixture.sessions.dispatch("experimental.idle", idleEvent("ses_stop"))

    // then the hook sees stop_hook_active true and no second synthetic prompt is admitted
    expect(fixture.logs("stop-block")[1]?.stdin.stop_hook_active).toBe(true)
    expect(fixture.syntheticCalls).toHaveLength(1)

    // when a new real user prompt arrives
    await fixture.sessions.dispatch("prompt", promptEvent("ses_stop", "new user turn"))

    // then stop_hook_active is cleared and a later blocked stop can continue again
    expect(getStopHookActive("ses_stop")).toBe(false)
    await fixture.sessions.dispatch("experimental.idle", idleEvent("ses_stop"))
    expect(fixture.syntheticCalls).toHaveLength(2)
  })

  test("#given Stop exit code 2 #when idle fires #then the stderr reason becomes the injected prompt", async () => {
    // given
    const fixture = createFixture()
    fixture.setHooks("project", {
      Stop: [commandMatcher(fixture, "*", "stop-exit2", "STOP_EXIT_REASON")],
    })
    await fixture.start()

    // when
    await fixture.sessions.dispatch("experimental.idle", idleEvent("ses_stop_exit"))

    // then
    expect(fixture.syntheticCalls).toHaveLength(1)
    expect(fixture.syntheticCalls[0]?.text).toBe("STOP_EXIT_REASON")
  })

  test("#given child, failed or interrupted session #when idle fires #then Stop block does not inject synthetic input", async () => {
    // given
    const fixture = createFixture({ sessionParent: { ses_child: "ses_parent" } })
    fixture.setHooks("project", {
      Stop: [commandMatcher(fixture, "*", "stop-block", "STOP_REASON", "STOP_PROMPT_MARKER")],
    })
    await fixture.start()

    // when
    await fixture.sessions.dispatch("experimental.idle", idleEvent("ses_child"))
    await fixture.bus.emit({ type: "session.execution.failed", data: { sessionID: "ses_failed" } })
    await fixture.sessions.dispatch("experimental.idle", idleEvent("ses_failed"))
    await fixture.bus.emit({ type: "session.execution.interrupted", data: { sessionID: "ses_interrupted" } })
    await fixture.sessions.dispatch("experimental.idle", idleEvent("ses_interrupted"))

    // then
    expect(fixture.logs("stop-block").some((entry) => entry.stdin.session_id === "ses_child")).toBe(false)
    expect(fixture.syntheticCalls).toEqual([])
  })

  test("#given a stale failed outcome from the previous execution #when a new execution goes idle #then Stop block still injects", async () => {
    // given
    const fixture = createFixture({ sessionOutcome: { ses_stale: "interrupted" } })
    fixture.setHooks("project", {
      Stop: [commandMatcher(fixture, "*", "stop-block", "STOP_REASON", "STOP_PROMPT_MARKER")],
    })
    await fixture.start()
    await fixture.bus.emit({ type: "session.execution.interrupted", data: { sessionID: "ses_stale" } })
    await fixture.bus.emit({ type: "session.execution.started", data: { sessionID: "ses_stale" } })

    // when
    await fixture.sessions.dispatch("experimental.idle", idleEvent("ses_stale"))

    // then
    expect(fixture.syntheticCalls).toHaveLength(1)
    expect(fixture.syntheticCalls[0]?.text).toBe("STOP_PROMPT_MARKER")
  })

  test("#given Stop hook blocks but synthetic admission fails #when idle fires #then the failure is contained and state resets", async () => {
    // given
    const fixture = createFixture({ syntheticError: new Error("synthetic rejected") })
    fixture.setHooks("project", {
      Stop: [commandMatcher(fixture, "*", "stop-block", "STOP_REASON", "STOP_PROMPT_MARKER")],
    })
    await fixture.start()

    // when
    await fixture.sessions.dispatch("experimental.idle", idleEvent("ses_synthetic_fail"))

    // then
    expect(fixture.syntheticCalls).toHaveLength(1)
    expect(getStopHookActive("ses_synthetic_fail")).toBe(false)
  })
})

describe("OpenCode 2 Claude Code hooks server entry wiring", () => {
  async function serverFixture(experimentalV2: boolean) {
    const fixture = createFixture()
    writeJson(join(fixture.project, ".omo", "omo.json"), { "[opencode]": {} })
    fixture.setHooks("project", {
      UserPromptSubmit: [commandMatcher(fixture, "*", "prompt-context", "SERVER_MARK")],
    })
    const sessions = createSessionHookTestHost()
    const context = unsafeTestValue<Plugin.Context>({
      app: { version: "2.5.1" },
      options: { experimentalV2 },
      location: { directory: fixture.project },
      session: sessions.session,
      tool: createToolHookTestHost().tool,
      mcp: createMcpTestHost().mcp,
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
      event: createEventBusTestHost({ directory: fixture.project }).event,
    })
    const cleanup = await opencodeV2Server.setup(context)
    onTestFinished(async () => {
      await cleanup?.()
    })
    return { fixture, sessions, cleanup }
  }

  test("#given experimentalV2 is on #when the server entry sets up and cleans up #then Claude Code hooks run and are removed", async () => {
    // given
    const { fixture, sessions, cleanup } = await serverFixture(true)

    // when
    await sessions.dispatch("prompt", promptEvent("ses_server", "hello"))
    const beforeCleanup = fixture.logs().length
    await cleanup?.()
    await sessions.dispatch("prompt", promptEvent("ses_server", "after cleanup"))

    // then
    expect(beforeCleanup).toBe(1)
    expect(fixture.logs()).toHaveLength(1)
  })

  test("#given experimentalV2 is off #when the server entry loads #then no Claude Code hooks run", async () => {
    // given
    const { fixture, sessions, cleanup } = await serverFixture(false)

    // when
    await sessions.dispatch("prompt", promptEvent("ses_server_off", "hello"))

    // then
    expect(fixture.logs()).toEqual([])
    expect(cleanup).toBeUndefined()
  })
})
