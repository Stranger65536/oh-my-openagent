import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { CallID, type Info, type ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { OhMyOpenCodeConfigSchema } from "../config"
import { SkillMcpManager, type McpClient, type McpTransport } from "../features/skill-mcp-manager"
import { setStdioClientDependenciesForTesting } from "../features/skill-mcp-manager/stdio-client"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { SKILL_MCP_TOOL_NAME, registerSkillMcpTool } from "./skill-mcp-tool"
import { registerSkillPreview, registerSkillTool } from "./skill-tool"
import { createToolHookTestHost } from "./tool-hook-test-host"

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "CLAUDE_CONFIG_DIR",
  "OPENCODE_CONFIG_DIR",
  "OMO_PROFILE",
  "OCX_PROFILE",
] as const

function configWith(overrides: Record<string, unknown> = {}): OhMyOpenCodeConfig {
  return OhMyOpenCodeConfigSchema.parse(overrides)
}

function isolateEnv(): () => void {
  const snapshot = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  const root = mkdtempSync(join(tmpdir(), "omo-v2-skill-mcp-env-"))
  const home = join(root, "home")
  const config = join(root, "config")
  for (const dir of [home, config, join(root, "data"), join(root, "cache"), join(root, "state")]) {
    mkdirSync(dir, { recursive: true })
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.XDG_CONFIG_HOME = config
  process.env.XDG_DATA_HOME = join(root, "data")
  process.env.XDG_CACHE_HOME = join(root, "cache")
  process.env.XDG_STATE_HOME = join(root, "state")
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude")
  delete process.env.OPENCODE_CONFIG_DIR
  delete process.env.OMO_PROFILE
  delete process.env.OCX_PROFILE
  return () => {
    for (const key of ENV_KEYS) {
      const value = snapshot[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
}

function tempProject(): string {
  const restoreEnv = isolateEnv()
  onTestFinished(restoreEnv)
  const project = mkdtempSync(join(tmpdir(), "omo-v2-skill-mcp-project-"))
  mkdirSync(join(project, ".omo"), { recursive: true })
  mkdirSync(join(project, ".git"), { recursive: true })
  onTestFinished(() => rmSync(project, { recursive: true, force: true }))
  return project
}

function writeSkillFile(
  project: string,
  root: string,
  name: string,
  options: { frontmatter?: string; body?: string; mcpJson?: Record<string, unknown> } = {},
) {
  const skillDir = join(project, root, name)
  mkdirSync(skillDir, { recursive: true })
  const skillPath = join(skillDir, "SKILL.md")
  const lines = ["---", `name: ${name}`, "description: Fixture skill"]
  if (options.frontmatter) lines.push(options.frontmatter)
  lines.push("---", options.body ?? `${name.toUpperCase()}_BODY`)
  writeFileSync(skillPath, lines.join("\n"))
  const mcpJsonPath = join(skillDir, "mcp.json")
  if (options.mcpJson) writeFileSync(mcpJsonPath, JSON.stringify(options.mcpJson))
  return { skillDir, skillPath, mcpJsonPath }
}

function toolContext(overrides: Partial<Record<string, unknown>> = {}): ToolContext {
  return unsafeTestValue<ToolContext>({
    sessionID: "ses-skill-mcp",
    agent: "sisyphus",
    messageID: "msg-skill-mcp",
    id: CallID.make("call-skill-mcp"),
    signal: new AbortController().signal,
    progress: async () => {},
    ...overrides,
  })
}

function createMcpHost(directory: string, options: { workspaceID?: string } = {}) {
  const tools = createToolHookTestHost()
  const events = createEventBusTestHost({
    directory,
    ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}),
  })
  const ctx = unsafeTestValue<Pick<Plugin.Context, "location" | "tool" | "event">>({
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    event: events.event,
  })
  return { ctx, tools, events }
}

async function runSkillMcp(
  tools: ReturnType<typeof createToolHookTestHost>,
  input: Record<string, unknown>,
  contextOverrides: Partial<Record<string, unknown>> = {},
) {
  const tool = tools.snapshot().get(SKILL_MCP_TOOL_NAME)
  if (!tool) throw new Error("skill_mcp tool is not registered")
  return tool.execute(input, toolContext(contextOverrides))
}

function resultText(result: Awaited<ReturnType<typeof runSkillMcp>>): string {
  if (typeof result.content !== "string") throw new Error("expected text tool content")
  return result.content
}

function createFakeManager(overrides: Record<string, unknown> = {}) {
  const calls = {
    callTool: [] as unknown[][],
    readResource: [] as unknown[][],
    getPrompt: [] as unknown[][],
    listTools: [] as unknown[][],
    listResources: [] as unknown[][],
    listPrompts: [] as unknown[][],
    disconnectSession: [] as string[],
    disconnectAll: 0,
  }
  const manager = unsafeTestValue<SkillMcpManager>({
    callTool: async (...args: unknown[]) => {
      calls.callTool.push(args)
      return {
        content: [
          { type: "text", text: "keep-me" },
          { type: "text", text: "drop-me" },
        ],
      }
    },
    readResource: async (...args: unknown[]) => {
      calls.readResource.push(args)
      return [{ uri: "mem://resource", text: "resource-text" }]
    },
    getPrompt: async (...args: unknown[]) => {
      calls.getPrompt.push(args)
      return [{ role: "user", content: { type: "text", text: "prompt-text" } }]
    },
    listTools: async (...args: unknown[]) => {
      calls.listTools.push(args)
      return [
        {
          name: "query",
          description: "Run fixture query",
          inputSchema: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"] },
        },
      ]
    },
    listResources: async (...args: unknown[]) => {
      calls.listResources.push(args)
      return [{ uri: "mem://resource", name: "resource" }]
    },
    listPrompts: async (...args: unknown[]) => {
      calls.listPrompts.push(args)
      return [{ name: "summarize", description: "Summarize fixture" }]
    },
    getEnvironmentNotice: () => "ENV_NOTICE_FIXTURE",
    disconnectSession: async (sessionID: string) => {
      calls.disconnectSession.push(sessionID)
    },
    disconnectAll: async () => {
      calls.disconnectAll += 1
    },
    ...overrides,
  })
  return { manager, calls }
}

function serverContext(directory: string, options: { preview?: boolean; workspaceID?: string } = {}) {
  const nativeTool: Info = {
    name: "skill",
    description: "Native stock skill tool",
    input: z.object({ id: z.string() }),
    output: z.object({ directory: z.string(), content: z.string() }),
    options: { codemode: false },
    async execute(input) {
      const args = unsafeTestValue<{ id?: string }>(input)
      const content = `NATIVE_SKILL:${args.id ?? ""}`
      return { content, output: { directory: "/native", content } }
    },
  }
  const tools = createToolHookTestHost([nativeTool])
  const sessions = createSessionHookTestHost()
  const events = createEventBusTestHost({ directory })
  const context = unsafeTestValue<Plugin.Context>({
    app: { version: "2.5.1" },
    options: options.preview === false ? { experimentalV2: false } : { experimentalV2: true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: sessions.session,
    permission: { async assert() {} },
    skill: { list: async () => ({ data: [] }) },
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
    event: events.event,
  })
  return { context, tools, sessions, events }
}

describe("OpenCode 2 preview skill_mcp registration", () => {
  test("#given valid config #when registered #then the V1 tool schema is added and cleanup removes it", async () => {
    const directory = tempProject()
    const host = createMcpHost(directory)
    const cleanup = await registerSkillMcpTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    const tool = host.tools.snapshot().get(SKILL_MCP_TOOL_NAME)
    expect(tool).toBeDefined()
    expect(tool?.description).toContain("cdp_url")
    const shape = unsafeTestValue<{ shape?: Record<string, unknown> }>(tool?.input).shape
    expect(Object.keys(shape ?? {}).sort()).toEqual([
      "arguments",
      "cdp_url",
      "grep",
      "mcp_name",
      "prompt_name",
      "resource_name",
      "tool_name",
    ])
    expect(host.events.subscriberCount()).toBe(1)
    const parsed = unsafeTestValue<{
      parse(input: unknown): { arguments?: unknown }
    }>(tool?.input).parse({
      mcp_name: "fixture",
      tool_name: "echo",
      arguments: { text: "HELLO", count: 2 },
    })
    expect(parsed.arguments).toEqual({ text: "HELLO", count: 2 })

    await cleanup?.()
    expect(host.tools.snapshot().get(SKILL_MCP_TOOL_NAME)).toBeUndefined()
    expect(host.tools.registeredTransforms()).toBe(0)
    expect(host.events.subscriberCount()).toBe(0)
    expect(await cleanup?.()).toBeUndefined()
  })

  test.each([
    { label: "missing config", config: undefined },
    { label: "disabled tool", config: configWith({ disabled_tools: ["skill_mcp"] }) },
    { label: "non-local workspace", config: configWith(), workspaceID: "wrk_fixture" },
  ])("#given $label #when registered #then no transform or watcher is added", async ({ config, workspaceID }) => {
    const directory = tempProject()
    const host = createMcpHost(directory, { workspaceID })

    const cleanup = await registerSkillMcpTool(host.ctx, config)

    expect(cleanup).toBeUndefined()
    expect(host.tools.registeredTransforms()).toBe(0)
    expect(host.events.subscriberCount()).toBe(0)
  })

  test("#given preview off #when server setup runs #then skill_mcp is not registered", async () => {
    const directory = tempProject()
    writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": {} }))
    const host = serverContext(directory, { preview: false })

    const cleanup = await opencodeV2Server.setup(host.context)
    try {
      expect(host.tools.snapshot().get(SKILL_MCP_TOOL_NAME)).toBeUndefined()
    } finally {
      await cleanup?.()
    }
    expect(host.tools.snapshot().get(SKILL_MCP_TOOL_NAME)).toBeUndefined()
  })

  test("#given preview on and valid config #when server setup runs #then skill_mcp registers and cleanup removes it", async () => {
    const directory = tempProject()
    writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": {} }))
    const host = serverContext(directory)

    const cleanup = await opencodeV2Server.setup(host.context)
    try {
      expect(host.tools.snapshot().get(SKILL_MCP_TOOL_NAME)).toBeDefined()
    } finally {
      await cleanup?.()
    }
    expect(host.tools.snapshot().get(SKILL_MCP_TOOL_NAME)).toBeUndefined()
    expect(host.tools.registeredTransforms()).toBe(0)
  })

  test("#given disabled skill_mcp tool #when server setup runs #then skill_mcp is not registered", async () => {
    const directory = tempProject()
    writeFileSync(
      join(directory, ".omo", "omo.json"),
      JSON.stringify({ "[opencode]": { disabled_tools: ["skill_mcp"] } }),
    )
    const host = serverContext(directory)

    const cleanup = await opencodeV2Server.setup(host.context)
    try {
      expect(host.tools.snapshot().get(SKILL_MCP_TOOL_NAME)).toBeUndefined()
    } finally {
      await cleanup?.()
    }
  })
})

describe("OpenCode 2 preview skill_mcp execution", () => {
  test("#given a file skill declaring MCP #when tool, resource and prompt operations run #then V1 arguments, cdp, grep and notices apply", async () => {
    const directory = tempProject()
    const { skillPath } = writeSkillFile(directory, ".opencode/skills", "qa-mcp", {
      frontmatter: "mcp:\n  fixture:\n    command: fixture-command\n    args: [serve]",
    })
    const host = createMcpHost(directory)
    const { manager, calls } = createFakeManager()
    const cleanup = await registerSkillMcpTool(host.ctx, configWith(), { manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    const signal = new AbortController().signal
    const toolResult = await runSkillMcp(
      host.tools,
      {
        mcp_name: "fixture",
        tool_name: "query",
        arguments: '{"sql": "select 1"}',
        grep: "keep-me",
        cdp_url: "http://localhost:9222",
      },
      { signal },
    )
    expect(resultText(toolResult)).toContain("keep-me")
    expect(resultText(toolResult)).not.toContain("drop-me")
    expect(resultText(toolResult)).toContain("ENV_NOTICE_FIXTURE")
    expect(calls.callTool).toHaveLength(1)
    expect(calls.callTool[0]?.[0]).toMatchObject({
      serverName: "fixture",
      sessionID: "ses-skill-mcp",
      skillName: "qa-mcp",
      directory,
      sourcePath: skillPath,
      sourceKind: "frontmatter",
      provenance: { kind: "project-auto" },
    })
    expect(calls.callTool[0]?.[1]).toEqual({
      config: { command: "fixture-command", args: ["serve"] },
      skillName: "qa-mcp",
    })
    expect(calls.callTool[0]?.[2]).toBe("query")
    expect(calls.callTool[0]?.[3]).toEqual({ sql: "select 1" })
    expect(calls.callTool[0]?.[4]).toEqual({ cdpUrl: "http://localhost:9222", signal })

    const resourceResult = await runSkillMcp(host.tools, {
      mcp_name: "fixture",
      resource_name: "mem://resource",
    })
    expect(resultText(resourceResult)).toContain("resource-text")
    expect(calls.readResource).toHaveLength(1)
    expect(calls.readResource[0]?.[2]).toBe("mem://resource")
    expect(calls.readResource[0]?.[3]).toEqual({ signal: expect.any(AbortSignal) })

    const promptResult = await runSkillMcp(host.tools, {
      mcp_name: "fixture",
      prompt_name: "summarize",
      arguments: { text: 5 },
    })
    expect(resultText(promptResult)).toContain("prompt-text")
    expect(calls.getPrompt[0]?.[2]).toBe("summarize")
    expect(calls.getPrompt[0]?.[3]).toEqual({ text: "5" })
  })

  test("#given fixture outputs #when grep matches no lines #then the V1 no-match marker is returned", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-grep", {
      frontmatter: "mcp:\n  fixture:\n    command: fixture-command",
    })
    const host = createMcpHost(directory)
    const { manager } = createFakeManager({
      callTool: async () => ({ content: [{ type: "text", text: "keep-me" }] }),
    })
    const cleanup = await registerSkillMcpTool(host.ctx, configWith(), { manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    const result = await runSkillMcp(host.tools, {
      mcp_name: "fixture",
      tool_name: "query",
      grep: "not-present",
    })

    expect(resultText(result)).toContain("[grep] No lines matched pattern: not-present")
  })

  test("#given invalid operation or arguments #when skill_mcp runs #then V1 validation errors are thrown", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-invalid", {
      frontmatter: "mcp:\n  fixture:\n    command: fixture-command",
    })
    const host = createMcpHost(directory)
    const { manager } = createFakeManager()
    const cleanup = await registerSkillMcpTool(host.ctx, configWith(), { manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkillMcp(host.tools, { mcp_name: "fixture" })).rejects.toThrow(/Missing operation/)
    await expect(runSkillMcp(host.tools, { mcp_name: "fixture", tool_name: "a", resource_name: "b" })).rejects.toThrow(
      /Multiple operations/,
    )
    await expect(
      runSkillMcp(host.tools, { mcp_name: "fixture", tool_name: "a", arguments: "not valid json" }),
    ).rejects.toThrow(/Invalid arguments JSON/)
  })

  test("#given missing and builtin MCP names #when skill_mcp runs #then V1 hints and available server list are returned", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-hints", {
      frontmatter: "mcp:\n  fixture:\n    command: fixture-command",
    })
    const host = createMcpHost(directory)
    const { manager } = createFakeManager()
    const cleanup = await registerSkillMcpTool(host.ctx, configWith(), { manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkillMcp(host.tools, { mcp_name: "unknown", tool_name: "x" })).rejects.toThrow(
      /"fixture" from skill "qa-hints"/,
    )
    await expect(runSkillMcp(host.tools, { mcp_name: "unknown", tool_name: "x" })).rejects.toThrow(
      /Load the skill first/,
    )
    await expect(runSkillMcp(host.tools, { mcp_name: "context7", tool_name: "x" })).rejects.toThrow(/builtin MCP/)
    await expect(runSkillMcp(host.tools, { mcp_name: "context7", tool_name: "x" })).rejects.toThrow(
      /do not retry this builtin through skill_mcp/,
    )
  })

  test("#given an MCP tool error #when grep would hide its content #then the tool call still rejects", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-error", {
      frontmatter: "mcp:\n  fixture:\n    command: fixture-command",
    })
    const host = createMcpHost(directory)
    const { manager } = createFakeManager({
      callTool: async () => ({
        content: [{ type: "text", text: "Not connected: synthetic tool failure" }],
        isError: true,
        structuredContent: { code: "fixture-failure" },
      }),
    })
    const cleanup = await registerSkillMcpTool(host.ctx, configWith(), { manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(
      runSkillMcp(host.tools, {
        mcp_name: "fixture",
        tool_name: "fail",
        grep: "cannot-match",
      }),
    ).rejects.toThrow("fixture-failure")
  })

  test("#given sidecar mcp.json #when skill_mcp resolves the server #then sidecar wins and the skill body is not read", async () => {
    const directory = tempProject()
    const { skillPath, mcpJsonPath } = writeSkillFile(directory, ".opencode/skills", "qa-sidecar", {
      frontmatter: "mcp:\n  frontmatter-only:\n    command: front-command",
      body: "SIDECAR_BODY_MARKER",
      mcpJson: { mcpServers: { sidecar: { command: "sidecar-command", args: ["serve"] } } },
    })
    const host = createMcpHost(directory)
    const { manager, calls } = createFakeManager()
    const readFileSpy = spyOn(fs, "readFileSync")
    onTestFinished(() => readFileSpy.mockRestore())
    const cleanup = await registerSkillMcpTool(host.ctx, configWith(), { manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    const result = await runSkillMcp(host.tools, { mcp_name: "sidecar", tool_name: "query" })
    expect(resultText(result)).toContain("keep-me")
    expect(calls.callTool[0]?.[0]).toMatchObject({
      sourceKind: "sidecar",
      sourcePath: mcpJsonPath,
    })
    expect(calls.callTool[0]?.[1]).toEqual({
      config: { command: "sidecar-command", args: ["serve"] },
      skillName: "qa-sidecar",
    })
    const bodyReads = readFileSpy.mock.calls.filter(([path]) => path === skillPath)
    expect(bodyReads).toHaveLength(0)
    await expect(runSkillMcp(host.tools, { mcp_name: "frontmatter-only", tool_name: "query" })).rejects.toThrow(
      /not found/,
    )
  })

  test("#given a builtin playwright skill #when skill_mcp resolves it #then its builtin MCP config is available", async () => {
    const directory = tempProject()
    const host = createMcpHost(directory)
    const { manager, calls } = createFakeManager()
    const cleanup = await registerSkillMcpTool(host.ctx, configWith(), { manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    const result = await runSkillMcp(host.tools, { mcp_name: "playwright", tool_name: "browser_navigate" })

    expect(resultText(result)).toContain("keep-me")
    expect(calls.callTool[0]?.[0]).toMatchObject({
      serverName: "playwright",
      skillName: "playwright",
      scope: "builtin",
    })
    expect(calls.callTool[0]?.[1]).toEqual({
      config: expect.objectContaining({ command: "npx", args: expect.arrayContaining(["@playwright/mcp@latest"]) }),
      skillName: "playwright",
    })
  })

  test("#given config from entry with frontmatter mcp #when skill_mcp resolves servers #then V1 config-entry behavior exposes no MCP config", async () => {
    const directory = tempProject()
    writeFileSync(
      join(directory, "qa-from-mcp.md"),
      "---\nname: qa-from-mcp\ndescription: From fixture\nmcp:\n  from-only:\n    command: from-command\n---\nFROM_BODY\n",
    )
    const host = createMcpHost(directory)
    const { manager } = createFakeManager()
    const cleanup = await registerSkillMcpTool(
      host.ctx,
      configWith({ skills: { "qa-from-mcp": { from: "qa-from-mcp.md", description: "From fixture" } } }),
      { manager },
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkillMcp(host.tools, { mcp_name: "from-only", tool_name: "x" })).rejects.toThrow(/not found/)
  })

  test("#given disabled and enable-allowlisted skills #when skill_mcp resolves servers #then only active skills are searched", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-disabled-mcp", {
      frontmatter: "mcp:\n  disabled-server:\n    command: fixture-command",
    })
    writeSkillFile(directory, ".opencode/skills", "qa-enabled-mcp", {
      frontmatter: "mcp:\n  enabled-server:\n    command: fixture-command",
    })
    const host = createMcpHost(directory)
    const { manager } = createFakeManager()
    const cleanup = await registerSkillMcpTool(
      host.ctx,
      configWith({
        disabled_skills: ["qa-disabled-mcp"],
        skills: { enable: ["qa-enabled-mcp"] },
      }),
      { manager },
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkillMcp(host.tools, { mcp_name: "disabled-server", tool_name: "x" })).rejects.toThrow(/not found/)
    await expect(runSkillMcp(host.tools, { mcp_name: "enabled-server", tool_name: "x" })).resolves.toBeDefined()
  })

  test("#given declaration changes on disk #when revalidation runs #then the fresh declaration is returned or fails closed", async () => {
    const directory = tempProject()
    const { skillPath } = writeSkillFile(directory, ".opencode/skills", "qa-revalidate", {
      frontmatter: "mcp:\n  fixture:\n    command: before-command",
    })
    let capturedInfo: Record<string, unknown> | undefined
    const host = createMcpHost(directory)
    const { manager } = createFakeManager({
      callTool: async (info: Record<string, unknown>) => {
        capturedInfo = info
        return { content: [] }
      },
    })
    const cleanup = await registerSkillMcpTool(host.ctx, configWith(), { manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    await runSkillMcp(host.tools, { mcp_name: "fixture", tool_name: "query" })
    const revalidate = capturedInfo?.revalidateDeclaration as
      (() => Promise<{ config: { command?: string }; sourceKind: string } | undefined>) | undefined
    expect(typeof revalidate).toBe("function")
    expect(await revalidate?.()).toMatchObject({ config: { command: "before-command" }, sourceKind: "frontmatter" })
    writeFileSync(
      skillPath,
      "---\nname: qa-revalidate\ndescription: Fixture skill\nmcp:\n  fixture:\n    command: after-command\n---\nBODY\n",
    )
    expect(await revalidate?.()).toMatchObject({ config: { command: "after-command" }, sourceKind: "frontmatter" })
    writeFileSync(skillPath, "---\nname: qa-revalidate\ndescription: Fixture skill\n---\nBODY\n")
    expect(await revalidate?.()).toBeUndefined()
  })

  test("#given a user opencode skills.paths skill #when skill_mcp resolves it #then user provenance is passed to the manager", async () => {
    const directory = tempProject()
    const home = process.env.HOME
    const configHome = process.env.XDG_CONFIG_HOME
    if (!home || !configHome) throw new Error("isolated env missing HOME or XDG_CONFIG_HOME")
    const hostSkillDir = join(home, ".omo", "agent", "skills", "qa-host-mcp")
    mkdirSync(hostSkillDir, { recursive: true })
    const hostSkillPath = join(hostSkillDir, "SKILL.md")
    writeFileSync(
      hostSkillPath,
      "---\nname: qa-host-mcp\ndescription: Host skill\nmcp:\n  host-fixture:\n    command: fixture-command\n---\nHOST_BODY\n",
    )
    const opencodeConfigDir = join(configHome, "opencode")
    mkdirSync(opencodeConfigDir, { recursive: true })
    writeFileSync(join(opencodeConfigDir, "opencode.json"), JSON.stringify({ skills: { paths: [hostSkillDir] } }))
    const host = createMcpHost(directory)
    const { manager, calls } = createFakeManager()
    const cleanup = await registerSkillMcpTool(host.ctx, configWith(), { manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    await runSkillMcp(host.tools, { mcp_name: "host-fixture", tool_name: "query" })

    expect(calls.callTool[0]?.[0]).toMatchObject({
      serverName: "host-fixture",
      skillName: "qa-host-mcp",
      scope: "config",
      sourcePath: hostSkillPath,
      hostUserTrusted: false,
      provenance: { kind: "user" },
    })
  })

  test("#given session deletion event #when it arrives #then only that session is disconnected", async () => {
    const directory = tempProject()
    const host = createMcpHost(directory)
    const { manager, calls } = createFakeManager()
    const cleanup = await registerSkillMcpTool(host.ctx, configWith(), { manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    await host.events.emitAndWait(
      { type: "session.deleted", data: { sessionID: "ses-other" } },
      {
        directory: "/somewhere-else",
      },
    )
    await host.events.emitAndWait({ type: "session.deleted", data: { sessionID: "ses-deleted" } })
    expect(calls.disconnectSession).toEqual(["ses-deleted"])
    expect(calls.disconnectAll).toBe(0)
  })
})

describe("OpenCode 2 preview skill_mcp manager lifecycle", () => {
  test("#given a project skill MCP env reference #when the server connects #then V1 env policy withholds the value and returns the grant notice", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-env", {
      frontmatter: 'mcp:\n  fixture:\n    command: fixture-command\n    env:\n      AUTH: "${QA_MCP_TOKEN}"',
    })
    const oldToken = process.env.QA_MCP_TOKEN
    process.env.QA_MCP_TOKEN = "synthetic-qa-token-value"
    onTestFinished(() => {
      if (oldToken === undefined) delete process.env.QA_MCP_TOKEN
      else process.env.QA_MCP_TOKEN = oldToken
    })
    const transportEnvs: Array<Record<string, string> | undefined> = []
    setStdioClientDependenciesForTesting({
      createClient: (): McpClient => ({
        connect: async () => {},
        close: async () => {},
        listTools: async () => ({ tools: [] }),
        listResources: async () => ({ resources: [] }),
        listPrompts: async () => ({ prompts: [] }),
        callTool: async () => ({ content: [{ type: "text", text: "ENV_OK" }] }),
        readResource: async () => ({ contents: [] }),
        getPrompt: async () => ({ messages: [] }),
      }),
      createTransport: (options): McpTransport => {
        transportEnvs.push(options.env as Record<string, string> | undefined)
        return { start: async () => {}, send: async () => {}, close: async () => {} }
      },
    })
    onTestFinished(() => setStdioClientDependenciesForTesting())
    const host = createMcpHost(directory)
    const cleanup = await registerSkillMcpTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    const result = await runSkillMcp(host.tools, { mcp_name: "fixture", tool_name: "query" })

    expect(transportEnvs[0]?.AUTH).toBe("${QA_MCP_TOKEN}")
    expect(resultText(result)).toContain("ENV_OK")
    expect(resultText(result)).toContain("QA_MCP_TOKEN")
    expect(resultText(result)).toContain("/omo-mcp-env-grant")
    expect(resultText(result)).not.toContain("synthetic-qa-token-value")
  })

  test("#given two sessions and one skill server #when sessions are isolated, deleted and cleaned up #then clients close per session and on dispose", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-live", {
      frontmatter: "mcp:\n  fixture:\n    command: fixture-command",
    })
    const transports: Array<{ close: ReturnType<typeof spyOn> }> = []
    const clients: Array<{ close: ReturnType<typeof spyOn> }> = []
    const makeClient = (): McpClient => {
      const client: McpClient = {
        connect: async () => {},
        close: async () => {},
        listTools: async () => ({ tools: [] }),
        listResources: async () => ({ resources: [] }),
        listPrompts: async () => ({ prompts: [] }),
        callTool: async () => ({ content: [{ type: "text", text: "LIVE_OK" }] }),
        readResource: async () => ({ contents: [] }),
        getPrompt: async () => ({ messages: [] }),
      }
      const close = spyOn(client, "close")
      clients.push({ close })
      return client
    }
    setStdioClientDependenciesForTesting({
      createClient: makeClient,
      createTransport: (): McpTransport => {
        const transport: McpTransport = {
          start: async () => {},
          send: async () => {},
          close: async () => {},
        }
        const close = spyOn(transport, "close")
        transports.push({ close })
        return transport
      },
    })
    onTestFinished(() => setStdioClientDependenciesForTesting())
    const host = createMcpHost(directory)
    const cleanup = await registerSkillMcpTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    await runSkillMcp(host.tools, { mcp_name: "fixture", tool_name: "query" }, { sessionID: "ses-a" })
    await runSkillMcp(host.tools, { mcp_name: "fixture", tool_name: "query" }, { sessionID: "ses-a" })
    expect(transports).toHaveLength(1)
    await runSkillMcp(host.tools, { mcp_name: "fixture", tool_name: "query" }, { sessionID: "ses-b" })
    expect(transports).toHaveLength(2)

    await host.events.emitAndWait({ type: "session.deleted", data: { sessionID: "ses-a" } })
    expect(clients[0]?.close).toHaveBeenCalledTimes(1)
    expect(transports[0]?.close).toHaveBeenCalledTimes(1)
    expect(clients[1]?.close).not.toHaveBeenCalled()
    expect(transports[1]?.close).not.toHaveBeenCalled()

    await cleanup?.()
    expect(clients[1]?.close).toHaveBeenCalledTimes(1)
    expect(transports[1]?.close).toHaveBeenCalledTimes(1)
    expect(host.events.subscriberCount()).toBe(0)
  })
})

describe("OpenCode 2 preview skill tool MCP capability append", () => {
  function createSkillToolHost(directory: string) {
    const native: Info = {
      name: "skill",
      description: "Native stock skill tool",
      input: z.object({ id: z.string() }),
      output: z.object({ directory: z.string(), content: z.string() }),
      options: { codemode: false },
      async execute() {
        return { content: "NATIVE", output: { directory: "/native", content: "NATIVE" } }
      },
    }
    const tools = createToolHookTestHost([native])
    const sessions = createSessionHookTestHost()
    const permissionCalls: unknown[] = []
    const permission = {
      async assert(input: unknown) {
        permissionCalls.push(input)
      },
    }
    const ctx = unsafeTestValue<Pick<Plugin.Context, "location" | "tool" | "session" | "permission">>({
      location: { directory },
      tool: tools.tool,
      session: sessions.session,
      permission,
    })
    return { ctx, tools, sessions, permissionCalls }
  }

  async function runSkill(tools: ReturnType<typeof createToolHookTestHost>, input: Record<string, unknown>) {
    const tool = tools.snapshot().get("skill")
    if (!tool) throw new Error("skill tool is not registered")
    return tool.execute(input, toolContext())
  }

  test("#given a file skill with MCP config #when invoked #then permission precedes V1 capability append", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-skill-mcp", {
      frontmatter: "mcp:\n  fixture:\n    command: fixture-command",
      body: "SKILL_BODY_MARKER",
    })
    const host = createSkillToolHost(directory)
    const order: string[] = []
    const { manager, calls } = createFakeManager()
    const listTools = manager.listTools.bind(manager)
    manager.listTools = async (...args: unknown[]) => {
      order.push("listTools")
      return listTools(...(args as Parameters<typeof listTools>))
    }
    host.ctx.permission = {
      async assert() {
        order.push("permission")
      },
    }
    const cleanup = await registerSkillTool(host.ctx, configWith(), { mcpManager: manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    const result = await runSkill(host.tools, { name: "qa-skill-mcp" })
    const text = typeof result.content === "string" ? result.content : ""

    expect(text).toContain("SKILL_BODY_MARKER")
    expect(text).toContain("## Available MCP Servers")
    expect(text).toContain("### fixture")
    expect(text).toContain("query")
    expect(text).toContain("inputSchema")
    expect(text).toContain("mem://resource")
    expect(text).toContain("summarize")
    expect(text).toContain('Use `skill_mcp` tool with `mcp_name="fixture"` to invoke.')
    expect(text).toContain("ENV_NOTICE_FIXTURE")
    expect(order).toEqual(["permission", "listTools"])
    expect(calls.listResources).toHaveLength(1)
    expect(calls.listPrompts).toHaveLength(1)
    expect(calls.listTools[0]?.[0]).toMatchObject({
      serverName: "fixture",
      sessionID: "ses-skill-mcp",
      skillName: "qa-skill-mcp",
      directory,
      sourceKind: "frontmatter",
    })
  })

  test("#given permission is denied #when the skill is invoked #then capability discovery never runs", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-denied-mcp", {
      frontmatter: "mcp:\n  fixture:\n    command: fixture-command",
      body: "DENIED_BODY",
    })
    const host = createSkillToolHost(directory)
    host.ctx.permission = {
      async assert() {
        throw new Error("Permission denied: skill")
      },
    }
    const { manager, calls } = createFakeManager()
    const cleanup = await registerSkillTool(host.ctx, configWith(), { mcpManager: manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host.tools, { name: "qa-denied-mcp" })).rejects.toThrow("Permission denied: skill")
    expect(calls.listTools).toHaveLength(0)
  })

  test("#given a config from skill with frontmatter mcp #when invoked #then V1 config-entry behavior appends no capabilities", async () => {
    const directory = tempProject()
    writeFileSync(
      join(directory, "qa-from-skill.md"),
      "---\nname: qa-from-skill\ndescription: From skill\nmcp:\n  fixture:\n    command: fixture-command\n---\nFROM_BODY\n",
    )
    const host = createSkillToolHost(directory)
    const { manager, calls } = createFakeManager()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-from-skill": { from: "qa-from-skill.md", description: "From skill" } } }),
      { mcpManager: manager },
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    const result = await runSkill(host.tools, { name: "qa-from-skill" })
    const text = typeof result.content === "string" ? result.content : ""

    expect(text).toContain("FROM_BODY")
    expect(text).not.toContain("## Available MCP Servers")
    expect(calls.listTools).toHaveLength(0)
  })

  test("#given capability listing fails #when the skill is invoked #then V1 failure handling still returns the body with a server section", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-fail-mcp", {
      frontmatter: "mcp:\n  fixture:\n    command: fixture-command",
      body: "FAIL_SKILL_BODY",
    })
    const host = createSkillToolHost(directory)
    const { manager } = createFakeManager({
      listTools: async () => {
        throw new Error("synthetic capability failure")
      },
      listResources: async () => [],
      listPrompts: async () => [],
    })
    const cleanup = await registerSkillTool(host.ctx, configWith(), { mcpManager: manager })
    onTestFinished(async () => {
      await cleanup?.()
    })

    const result = await runSkill(host.tools, { name: "qa-fail-mcp" })
    const text = typeof result.content === "string" ? result.content : ""

    expect(text).toContain("FAIL_SKILL_BODY")
    expect(text).toContain("### fixture")
    expect(text).toContain("*No capabilities discovered*")
  })

  test("#given a context description request #when the hook runs #then MCP capabilities stay out of the descriptor description", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-desc-mcp", {
      frontmatter: "mcp:\n  fixture:\n    command: fixture-command",
    })
    const host = createSkillToolHost(directory)
    const { manager, calls } = createFakeManager()
    const cleanup = await registerSkillTool(host.ctx, configWith(), { mcpManager: manager })
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = unsafeTestValue<SessionContext>({
      sessionID: "ses-skill-mcp",
      agent: "sisyphus",
      model: { providerID: "fixture", id: "worker" },
      system: [],
      messages: [],
      options: {},
      tools: { skill: { description: "native", input: { type: "object" } } },
    })

    await host.sessions.dispatch("context", event)

    expect(event.tools.skill?.description).toContain("<name>/qa-desc-mcp</name>")
    expect(event.tools.skill?.description).not.toContain("## Available MCP Servers")
    expect(calls.listTools).toHaveLength(0)
  })

  test("#given shared preview registration #when a skill lists capabilities then skill_mcp calls #then one manager client is reused and cleanup removes both tools", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-shared", {
      frontmatter: "mcp:\n  fixture:\n    command: fixture-command",
      body: "SHARED_BODY",
    })
    const transports: Array<{ close: ReturnType<typeof spyOn> }> = []
    const makeClient = (): McpClient => ({
      connect: async () => {},
      close: async () => {},
      listTools: async () => ({ tools: [{ name: "query", inputSchema: { type: "object" } }] }),
      listResources: async () => ({ resources: [{ uri: "mem://shared" }] }),
      listPrompts: async () => ({ prompts: [{ name: "summarize" }] }),
      callTool: async () => ({ content: [{ type: "text", text: "SHARED_MCP_OK" }] }),
      readResource: async () => ({ contents: [] }),
      getPrompt: async () => ({ messages: [] }),
    })
    setStdioClientDependenciesForTesting({
      createClient: makeClient,
      createTransport: (): McpTransport => {
        const transport: McpTransport = { start: async () => {}, send: async () => {}, close: async () => {} }
        transports.push({ close: spyOn(transport, "close") })
        return transport
      },
    })
    onTestFinished(() => setStdioClientDependenciesForTesting())
    const host = createSkillToolHost(directory)
    const events = createEventBusTestHost({ directory })
    const ctx = unsafeTestValue<Plugin.Context>({
      location: { directory },
      tool: host.tools.tool,
      session: host.sessions.session,
      permission: host.ctx.permission,
      event: events.event,
    })
    const cleanup = await registerSkillPreview(ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    const skillResult = await runSkill(host.tools, { name: "qa-shared" })
    expect(typeof skillResult.content === "string" ? skillResult.content : "").toContain("## Available MCP Servers")
    expect(transports).toHaveLength(1)
    const mcpResult = await runSkillMcp(host.tools, { mcp_name: "fixture", tool_name: "query" })
    expect(resultText(mcpResult)).toContain("SHARED_MCP_OK")
    expect(transports).toHaveLength(1)

    await cleanup?.()
    expect(host.tools.snapshot().get(SKILL_MCP_TOOL_NAME)).toBeUndefined()
    expect(transports[0]?.close).toHaveBeenCalledTimes(1)
  })
})
