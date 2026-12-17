import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { CallID, type Info, type ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { OhMyOpenCodeConfig } from "../config"
import { OhMyOpenCodeConfigSchema } from "../config"
import { createLookAt } from "../tools/look-at/tools"
import { clearVisionCapableModelsCache } from "../shared/vision-capable-models-cache"
import { createMcpTestHost } from "./mcp-test-host"
import { registerLookAtTool } from "./look-at-tool"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"

type V2Message = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type V2Session = ReturnType<typeof createFakeLookAtSession>
type ModelRefFixture = { providerID: string; id: string; variant?: string }
type CatalogModel = {
  providerID: string
  id: string
  enabled: boolean
  variants: Array<{ id: string }>
  capabilities: { tools: boolean; input: string[]; output: string[] }
  name: string
  modelID: string
  type: "chat"
}

const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

const originalIsolationEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
  OMO_PROFILE: process.env.OMO_PROFILE,
  OCX_PROFILE: process.env.OCX_PROFILE,
} as const

function isolateHome(directory: string): () => void {
  const home = join(directory, "home")
  mkdirSync(home, { recursive: true })
  const names = Object.keys(originalIsolationEnv) as Array<keyof typeof originalIsolationEnv>
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.OPENCODE_CONFIG_DIR
  delete process.env.OMO_PROFILE
  delete process.env.OCX_PROFILE
  return () => {
    for (const name of names) {
      const value = originalIsolationEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function catalogModel(providerID: string, id: string, variantIds: string[] = []): CatalogModel {
  return unsafeTestValue<CatalogModel>({
    providerID,
    id,
    modelID: id,
    name: id,
    type: "chat",
    enabled: true,
    variants: variantIds.map((variant) => ({ id: variant })),
    capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
  })
}

function assistantMessage(created: number, content: unknown[], extra: Record<string, unknown> = {}): V2Message {
  return unsafeTestValue<V2Message>({
    id: `msg_assistant_${created}`,
    type: "assistant",
    time: { created },
    agent: "multimodal-looker",
    model: { id: "vision-model", providerID: "fixture" },
    content,
    ...extra,
  })
}

function idleMessage(outcome: "succeeded" | "failed" | "interrupted", extra: Record<string, unknown> = {}): V2Message {
  return unsafeTestValue<V2Message>({
    id: `msg_idle_${outcome}`,
    type: "idle",
    time: { created: 999 },
    outcome,
    ...extra,
  })
}

function defaultContext(): V2Message[] {
  return [
    unsafeTestValue<V2Message>({
      id: "msg_user_1",
      type: "user",
      time: { created: 1 },
      text: "Analyze this file/image and extract the requested information.",
    }),
    assistantMessage(2, [{ type: "text", text: "analyzed result" }]),
    idleMessage("succeeded"),
  ]
}

function createFakeLookAtSession() {
  const state = {
    agentModel: { providerID: "fixture", id: "vision-model", variant: "low" } as ModelRefFixture | undefined,
    agentGetError: undefined as unknown,
    agentGetImpl: undefined as
      ((input: { agentID: string; location?: { directory?: string } }) => Promise<unknown>) | undefined,
    models: [] as CatalogModel[],
    modelListError: undefined as unknown,
    createError: undefined as unknown,
    promptError: undefined as unknown,
    waitError: undefined as unknown,
    waitImpl: undefined as
      ((input: { sessionID: string }, options?: { signal?: AbortSignal }) => Promise<void>) | undefined,
    contextError: undefined as unknown,
    contextMessages: defaultContext(),
    interruptError: undefined as unknown,
    childSessionID: "ses_child",
  }
  const calls = {
    agentGet: [] as Array<{ agentID: string; location?: { directory?: string } }>,
    modelList: [] as Array<Record<string, unknown> | undefined>,
    create: [] as Array<Record<string, unknown>>,
    prompt: [] as Array<Record<string, unknown>>,
    wait: [] as Array<{ input: { sessionID: string }; options?: { signal?: AbortSignal } }>,
    context: [] as Array<{ sessionID: string }>,
    interrupt: [] as Array<{ sessionID: string }>,
  }
  const hooks = createSessionHookTestHost()
  const session = {
    ...hooks.session,
    async create(input: Record<string, unknown>) {
      calls.create.push(input)
      if (state.createError !== undefined) throw state.createError
      return unsafeTestValue({
        id: state.childSessionID,
        parentID: input.parentID,
        agent: input.agent,
        model: input.model,
        location: input.location,
        time: { created: 1, updated: 1 },
      })
    },
    async prompt(input: Record<string, unknown>) {
      calls.prompt.push(input)
      if (state.promptError !== undefined) throw state.promptError
      return { id: "msg_prompt" }
    },
    async wait(input: { sessionID: string }, options?: { signal?: AbortSignal }) {
      calls.wait.push({ input, options })
      if (state.waitImpl) return state.waitImpl(input, options)
      if (state.waitError !== undefined) throw state.waitError
    },
    async context(input: { sessionID: string }) {
      calls.context.push(input)
      if (state.contextError !== undefined) throw state.contextError
      return state.contextMessages
    },
    async interrupt(input: { sessionID: string }) {
      calls.interrupt.push(input)
      if (state.interruptError !== undefined) throw state.interruptError
      return { interrupted: true }
    },
  }
  return { state, calls, session }
}

function createLookAtHost(directory: string) {
  const tools = createToolHookTestHost()
  const fake = createFakeLookAtSession()
  const ctx = unsafeTestValue<Plugin.Context>({
    app: { version: "2.5.1" },
    options: { experimentalV2: true },
    location: { directory },
    tool: tools.tool,
    session: fake.session,
    mcp: createMcpTestHost().mcp,
    agent: {
      async get(input: { agentID: string; location?: { directory?: string } }) {
        fake.calls.agentGet.push(input)
        if (fake.state.agentGetError !== undefined) throw fake.state.agentGetError
        if (fake.state.agentGetImpl) return await fake.state.agentGetImpl(input)
        return {
          data: unsafeTestValue({
            id: "multimodal-looker",
            name: "multimodal-looker",
            mode: "subagent",
            hidden: false,
            permissions: [],
            ...(fake.state.agentModel === undefined ? {} : { model: fake.state.agentModel }),
          }),
        }
      },
      async transform() {
        return { async dispose() {} }
      },
    },
    model: {
      async list(input?: Record<string, unknown>) {
        fake.calls.modelList.push(input)
        if (fake.state.modelListError !== undefined) throw fake.state.modelListError
        return { data: fake.state.models }
      },
      async default() {
        return { data: null }
      },
    },
    event: {
      async *subscribe() {
        yield* []
      },
    },
  })
  return { ...fake, tools, ctx }
}

function toolContext(signal: AbortSignal = new AbortController().signal): ToolContext {
  return unsafeTestValue<ToolContext>({
    sessionID: "ses_parent",
    agent: "build",
    messageID: "msg_parent",
    id: CallID.make("call-look-at"),
    signal,
    progress: async () => {},
  })
}

async function runTool(
  tools: ReturnType<typeof createToolHookTestHost>,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const definition = tools.snapshot().get("look_at")
  if (!definition) throw new Error("look_at is not registered")
  const result = await definition.execute(input, toolContext(signal))
  return typeof result.content === "string" ? result.content : JSON.stringify(result.content)
}

function tempProject(options: { config?: unknown; experimentalV2?: boolean; workspaceID?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-lookat-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? { "[opencode]": {} }))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return { root, directory, ...options }
}

async function mountedServer(options: Parameters<typeof tempProject>[0] = {}) {
  const fixture = tempProject(options)
  const restoreHome = isolateHome(fixture.root)
  onTestFinished(restoreHome)
  const host = createLookAtHost(fixture.directory)
  const context = unsafeTestValue<Plugin.Context>({
    ...host.ctx,
    location: {
      directory: fixture.directory,
      ...(fixture.workspaceID ? { workspaceID: fixture.workspaceID } : {}),
    },
    options: { experimentalV2: fixture.experimentalV2 ?? true },
  })
  const cleanup = await opencodeV2Server.setup(context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { ...fixture, ...host, context, cleanup }
}

function configWith(extra: Record<string, unknown> = {}): OhMyOpenCodeConfig {
  return OhMyOpenCodeConfigSchema.parse(extra)
}

function deferred<T>() {
  return Promise.withResolvers<T>()
}

describe("OpenCode 2 preview look_at tool", () => {
  test("#when look_at is registered #then its description and argument schema match V1", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const preview = host.tools.snapshot().get("look_at")
    const v1 = createLookAt(unsafeTestValue({ directory: fixture.directory }))

    // then
    expect(preview).toBeDefined()
    expect(preview?.name).toBe("look_at")
    expect(preview?.description).toBe(v1.description)
    expect(preview?.options?.codemode).toBe(false)
    const previewSchema = z.toJSONSchema(preview?.input as z.ZodType) as {
      properties?: Record<string, { type?: string; description?: string; items?: { type?: string } }>
      required?: string[]
    }
    const v1Schema = z.toJSONSchema(z.object(v1.args as Record<string, z.ZodType>)) as typeof previewSchema
    for (const [key, property] of Object.entries(v1Schema.properties ?? {})) {
      property.description = Reflect.get(v1.args[key as keyof typeof v1.args] as object, "description")
    }
    expect(previewSchema).toEqual(v1Schema)
    expect(previewSchema.required).toEqual(["goal"])
    expect(Object.keys(previewSchema.properties ?? {}).sort()).toEqual([
      "file_path",
      "file_paths",
      "goal",
      "image_data",
      "image_data_list",
    ])
    expect(previewSchema.properties?.file_paths?.items?.type).toBe("string")
    expect(previewSchema.properties?.image_data_list?.items?.type).toBe("string")
  })

  test.each([
    {
      label: "missing inputs",
      input: { goal: "inspect" },
      error: "Error: Must provide at least one of 'file_path', 'file_paths', 'image_data', or 'image_data_list'.",
    },
    {
      label: "missing goal",
      input: { file_path: "/tmp/a.png" },
      error: "Error: Missing required parameter 'goal'.",
    },
    {
      label: "remote file_path",
      input: { file_path: "https://example.com/a.png", goal: "inspect" },
      error: "Error: Remote URLs are not supported for file_paths. Download the file first or use a local path.",
    },
    {
      label: "remote file_paths",
      input: { file_paths: ["http://example.com/a.png"], goal: "inspect" },
      error: "Error: Remote URLs are not supported for file_paths. Download the file first or use a local path.",
    },
    {
      label: "both file_path and file_paths",
      input: { file_path: "/tmp/a.png", file_paths: ["/tmp/b.png"], goal: "inspect" },
      error: "Error: Provide either 'file_path' or 'file_paths', not both.",
    },
    {
      label: "empty file_paths entry",
      input: { file_paths: [""], goal: "inspect" },
      error: "Error: 'file_paths' must contain only non-empty local file paths.",
    },
  ])(
    "#when arguments are invalid ($label) #then validation fails before creating a child session",
    async ({ input, error }) => {
      // given
      const fixture = tempProject()
      const host = createLookAtHost(fixture.directory)
      const cleanup = await registerLookAtTool(host.ctx, configWith())
      onTestFinished(() => cleanup?.())

      // when
      const result = await runTool(host.tools, input)

      // then
      expect(result.startsWith(error)).toBe(true)
      expect(host.calls.create).toEqual([])
      expect(host.calls.prompt).toEqual([])
    },
  )

  test("#when invoked with file_path, image_data and path alias #then it creates the child session and sends V2 file attachments", async () => {
    // given
    const fixture = tempProject()
    const imagePath = join(fixture.directory, "tiny.png")
    writeFileSync(imagePath, Buffer.from(PNG_DATA_URL.split(",")[1]!, "base64"))
    const host = createLookAtHost(fixture.directory)
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { file_path: imagePath, goal: "describe screenshot" })

    // then
    expect(result).toBe("analyzed result")
    expect(host.calls.create).toEqual([
      {
        parentID: "ses_parent",
        title: "look_at: describe screenshot",
        agent: "multimodal-looker",
        model: { providerID: "fixture", id: "vision-model", variant: "low" },
        location: { directory: fixture.directory },
        permissions: [{ action: "*", resource: "*", effect: "deny" }],
      },
    ])
    expect(host.calls.prompt).toHaveLength(1)
    const prompt = host.calls.prompt[0]!
    expect(prompt.sessionID).toBe("ses_child")
    expect(prompt.text).toContain("describe screenshot")
    expect(prompt.files).toEqual([
      {
        uri: expect.stringMatching(/^file:\/\/\/.*tiny\.png$/),
        source: { type: "uri", uri: expect.stringMatching(/^file:\/\/\/.*tiny\.png$/) },
        name: "tiny.png",
      },
    ])
    expect(host.calls.wait).toHaveLength(1)
    expect(host.calls.wait[0]?.input).toEqual({ sessionID: "ses_child" })
    expect(host.calls.context).toEqual([{ sessionID: "ses_child" }])
  })

  test("#when invoked with image_data #then it sends an inline data URL file attachment and clipboard name", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "describe clipboard" })

    // then
    expect(result).toBe("analyzed result")
    const prompt = host.calls.prompt[0]!
    expect(prompt.files).toEqual([{ uri: PNG_DATA_URL, source: { type: "inline" }, name: "clipboard-image.png" }])
  })

  test("#when JSON and multiple files are provided #then JSON is appended as prompt text and not attached as a file", async () => {
    // given
    const fixture = tempProject()
    const imagePath = join(fixture.directory, "one.png")
    const jsonPath = join(fixture.directory, "data.json")
    writeFileSync(imagePath, Buffer.from(PNG_DATA_URL.split(",")[1]!, "base64"))
    writeFileSync(jsonPath, '{"hello":"world"}')
    const host = createLookAtHost(fixture.directory)
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { file_paths: [imagePath, jsonPath], goal: "cross-check" })

    // then
    expect(result).toBe("analyzed result")
    const prompt = host.calls.prompt[0]!
    expect(prompt.text).toContain('Attached JSON file (data.json):\n\n{"hello":"world"}')
    expect(prompt.text).toContain("cross-check")
    expect(prompt.files).toHaveLength(1)
    expect(prompt.files?.[0]).toMatchObject({ name: "one.png", source: { type: "uri" } })
  })

  test("#when path alias is used #then it is normalized like V1", async () => {
    // given
    const fixture = tempProject()
    const imagePath = join(fixture.directory, "alias.png")
    writeFileSync(imagePath, Buffer.from(PNG_DATA_URL.split(",")[1]!, "base64"))
    const host = createLookAtHost(fixture.directory)
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { path: imagePath, goal: "alias" })

    // then
    expect(result).toBe("analyzed result")
    expect(host.calls.prompt[0]?.files?.[0]).toMatchObject({
      uri: expect.stringMatching(/^file:\/\/\/.*alias\.png$/),
      name: "alias.png",
    })
  })

  test("#when a JSON input file is missing #then it returns the V1 file-not-found error without creating a session", async () => {
    // given
    const fixture = tempProject()
    const missingPath = join(fixture.directory, "missing.json")
    const host = createLookAtHost(fixture.directory)
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { file_path: missingPath, goal: "inspect" })

    // then
    expect(result).toBe(`Error: File not found: ${missingPath}`)
    expect(host.calls.create).toEqual([])
  })

  test.each([
    {
      label: "preview off",
      experimentalV2: false,
      config: { "[opencode]": {} },
      active: [],
    },
    { label: "valid config", config: { "[opencode]": {} }, active: ["look_at"] },
    {
      label: "invalid config",
      config: { "[opencode]": { disabled_tools: "look_at" } },
      active: [],
    },
    {
      label: "disabled_tools contains look_at",
      config: { "[opencode]": { disabled_tools: ["look_at"] } },
      active: [],
    },
    {
      label: "disabled_tools contains another tool",
      config: { "[opencode]": { disabled_tools: ["look_at_extra"] } },
      active: ["look_at"],
    },
    {
      label: "disabled_agents contains multimodal-looker",
      config: { "[opencode]": { disabled_agents: ["multimodal-looker"] } },
      active: [],
    },
    {
      label: "disabled_agents matches multimodal-looker case-insensitively",
      config: { "[opencode]": { disabled_agents: ["Multimodal-Looker"] } },
      active: [],
    },
    {
      label: "disabled_agents contains another agent",
      config: { "[opencode]": { disabled_agents: ["explore"] } },
      active: ["look_at"],
    },
    {
      label: "non-local workspace",
      workspaceID: "wrk_fixture",
      config: { "[opencode]": {} },
      active: [],
    },
  ])(
    "#when mounted through the server entry ($label) #then look_at registration matches V1 gates",
    async ({ active, ...options }) => {
      // given / when
      const host = await mountedServer(options)

      // then
      const names = [...host.tools.snapshot().keys()].filter((name) => name === "look_at")
      expect(names).toEqual(active)
    },
  )

  test("#when server cleanup runs #then look_at is removed", async () => {
    // given
    const host = await mountedServer({ config: { "[opencode]": {} } })
    expect(host.tools.snapshot().get("look_at")).toBeDefined()

    // when
    await host.cleanup?.()

    // then
    expect(host.tools.snapshot().get("look_at")).toBeUndefined()
    expect(host.tools.registeredTransforms()).toBe(0)
  })

  test("#when direct registration cleanup runs twice #then disposal is idempotent and errors aggregate", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    expect(host.tools.snapshot().get("look_at")).toBeDefined()

    // when
    await cleanup?.()
    const second = cleanup?.()

    // then
    expect(await second).toBeUndefined()
    expect(host.tools.snapshot().get("look_at")).toBeUndefined()

    let disposeCalls = 0
    const failingCtx = unsafeTestValue<Plugin.Context>({
      ...host.ctx,
      tool: {
        async transform() {
          return {
            async dispose() {
              disposeCalls += 1
              throw new Error("dispose boom")
            },
          }
        },
      },
    })
    const failingCleanup = await registerLookAtTool(failingCtx, configWith())
    await expect(failingCleanup?.()).rejects.toBeInstanceOf(AggregateError)
    expect(disposeCalls).toBe(1)
    expect(await failingCleanup?.()).toBeUndefined()
    expect(disposeCalls).toBe(1)
  })

  test("#when transform setup throws #then registration rejects without a cleanup", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    const failingCtx = unsafeTestValue<Plugin.Context>({
      ...host.ctx,
      tool: {
        async transform() {
          throw new Error("transform boom")
        },
      },
    })

    // when / then
    await expect(registerLookAtTool(failingCtx, configWith())).rejects.toThrow("transform boom")
  })

  test("#when disabled_tools or invalid config disables look_at #then registration is skipped without a transform", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)

    // when / then
    expect(await registerLookAtTool(host.ctx, undefined)).toBeUndefined()
    expect(await registerLookAtTool(host.ctx, configWith({ disabled_tools: ["look_at"] }))).toBeUndefined()
    expect(await registerLookAtTool(host.ctx, configWith({ disabled_agents: ["multimodal-looker"] }))).toBeUndefined()
    expect(host.tools.registeredTransforms()).toBe(0)
  })

  test("#when the registered model has no variant #then model passthrough omits variant", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.agentModel = { providerID: "fixture", id: "vision-model" }
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "no variant" })

    // then
    expect(host.calls.create[0]?.model).toEqual({ providerID: "fixture", id: "vision-model" })
  })

  test("#when no agent model is registered #then public model list fallback resolves the multimodal chain and variant", async () => {
    // given
    clearVisionCapableModelsCache()
    onTestFinished(() => clearVisionCapableModelsCache())
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.agentModel = undefined
    host.state.models = [catalogModel("openai", "gpt-5.6-sol", ["low", "high"])]
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "dynamic model" })

    // then
    expect(host.calls.modelList).toEqual([{ location: { directory: fixture.directory }, types: ["chat"] }])
    expect(host.calls.create[0]?.model).toEqual({ providerID: "openai", id: "gpt-5.6-sol", variant: "low" })
  })

  test("#when the fallback model lacks the chain variant #then variant is omitted", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.agentModel = undefined
    host.state.models = [catalogModel("openai", "gpt-5.6-sol", ["high"])]
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "variant guard" })

    // then
    expect(host.calls.create[0]?.model).toEqual({ providerID: "openai", id: "gpt-5.6-sol" })
  })

  test("#when the fallback provider is disabled #then no model is passed to session create", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.agentModel = undefined
    host.state.models = [catalogModel("openai", "gpt-5.6-sol", ["low"])]
    const cleanup = await registerLookAtTool(host.ctx, configWith({ disabled_providers: ["openai"] }))
    onTestFinished(() => cleanup?.())

    // when
    await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "disabled provider" })

    // then
    expect(host.calls.create[0] && "model" in host.calls.create[0]).toBe(false)
  })

  test("#when agent lookup and model list fail #then execution still creates the session without a model override", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.agentGetError = new Error("agent lookup failed")
    host.state.modelListError = new Error("model list failed")
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "no metadata" })

    // then
    expect(result).toBe("analyzed result")
    expect(host.calls.create[0] && "model" in host.calls.create[0]).toBe(false)
  })

  test("#when session create throws #then V1 error strings are returned", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    host.state.createError = new Error("ECONNREFUSED: connection refused")
    const failed = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "create failure" })

    // then
    expect(failed).toBe("Error: Failed to create session: ECONNREFUSED: connection refused")

    // when
    host.state.createError = new Error("Unauthorized: invalid token")
    const unauthorized = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "unauthorized" })

    // then
    expect(unauthorized).toContain("Error: Failed to create session (Unauthorized).")
    expect(unauthorized).toContain("Original error: Unauthorized: invalid token")
  })

  test("#when prompt fails non-ambiguously #then it skips wait and returns the V1 no-response error", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.promptError = new Error("Connection refused")
    host.state.contextMessages = []
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "prompt failure" })

    // then
    expect(result).toBe("Error: No response from multimodal-looker agent")
    expect(host.calls.wait).toEqual([])
    expect(host.calls.context).toEqual([{ sessionID: "ses_child" }])
  })

  test("#when prompt fails ambiguously #then it still waits and reads the child result", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.promptError = new Error("JSON Parse error: Unexpected EOF")
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "ambiguous prompt" })

    // then
    expect(result).toBe("analyzed result")
    expect(host.calls.wait).toHaveLength(1)
  })

  test("#when waiting fails #then it interrupts the child and reports the error", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.waitError = new Error("wait stream closed")
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "wait failure" })

    // then
    expect(result).toBe("Error: Failed to analyze clipboard/pasted image: wait stream closed")
    expect(host.calls.interrupt).toEqual([{ sessionID: "ses_child" }])
  })

  test("#when context fetch fails #then it returns the V1 messages error", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.contextError = new Error("unexpected-server-error-sentinel")
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "context failure" })

    // then
    expect(result).toBe("Error: Failed to get messages: unexpected-server-error-sentinel")
  })

  test("#when assistant output uses think/answer tags #then normalized assistant text is returned", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.contextMessages = [
      assistantMessage(2, [{ type: "text", text: "<think>hidden</think>\n<answer>Visible answer</answer>" }]),
      idleMessage("succeeded"),
    ]
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "normalized" })

    // then
    expect(result).toBe("Visible answer")
  })

  test("#when the assistant has an error and no text #then the error detail is surfaced", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.contextMessages = [
      assistantMessage(2, [], {
        finish: "error",
        error: { type: "provider_error", message: "PROBE_UPSTREAM_ERROR" },
      }),
      idleMessage("failed", { error: { type: "provider_error", message: "PROBE_UPSTREAM_ERROR" } }),
    ]
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "error output" })

    // then
    expect(result).toBe("Error: No response from multimodal-looker agent (PROBE_UPSTREAM_ERROR)")
  })

  test("#when context has no assistant message #then it returns the exact V1 no-response error", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.contextMessages = []
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "empty context" })

    // then
    expect(result).toBe("Error: No response from multimodal-looker agent")
  })

  test("#when already aborted #then it creates no child session or prompt", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())
    const controller = new AbortController()
    controller.abort()

    // when
    const result = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "pre-aborted" }, controller.signal)

    // then
    expect(result).toContain("look_at aborted before creating child session")
    expect(host.calls.agentGet).toEqual([])
    expect(host.calls.create).toEqual([])
    expect(host.calls.prompt).toEqual([])
  })

  test("#when aborted during model resolution #then it creates no child session or prompt", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    const entered = deferred<void>()
    const gate = deferred<void>()
    host.state.agentGetImpl = async () => {
      entered.resolve()
      await gate.promise
      return {
        data: {
          id: "multimodal-looker",
          name: "multimodal-looker",
          mode: "subagent",
          hidden: false,
          permissions: [],
          model: { providerID: "fixture", id: "vision-model", variant: "low" },
        },
      }
    }
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())
    const controller = new AbortController()

    // when
    const running = runTool(host.tools, { image_data: PNG_DATA_URL, goal: "abort model" }, controller.signal)
    await entered.promise
    controller.abort()
    gate.resolve()
    const result = await running

    // then
    expect(result).toContain("look_at aborted before creating child session")
    expect(host.calls.create).toEqual([])
    expect(host.calls.prompt).toEqual([])
  })

  test("#when aborted while waiting #then it interrupts the child and reports the abort", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    const waitEntered = deferred<void>()
    host.state.waitImpl = (_input, options) =>
      new Promise<void>((_resolve, reject) => {
        waitEntered.resolve()
        options?.signal?.addEventListener("abort", () => reject(new Error("wait aborted")), { once: true })
      })
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())
    const controller = new AbortController()

    // when
    const running = runTool(host.tools, { image_data: PNG_DATA_URL, goal: "abort" }, controller.signal)
    await waitEntered.promise
    controller.abort()
    const result = await running

    // then
    expect(result).toBe(
      "Error: Failed to analyze clipboard/pasted image: look_at aborted while waiting for session ses_child",
    )
    expect(host.calls.interrupt).toEqual([{ sessionID: "ses_child" }])
    expect(host.calls.wait[0]?.options?.signal?.aborted).toBe(true)
  })

  test("#when the wait times out #then it interrupts the child and cleans up", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    host.state.waitImpl = (_input, options) => {
      const pending = deferred<void>()
      options?.signal?.addEventListener("abort", () => pending.resolve(), { once: true })
      return pending.promise
    }
    const cleanup = await registerLookAtTool(host.ctx, configWith(), { waitTimeoutMs: 20 })
    onTestFinished(() => cleanup?.())

    // when
    const result = await runTool(host.tools, { image_data: PNG_DATA_URL, goal: "timeout" })

    // then
    expect(result).toBe(
      "Error: Failed to analyze clipboard/pasted image: [look_at] Polling timed out after 20ms waiting for session ses_child to become idle",
    )
    expect(host.calls.interrupt).toEqual([{ sessionID: "ses_child" }])
    expect(host.calls.wait[0]?.options?.signal?.aborted).toBe(true)
  })

  test("#when interrupt fails during abort cleanup #then the original abort error is still returned", async () => {
    // given
    const fixture = tempProject()
    const host = createLookAtHost(fixture.directory)
    const waitEntered = deferred<void>()
    host.state.waitImpl = (_input, options) =>
      new Promise<void>((_resolve, reject) => {
        waitEntered.resolve()
        options?.signal?.addEventListener("abort", () => reject(new Error("wait aborted")), { once: true })
      })
    host.state.interruptError = new Error("interrupt failed")
    const cleanup = await registerLookAtTool(host.ctx, configWith())
    onTestFinished(() => cleanup?.())
    const controller = new AbortController()

    // when
    const running = runTool(
      host.tools,
      { image_data: PNG_DATA_URL, goal: "abort interrupt failure" },
      controller.signal,
    )
    await waitEntered.promise
    controller.abort()
    const result = await running

    // then
    expect(result).toContain("look_at aborted while waiting for session ses_child")
    expect(host.calls.interrupt).toHaveLength(1)
  })
})
