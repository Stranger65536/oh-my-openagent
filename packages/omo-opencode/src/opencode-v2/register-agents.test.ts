import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { AgentEditor } from "@opencode/plugin/promise/agent"
import { CallID, type Info, type ToolHooks } from "@opencode/plugin/promise/tool"
import { JSON_ERROR_REMINDER } from "../hooks/json-error-recovery"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

const availableModel = Model.Info.default(Provider.ID.make("fixture"), Model.ID.make("worker"))
type AfterEvent = ToolHooks["execute.after"]

function createHost(directory: string, models = [availableModel], defaultAgent = "custom", nativeTools: Info[] = []) {
  const native = Agent.Info.default(Agent.ID.make("explore"))
  const nativeMode = defaultAgent === "explore" ? "primary" : "subagent"
  const custom = Agent.Info.default(Agent.ID.make("custom"))
  const build = Agent.Info.default(Agent.ID.make("build"))
  const denyPrivateRead = { action: "read", resource: "private", effect: "deny" } as const
  native.permissions.push(denyPrivateRead)
  build.permissions.push(denyPrivateRead)
  let roster: ReturnType<AgentEditor["list"]> = []
  let replay: ((editor: AgentEditor) => void) | undefined
  let duringTransform: (() => void) | undefined
  let catalog = models
  let notify: ((event: { type: string; location: { directory: string } }) => void) | undefined
  let finishRefresh: (() => void) | undefined
  const tools = createToolHookTestHost(nativeTools)
  const reload = () => {
    const agents = new Map<string, ReturnType<AgentEditor["list"]>[number]>([
      ["explore", { ...structuredClone(native), mode: nativeMode }],
      ["custom", structuredClone(custom)],
      ["build", structuredClone(build)],
    ])
    replay?.({
      list: () => [...agents.values()],
      get: (id) => agents.get(id),
      default: (id) => {
        defaultAgent = id ?? "build"
      },
      update(id, update) {
        const agent = agents.get(id) ?? structuredClone(Agent.Info.default(Agent.ID.make(id)))
        update(agent)
        agents.set(id, agent)
      },
      remove: (id) => {
        agents.delete(id)
      },
    })
    roster = [...agents.values()]
  }
  const ctx = {
    app: { version: "2.5.1" },
    options: { experimentalV2: true },
    location: { directory },
    agent: {
      async transform(transform: (editor: AgentEditor) => void) {
        expect(replay).toBeUndefined()
        replay = transform
        reload()
        duringTransform?.()
        return {
          async dispose() {
            replay = undefined
            reload()
          },
        }
      },
      async reload() {
        reload()
        finishRefresh?.()
      },
    },
    model: {
      async list() {
        return { data: catalog }
      },
      async default() {
        return { data: catalog[0] }
      },
    },
    tool: tools.tool,
    session: createSessionHookTestHost().session,
    mcp: createMcpTestHost().mcp,
    event: {
      async *subscribe({ signal, types }: { signal: AbortSignal; types: string[] }) {
        if (!types.includes("config.updated")) return
        while (!signal.aborted) {
          const pending = Promise.withResolvers<{ type: string; location: { directory: string } } | undefined>()
          const abort = () => pending.resolve(undefined)
          signal.addEventListener("abort", abort, { once: true })
          notify = pending.resolve
          const event = await pending.promise
          signal.removeEventListener("abort", abort)
          if (event) yield event
        }
      },
    },
  } as Plugin.Context
  reload()
  return {
    ctx,
    tools,
    get: (id: string) => roster.find((agent) => agent.id === id),
    defaultAgent: () => defaultAgent,
    async finishTool(text: string, tool = "edit") {
      const event: Extract<AfterEvent, { status: "completed" }> = {
        tool,
        codemode: false,
        agent: Agent.ID.make("build"),
        sessionID: "session-fixture" as AfterEvent["sessionID"],
        messageID: "message-fixture" as AfterEvent["messageID"],
        id: CallID.make("call-fixture"),
        input: {},
        status: "completed",
        result: { content: [{ type: "text", text }] },
      }
      await tools.dispatch("execute.after", event)
      return event.result.content
    },
    duringTransform(callback: () => void) {
      duringTransform = callback
    },
    emit(type: string, location = directory) {
      notify?.({ type, location: { directory: location } })
    },
    async expectRefresh(trigger: () => void | Promise<void>) {
      const { promise, resolve } = Promise.withResolvers<boolean>()
      const deadline = setTimeout(() => resolve(false), 2000)
      finishRefresh = () => resolve(true)
      try {
        await trigger()
        expect(await promise, "Expected agent.reload() after a roster event").toBe(true)
      } finally {
        clearTimeout(deadline)
        finishRefresh = undefined
      }
    },
    changeCatalog(models: typeof catalog) {
      catalog = models
      notify?.({ type: "model.updated", location: { directory } })
    },
  }
}

function project() {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-roster-"))
  const configDir = join(directory, ".omo")
  const configFile = join(configDir, "omo.json")
  mkdirSync(configDir)
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return { directory, configDir, configFile }
}

describe("OpenCode 2 preview roster", () => {
  test("registers Sisyphus and preserves explicit choices", async () => {
    // given
    const fixture = project()
    const config = JSON.stringify({
      "[opencode]": {
        agents: {
          sisyphus: { model: "fixture/worker", permission: { read: "ask" } },
          explore: { model: "fixture/worker", description: "Fixture OmO Explore", permission: { read: "ask" } },
          "multimodal-looker": { model: "fixture/worker" },
          metis: { model: "fixture/worker" },
          momus: { model: "fixture/worker" },
        },
        disabled_agents: ["oracle"],
        unknown_fixture_key: true,
      },
    })
    writeFileSync(fixture.configFile, config)
    const host = createHost(fixture.directory, [availableModel], "explore")

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("sisyphus")).toMatchObject({ mode: "primary", model: { providerID: "fixture", id: "worker" } })
      expect(host.get("explore")).toMatchObject({ description: "Fixture OmO Explore", mode: "primary" })
      expect(host.get("oracle")).toBeUndefined()
      expect(host.defaultAgent()).toBe("explore")
      const effect = (id: string, action: string, resource: string) =>
        host
          .get(id)
          ?.permissions.findLast(
            (rule) =>
              (rule.action === action || rule.action === "*") && (rule.resource === resource || rule.resource === "*"),
          )?.effect
      for (const id of ["sisyphus", "explore", "multimodal-looker"]) {
        expect(effect(id, "read", "private")).toBe("deny")
      }
      expect(effect("sisyphus", "read", "public")).toBe("ask")
      expect(effect("multimodal-looker", "read", "public")).toBe("allow")
      expect(effect("multimodal-looker", "edit", "public")).toBe("deny")
      for (const id of ["metis", "momus"]) expect(effect(id, "subagent", "explore")).toBe("deny")
      expect(readFileSync(fixture.configFile, "utf8")).toBe(config)
      expect(readdirSync(fixture.configDir)).toEqual(["omo.json"])
      expect(readdirSync(fixture.directory)).toEqual([".omo"])
    } finally {
      await cleanup?.()
    }
    expect(host.get("sisyphus")).toBeUndefined()
    expect(host.get("explore")?.description).toBeUndefined()
  })

  test.each([
    { initial: [], after: [availableModel], appears: true, edit: false },
    { initial: [availableModel], after: [], appears: false, edit: true },
  ])("reconciles provider changes; Sisyphus available: $appears", async ({ initial, after, appears, edit }) => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({ "[opencode]": { agents: { sisyphus: { model: "fixture/worker" } } } }),
    )
    const host = createHost(fixture.directory, initial)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      expect(Boolean(host.get("sisyphus"))).toBe(!appears)

      // when
      if (edit) writeFileSync(fixture.configFile, "{ malformed")
      await host.expectRefresh(() => host.changeCatalog(after))

      // then
      expect(Boolean(host.get("sisyphus"))).toBe(appears)
    } finally {
      await cleanup?.()
    }
  })

  test("replays a model event received during initial transform registration", async () => {
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({ "[opencode]": { agents: { sisyphus: { model: "fixture/worker" } } } }),
    )
    const host = createHost(fixture.directory, [])
    host.duringTransform(() => host.changeCatalog([availableModel]))
    await host.expectRefresh(async () => {
      const cleanup = await opencodeV2Server.setup(host.ctx)
      onTestFinished(async () => {
        await cleanup?.()
      })
    })
    expect(host.get("sisyphus")?.model?.id).toBe("worker")
  })

  test("retains the last accepted config through invalid edits and applies a repaired provider policy", async () => {
    const fixture = project()
    const agents = { sisyphus: { model: "fixture/worker", description: "Fixture Sisyphus" } }
    const writeConfig = (config: object) => writeFileSync(fixture.configFile, JSON.stringify({ "[opencode]": config }))
    writeConfig({ agents, disabled_providers: ["fixture"], unknown_fixture_key: true })
    const host = createHost(fixture.directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      expect(host.get("sisyphus")).toBeUndefined()
      writeConfig({ agents, disabled_providers: "fixture" })
      await host.expectRefresh(() => host.emit("config.updated"))
      expect(host.get("sisyphus")).toBeUndefined()

      writeConfig({ agents, tui: { sidebar: { enabled: "invalid" } } })
      await host.expectRefresh(() => host.emit("config.updated"))
      expect(host.get("sisyphus")).toBeUndefined()

      writeConfig({ agents })
      await host.expectRefresh(() => host.emit("config.updated"))
      expect(host.get("sisyphus")?.description).toBe("Fixture Sisyphus")

      writeFileSync(fixture.configFile, "{ malformed")
      await host.expectRefresh(() => host.emit("config.updated"))
      expect(host.get("sisyphus")?.description).toBe("Fixture Sisyphus")

      writeConfig({ agents, disabled_providers: ["fixture"], unknown_fixture_key: true })
      await host.expectRefresh(() => host.emit("config.updated"))
      expect(host.get("sisyphus")).toBeUndefined()
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    { label: "legacy alias", config: { disabled_agents: ["OmO"] }, sisyphus: false, planner: false, junior: false },
    {
      label: "core assembly off",
      config: { sisyphus_agent: { disabled: true } },
      sisyphus: true,
      planner: false,
      junior: false,
    },
    { label: "Junior override", config: {}, sisyphus: true, planner: true, junior: true },
  ])("matches the V1 roster controls: $label", async ({ label, config, sisyphus, planner, junior }) => {
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          ...config,
          agents: {
            sisyphus: { model: "fixture/worker" },
            prometheus: { model: "fixture/worker" },
            "sisyphus-junior": { model: "fixture/junior", disable: label === "Junior override" },
          },
        },
      }),
    )
    const juniorModel = Model.Info.default(Provider.ID.make("fixture"), Model.ID.make("junior"))
    const host = createHost(fixture.directory, [availableModel, juniorModel])
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      expect(Boolean(host.get("sisyphus"))).toBe(sisyphus)
      expect(Boolean(host.get("prometheus"))).toBe(planner)
      expect(Boolean(host.get("sisyphus-junior"))).toBe(junior)
      if (junior) expect(host.get("sisyphus-junior")?.model?.id).toBe("worker")
    } finally {
      await cleanup?.()
    }
  })

  test("does not register a denied model or replace disabled native collisions", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          disabled_agents: ["explore"],
          disabled_providers: ["fixture"],
          agents: { sisyphus: { model: "fixture/worker" } },
        },
      }),
    )
    const host = createHost(fixture.directory)

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("sisyphus")).toBeUndefined()
      expect(host.get("explore")).toMatchObject({ mode: "subagent" })
      expect(host.get("explore")?.description).toBeUndefined()
      expect(host.defaultAgent()).toBe("custom")
    } finally {
      await cleanup?.()
    }
  })
})

describe("OpenCode 2 preview tool hook", () => {
  test.each([
    { label: "enabled", preview: true, config: {}, active: ["glob", "grep"] },
    { label: "disabled", preview: true, config: { disabled_hooks: ["search-compatibility"] }, active: [] },
    { label: "grep disabled", preview: true, config: { disabled_tools: ["grep"] }, active: ["glob"] },
    { label: "invalid config", preview: true, config: { disabled_tools: "grep" }, active: [] },
    { label: "preview off", preview: false, config: {}, active: [] },
    { label: "unsupported host", preview: true, version: "2.6.0", config: {}, active: [] },
  ])("wraps only enabled search tools and restores them on unload: $label", async ({ preview, config, version, active }) => {
    const fixture = project()
    writeFileSync(fixture.configFile, JSON.stringify({ "[opencode]": config }))
    const stock = ["glob", "grep"].map((name): Info => ({
      name,
      description: name,
      options: { codemode: false },
      input: { type: "object" },
      output: { type: "array", items: { type: "object" } },
      execute: async () => ({ output: [] }),
    }))
    const host = createHost(fixture.directory, [availableModel], "custom", stock)

    const cleanup = await opencodeV2Server.setup({
      ...host.ctx,
      app: { ...host.ctx.app, version: version ?? host.ctx.app.version },
      options: { experimentalV2: preview },
    })
    try {
      const transformed = host.tools.snapshot()
      expect(stock.filter((tool) => transformed.get(tool.name)?.execute !== tool.execute).map((tool) => tool.name))
        .toEqual(active)
    } finally {
      await cleanup?.()
    }
    expect([...host.tools.snapshot().values()].map((tool) => tool.execute)).toEqual(stock.map((tool) => tool.execute))
  })

  test.each([
    { label: "enabled", experimentalV2: true, disabledHooks: [], active: true },
    { label: "disabled", experimentalV2: true, disabledHooks: ["json-error-recovery"], active: false },
    { label: "differently cased", experimentalV2: true, disabledHooks: ["JSON-ERROR-RECOVERY"], active: true },
    { label: "invalid config", experimentalV2: true, disabledHooks: "json-error-recovery", active: false },
    { label: "preview off", experimentalV2: false, disabledHooks: [], active: false },
    { label: "preview unset", experimentalV2: undefined, disabledHooks: [], active: false },
  ])("delivers the JSON recovery reminder only while active: $label", async ({ experimentalV2, disabledHooks, active }) => {
    // given
    const fixture = project()
    writeFileSync(fixture.configFile, JSON.stringify({ "[opencode]": { disabled_hooks: disabledHooks } }))
    const host = createHost(fixture.directory)
    const text = "Invalid JSON"

    // when
    const options = experimentalV2 === undefined ? {} : { experimentalV2 }
    const cleanup = await opencodeV2Server.setup({ ...host.ctx, options })
    try {
      // then
      expect(await host.finishTool(text)).toEqual([
        { type: "text", text: active ? `${text}\n${JSON_ERROR_REMINDER}` : text },
      ])
    } finally {
      await cleanup?.()
    }
    expect(await host.finishTool(text)).toEqual([{ type: "text", text }])
  })

  test("keeps the roster but does not register JSON recovery for a model catalog cycle", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        models: { worker: { model: "worker" } },
        "[opencode]": { agents: { sisyphus: { model: "fixture/worker" } } },
      }),
    )
    const host = createHost(fixture.directory)
    const hook = spyOn(host.ctx.tool, "hook")
    onTestFinished(() => hook.mockRestore())
    const text = "Invalid JSON"

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("sisyphus")?.model).toMatchObject({ providerID: "fixture", id: "worker" })
      expect(await host.finishTool(text)).toEqual([{ type: "text", text }])
      expect(hook).not.toHaveBeenCalled()
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    { label: "enabled", experimentalV2: true, disabledHooks: [], active: true },
    { label: "disabled", experimentalV2: true, disabledHooks: ["tool-output-truncator"], active: false },
    { label: "invalid config", experimentalV2: true, disabledHooks: "invalid", active: false },
    { label: "preview off", experimentalV2: false, disabledHooks: [], active: false },
  ])("shortens completed grep results only while the preview hook is active: $label", async (options) => {
    // given
    const fixture = project()
    writeFileSync(fixture.configFile, JSON.stringify({ "[opencode]": { disabled_hooks: options.disabledHooks } }))
    const host = createHost(fixture.directory)
    const text = "line\n".repeat(45_000)

    // when
    const cleanup = await opencodeV2Server.setup({ ...host.ctx, options: { experimentalV2: options.experimentalV2 } })
    try {
      // then
      const content = await host.finishTool(text, "grep")
      const first = content?.[0]
      expect(typeof first === "object" && first.type === "text" && first.text.length < text.length).toBe(options.active)
      if (!options.active) expect(content).toEqual([{ type: "text", text }])
    } finally {
      await cleanup?.()
    }
    expect(await host.finishTool(text, "grep")).toEqual([{ type: "text", text }])
  })

  test("rolls back earlier hooks and transforms when the final MCP registration fails", async () => {
    // given
    const fixture = project()
    writeFileSync(fixture.configFile, JSON.stringify({ "[opencode]": {} }))
    const host = createHost(fixture.directory)
    const failure = new Error("MCP defaults registration failed")
    const text = "line\n".repeat(45_000)
    let shortened = false
    let toolTransforms = 0
    let toolHooks = 0

    // when
    const setup = Promise.resolve(opencodeV2Server.setup({
      ...host.ctx,
      mcp: {
        ...host.ctx.mcp,
        async transform() {
          toolTransforms = host.tools.registeredTransforms()
          toolHooks = host.tools.registered("execute.after")
          const first = (await host.finishTool(text, "grep"))?.[0]
          shortened = typeof first === "object" && first.type === "text" && first.text.length < text.length
          throw failure
        },
      },
    }))

    // then
    await expect(setup).rejects.toBe(failure)
    expect(shortened).toBe(true)
    expect(toolTransforms).toBe(2)
    expect(toolHooks).toBeGreaterThan(0)
    expect(host.tools.registeredTransforms()).toBe(0)
    expect(host.tools.registered("execute.before")).toBe(0)
    expect(host.tools.registered("execute.after")).toBe(0)
    expect(await host.finishTool(text, "grep")).toEqual([{ type: "text", text }])
  })

  test("rolls back the agent roster when tool hook registration fails", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({ "[opencode]": { agents: { sisyphus: { model: "fixture/worker" } } } }),
    )
    const host = createHost(fixture.directory)
    const failure = new Error("Tool hook registration failed")

    // when
    const setup = Promise.resolve(
      opencodeV2Server.setup({
        ...host.ctx,
        tool: {
          ...host.ctx.tool,
          async hook() {
            expect(host.get("sisyphus")).toBeDefined()
            throw failure
          },
        },
      }),
    ).then(async (cleanup) => {
      await cleanup?.()
    })

    // then
    await expect(setup).rejects.toBe(failure)
    expect(host.get("sisyphus")).toBeUndefined()
  })

  test("disposes JSON recovery and the write guard before hook if registering its after hook fails", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({ "[opencode]": { agents: { sisyphus: { model: "fixture/worker" } } } }),
    )
    const host = createHost(fixture.directory)
    const failure = new Error("Write guard after hook registration failed")
    const hook: Plugin.Context["tool"]["hook"] = async (name, handler) => {
      if (name === "execute.after" && host.tools.registered("execute.before") === 1) throw failure
      return host.tools.tool.hook(name, handler)
    }

    // when
    const setup = Promise.resolve(opencodeV2Server.setup({ ...host.ctx, tool: { ...host.ctx.tool, hook } })).then(
      async (cleanup) => {
        await cleanup?.()
      },
    )

    // then
    await expect(setup).rejects.toBe(failure)
    expect(host.get("sisyphus")).toBeUndefined()
    expect(host.tools.registered("execute.before")).toBe(0)
    expect(await host.finishTool("Invalid JSON")).toEqual([{ type: "text", text: "Invalid JSON" }])
  })
})
