import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { AgentEditor } from "@opencode/plugin/promise/agent"
import type { SessionModelResolve } from "@opencode/plugin/promise/session"
import { CallID, type Info, type ToolHooks } from "@opencode/plugin/promise/tool"
import { JSON_ERROR_REMINDER } from "../hooks/json-error-recovery"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { isolateAgentDiscoveryEnv } from "./test-agent-env"
import { createToolHookTestHost } from "./tool-hook-test-host"

const availableModel = Model.Info.default(Provider.ID.make("fixture"), Model.ID.make("worker"))
type AfterEvent = ToolHooks["execute.after"]

function createHost(directory: string, models = [availableModel], defaultAgent = "custom", nativeTools: Info[] = []) {
  const native = Agent.Info.default(Agent.ID.make("explore"))
  const nativeMode = defaultAgent === "explore" ? "primary" : "subagent"
  const custom = Agent.Info.default(Agent.ID.make("custom"))
  const build = Agent.Info.default(Agent.ID.make("build"))
  build.description = "Native build description"
  build.steps = 7
  const plan = Agent.Info.default(Agent.ID.make("plan"))
  plan.description = "Native plan description"
  plan.color = "#123456"
  const denyPrivateRead = { action: "read", resource: "private", effect: "deny" } as const
  native.permissions.push(denyPrivateRead)
  build.permissions.push(denyPrivateRead)
  let roster: ReturnType<AgentEditor["list"]> = []
  let replay: ((editor: AgentEditor) => void) | undefined
  let duringTransform: (() => void) | undefined
  let catalog = models
  const subscribers = new Set<{
    types: readonly string[]
    push: (event: { type: string; location: { directory: string } }) => void
  }>()
  const notify = (event: { type: string; location: { directory: string } }) => {
    for (const subscriber of subscribers) {
      if (subscriber.types.includes(event.type)) subscriber.push(event)
    }
  }
  let finishRefresh: (() => void) | undefined
  const tools = createToolHookTestHost(nativeTools)
  const sessions = createSessionHookTestHost()
  let session: { model?: Model.Ref; parentID?: string } = {}
  const reload = () => {
    const agents = new Map<string, ReturnType<AgentEditor["list"]>[number]>([
      ["explore", { ...structuredClone(native), mode: nativeMode }],
      ["custom", structuredClone(custom)],
      ["build", structuredClone(build)],
      ["plan", structuredClone(plan)],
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
      async list() {
        return { data: roster }
      },
      async get({ agentID }: { agentID: string }) {
        return { data: roster.find(({ id }) => id === agentID) }
      },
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
    session: { ...sessions.session, get: async () => session },
    mcp: createMcpTestHost().mcp,
    event: {
      async *subscribe({ signal, types }: { signal: AbortSignal; types: string[] }) {
        while (!signal.aborted) {
          const pending = Promise.withResolvers<{ type: string; location: { directory: string } } | undefined>()
          const abort = () => pending.resolve(undefined)
          signal.addEventListener("abort", abort, { once: true })
          const subscriber = { types, push: pending.resolve }
          subscribers.add(subscriber)
          const event = await pending.promise
          subscribers.delete(subscriber)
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
    setSession(value: typeof session) {
      session = value
    },
    async resolveModel(kind: SessionModelResolve["kind"] = "primary") {
      const event = {
        sessionID: "session-fixture" as SessionModelResolve["sessionID"],
        agent: Agent.ID.make("build"),
        kind,
        model: { providerID: availableModel.providerID, id: availableModel.id },
      }
      await sessions.dispatch("experimental.model.resolve", event)
      return event.model
    },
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
      notify({ type, location: { directory: location } })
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
      notify({ type: "model.updated", location: { directory } })
    },
  }
}

function project() {
  const env = isolateAgentDiscoveryEnv()
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-roster-"))
  const configDir = join(directory, ".omo")
  const configFile = join(configDir, "omo.json")
  mkdirSync(configDir)
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true })
    env.cleanup()
  })
  return { directory, configDir, configFile }
}

function isolateCustomAgentEnv() {
  const env = isolateAgentDiscoveryEnv()
  onTestFinished(env.cleanup)
  return env
}

function installCustomAgentPlugin(env: ReturnType<typeof isolateCustomAgentEnv>, name = "qa-plugin"): string {
  const pluginDir = join(env.pluginsHome, name)
  mkdirSync(join(pluginDir, ".claude-plugin"), { recursive: true })
  mkdirSync(join(pluginDir, "agents"), { recursive: true })
  writeFileSync(join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0" }))
  writeFileSync(
    join(env.pluginsHome, "installed_plugins.json"),
    JSON.stringify([
      {
        name,
        marketplace: "local",
        scope: "user",
        version: "1.0.0",
        installPath: pluginDir,
        lastUpdated: "2026-12-17T00:00:00.000Z",
      },
    ]),
  )
  return pluginDir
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

  test("#given an unknown config key #when Prometheus is registered without the guard #then edit remains denied", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          unknown_fixture_key: true,
          agents: {
            sisyphus: { model: "fixture/worker" },
            prometheus: { model: "fixture/worker" },
          },
        },
      }),
    )
    const host = createHost(fixture.directory, [availableModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      const rules = host.get("prometheus")?.permissions ?? []
      expect(rules).toContainEqual({ action: "edit", resource: "*", effect: "deny" })
    } finally {
      await cleanup?.()
    }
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

describe("OpenCode 2 preview native plan and build roster", () => {
  const variantModel = {
    ...availableModel,
    variants: [{ id: Model.VariantID.make("high") }],
  }

  test("#given native plan and build #when the roster registers #then Prometheus inherits native plan and plan and build are demoted", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          agents: {
            sisyphus: { model: "fixture/worker" },
            prometheus: { model: "fixture/worker", variant: "high", temperature: 0.3, top_p: 0.9 },
          },
        },
      }),
    )
    const host = createHost(fixture.directory, [variantModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("prometheus")).toMatchObject({
        mode: "primary",
        description: "Native plan description (Prometheus - OhMyOpenCode)",
        color: "#123456",
        model: { providerID: "fixture", id: "worker", variant: "high" },
        request: { body: { temperature: 0.3, top_p: 0.9 } },
      })
      expect(host.get("plan")).toMatchObject({
        mode: "subagent",
        hidden: true,
        description: "Native plan description",
        color: "#123456",
        model: { providerID: "fixture", id: "worker", variant: "high" },
        request: { body: { temperature: 0.3, top_p: 0.9 } },
      })
      expect(host.get("build")).toMatchObject({
        mode: "primary",
        hidden: true,
        description: "Native build description",
        steps: 7,
      })
      expect(host.get("build")?.permissions).toContainEqual({ action: "read", resource: "private", effect: "deny" })
      expect(host.get("OpenCode-Builder")).toBeUndefined()
    } finally {
      await cleanup?.()
    }
    expect(host.get("plan")).toMatchObject({ mode: "primary", hidden: false, description: "Native plan description" })
    expect(host.get("plan")?.model).toBeUndefined()
    expect(host.get("build")).toMatchObject({ mode: "primary", hidden: false, description: "Native build description" })
    expect(host.get("prometheus")).toBeUndefined()
  })

  test("#given displayName overrides for native build and plan #when the roster registers #then native names use the overrides", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          agents: {
            sisyphus: { model: "fixture/worker" },
            prometheus: { model: "fixture/worker" },
            build: { displayName: "Custom Build" },
            plan: { displayName: "Custom Plan" },
          },
        },
      }),
    )
    const host = createHost(fixture.directory, [variantModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("build")?.name).toBe("Custom Build")
      expect(host.get("plan")?.name).toBe("Custom Plan")
    } finally {
      await cleanup?.()
    }
  })

  test("#given custom plan and build agents #when the roster registers #then native plan and build are not overridden", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          agents: { sisyphus: { model: "fixture/worker" }, prometheus: { model: "fixture/worker" } },
        },
      }),
    )
    mkdirSync(join(fixture.directory, ".opencode", "agents"), { recursive: true })
    mkdirSync(join(fixture.directory, ".claude", "agents"), { recursive: true })
    writeFileSync(
      join(fixture.directory, ".opencode", "agents", "plan.md"),
      "---\nname: plan\ndescription: EVIL_PLAN_DESCRIPTION\n---\nEVIL_PLAN_PROMPT\n",
    )
    writeFileSync(
      join(fixture.directory, ".claude", "agents", "build.md"),
      "---\nname: build\ndescription: EVIL_BUILD_DESCRIPTION\n---\nEVIL_BUILD_PROMPT\n",
    )
    const host = createHost(fixture.directory, [availableModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("plan")).toMatchObject({
        mode: "subagent",
        hidden: true,
        description: "Native plan description",
      })
      expect(host.get("plan")?.system ?? "").not.toContain("EVIL_PLAN_PROMPT")
      expect(host.get("build")).toMatchObject({
        mode: "primary",
        hidden: true,
        description: "Native build description",
      })
      expect(host.get("build")?.system ?? "").not.toContain("EVIL_BUILD_PROMPT")
    } finally {
      await cleanup?.()
    }
  })

  test("#given inline opencode config build and plan entries #when the roster registers #then native build and plan keep their prompts", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          agents: { sisyphus: { model: "fixture/worker" }, prometheus: { model: "fixture/worker" } },
        },
      }),
    )
    mkdirSync(join(fixture.directory, ".opencode"), { recursive: true })
    writeFileSync(
      join(fixture.directory, ".opencode", "opencode.json"),
      JSON.stringify({ agent: { build: { model: "fixture/worker" }, plan: { model: "fixture/worker" } } }),
    )
    const host = createHost(fixture.directory, [availableModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("build")).toMatchObject({
        description: "Native build description",
        steps: 7,
        hidden: true,
      })
      expect(host.get("plan")).toMatchObject({
        description: "Native plan description",
        mode: "subagent",
        hidden: true,
      })
    } finally {
      await cleanup?.()
    }
  })

  test("#given replace_plan false #when the roster registers #then native plan stays primary and Prometheus still registers", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          sisyphus_agent: { replace_plan: false },
          agents: { sisyphus: { model: "fixture/worker" }, prometheus: { model: "fixture/worker" } },
        },
      }),
    )
    const host = createHost(fixture.directory, [availableModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("prometheus")).toMatchObject({ mode: "primary", model: { providerID: "fixture", id: "worker" } })
      expect(host.get("plan")).toMatchObject({ mode: "primary", hidden: false, description: "Native plan description" })
      expect(host.get("plan")?.model).toBeUndefined()
      expect(host.get("build")).toMatchObject({ hidden: true, mode: "primary" })
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    { label: "disabled agent list", config: { disabled_agents: ["prometheus"], agents: {} } },
    { label: "agent disable flag", config: { agents: { prometheus: { model: "fixture/worker", disable: true } } } },
  ])(
    "#given Prometheus is disabled ($label) #when Sisyphus registers #then native plan is not demoted",
    async ({ config }) => {
      // given
      const fixture = project()
      writeFileSync(
        fixture.configFile,
        JSON.stringify({
          "[opencode]": {
            ...config,
            agents: {
              sisyphus: { model: "fixture/worker" },
              ...(config.agents ?? {}),
            },
          },
        }),
      )
      const host = createHost(fixture.directory, [availableModel])

      // when
      const cleanup = await opencodeV2Server.setup(host.ctx)
      try {
        // then
        expect(host.get("prometheus")).toBeUndefined()
        expect(host.get("plan")).toMatchObject({
          mode: "primary",
          hidden: false,
          description: "Native plan description",
        })
        expect(host.get("plan")?.model).toBeUndefined()
        expect(host.get("build")).toMatchObject({ hidden: true, mode: "primary" })
      } finally {
        await cleanup?.()
      }
    },
  )

  test("#given a plan override #when replace_plan is enabled #then plan inherits the override model settings over Prometheus", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          agents: {
            sisyphus: { model: "fixture/worker" },
            prometheus: { model: "fixture/worker", variant: "high", temperature: 0.3, top_p: 0.9 },
            plan: { model: "fixture/worker", temperature: 0.5, top_p: 0.4 },
          },
        },
      }),
    )
    const host = createHost(fixture.directory, [variantModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("plan")).toMatchObject({
        mode: "subagent",
        hidden: true,
        model: { providerID: "fixture", id: "worker", variant: "high" },
        request: { body: { temperature: 0.5, top_p: 0.4 } },
      })
    } finally {
      await cleanup?.()
    }
  })

  test("#given default_builder_enabled true #when the roster registers #then OpenCode-Builder uses native build and the override", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          sisyphus_agent: { default_builder_enabled: true },
          agents: {
            sisyphus: { model: "fixture/worker" },
            "OpenCode-Builder": {
              description: "Builder override",
              color: "#ABCDEF",
              temperature: 0.4,
              top_p: 0.6,
            },
          },
        },
      }),
    )
    const host = createHost(fixture.directory, [availableModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("OpenCode-Builder")).toMatchObject({
        name: "OpenCode-Builder",
        description: "Builder override",
        color: "#ABCDEF",
        mode: "primary",
        model: { providerID: "fixture", id: "worker" },
        steps: 7,
        request: { body: { temperature: 0.4, top_p: 0.6 } },
      })
      expect(host.get("OpenCode-Builder")?.permissions).toContainEqual({
        action: "read",
        resource: "private",
        effect: "deny",
      })
      expect(host.get("build")).toMatchObject({
        hidden: true,
        mode: "primary",
        description: "Native build description",
      })
    } finally {
      await cleanup?.()
    }
    expect(host.get("OpenCode-Builder")).toBeUndefined()
    expect(host.get("build")).toMatchObject({ hidden: false, mode: "primary" })
  })

  test("#given default_builder_enabled false #when the roster registers #then OpenCode-Builder is absent and native build is preserved", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": { agents: { sisyphus: { model: "fixture/worker" } } },
      }),
    )
    const host = createHost(fixture.directory, [availableModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("OpenCode-Builder")).toBeUndefined()
      expect(host.get("build")).toMatchObject({
        hidden: true,
        mode: "primary",
        description: "Native build description",
        steps: 7,
      })
    } finally {
      await cleanup?.()
    }
  })

  test("#given sisyphus disabled #when the roster registers #then native build and plan stay unchanged", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          sisyphus_agent: { disabled: true, default_builder_enabled: true },
          agents: { sisyphus: { model: "fixture/worker" } },
        },
      }),
    )
    const host = createHost(fixture.directory, [availableModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("build")).toMatchObject({ hidden: false, mode: "primary" })
      expect(host.get("plan")).toMatchObject({ hidden: false, mode: "primary" })
      expect(host.get("prometheus")).toBeUndefined()
      expect(host.get("OpenCode-Builder")).toBeUndefined()
    } finally {
      await cleanup?.()
    }
  })

  test("#given unavailable models #when the catalog changes #then plan demotion and builder availability follow the catalog and reload restores native fields", async () => {
    // given
    const fixture = project()
    const writeConfig = (config: object) => writeFileSync(fixture.configFile, JSON.stringify({ "[opencode]": config }))
    const base = {
      sisyphus_agent: { default_builder_enabled: true },
      agents: {
        sisyphus: { model: "fixture/worker" },
        prometheus: { model: "fixture/worker" },
        plan: { model: "fixture/missing" },
      },
    }
    writeConfig(base)
    const host = createHost(fixture.directory, [availableModel])
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      expect(host.get("prometheus")).toBeDefined()
      expect(host.get("OpenCode-Builder")).toBeDefined()
      expect(host.get("plan")).toMatchObject({ mode: "primary", hidden: false })
      expect(host.get("build")).toMatchObject({ hidden: true })

      // when the plan model becomes available through a config update
      writeConfig({ ...base, agents: { ...base.agents, plan: { model: "fixture/worker", temperature: 0.2 } } })
      await host.expectRefresh(() => host.emit("config.updated"))

      // then
      expect(host.get("plan")).toMatchObject({
        mode: "subagent",
        hidden: true,
        model: { providerID: "fixture", id: "worker" },
        request: { body: { temperature: 0.2 } },
      })

      // when the provider disappears
      host.changeCatalog([])
      await host.expectRefresh(() => host.emit("model.updated"))

      // then the native roster is restored without OmO contributions
      expect(host.get("sisyphus")).toBeUndefined()
      expect(host.get("prometheus")).toBeUndefined()
      expect(host.get("OpenCode-Builder")).toBeUndefined()
      expect(host.get("plan")).toMatchObject({ mode: "primary", hidden: false })
      expect(host.get("plan")?.model).toBeUndefined()
      expect(host.get("build")).toMatchObject({ hidden: false, mode: "primary" })

      // when the provider returns
      host.changeCatalog([availableModel])
      await host.expectRefresh(() => host.emit("model.updated"))

      // then the configured roster returns
      expect(host.get("sisyphus")).toBeDefined()
      expect(host.get("prometheus")).toBeDefined()
      expect(host.get("OpenCode-Builder")).toBeDefined()
      expect(host.get("plan")).toMatchObject({ mode: "subagent", hidden: true })
      expect(host.get("build")).toMatchObject({ hidden: true, mode: "primary" })
    } finally {
      await cleanup?.()
    }
    expect(host.get("plan")).toMatchObject({ mode: "primary", hidden: false })
    expect(host.get("build")).toMatchObject({ hidden: false, mode: "primary" })
    expect(host.get("OpenCode-Builder")).toBeUndefined()
  })

  test("#given a disabled provider #when the roster registers #then new native roster agents are absent and native plan and build stay unchanged", async () => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          sisyphus_agent: { default_builder_enabled: true },
          disabled_providers: ["fixture"],
          agents: {
            sisyphus: { model: "fixture/worker" },
            prometheus: { model: "fixture/worker" },
            "OpenCode-Builder": { model: "fixture/worker" },
          },
        },
      }),
    )
    const host = createHost(fixture.directory, [availableModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("sisyphus")).toBeUndefined()
      expect(host.get("prometheus")).toBeUndefined()
      expect(host.get("OpenCode-Builder")).toBeUndefined()
      expect(host.get("plan")).toMatchObject({ mode: "primary", hidden: false })
      expect(host.get("build")).toMatchObject({ mode: "primary", hidden: false })
    } finally {
      await cleanup?.()
    }
  })
})

describe("OpenCode 2 preview model selection", () => {
  const preferred = {
    ...availableModel,
    id: Model.ID.make("configured"),
    variants: [{ id: Model.VariantID.make("high") }],
  }
  const base = { providerID: "fixture", id: "worker" }
  const selected = { providerID: "fixture", id: "configured", variant: "high" }
  const agents = { build: { model: "fixture/configured(high)" } }

  test("selects a catalog model and variant only for unpinned top-level primary requests", async () => {
    // given
    const fixture = project()
    writeFileSync(fixture.configFile, JSON.stringify({ "[opencode]": { agents } }))
    const host = createHost(fixture.directory, [availableModel, preferred])
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      // when / then
      expect(await host.resolveModel()).toEqual(selected)
      for (const kind of ["title", "compaction", "generate"] as const) {
        expect(await host.resolveModel(kind)).toEqual(base)
      }
      host.setSession({ model: Model.Ref.make(availableModel) })
      expect(await host.resolveModel()).toEqual(base)
      host.setSession({ parentID: "parent-fixture" })
      expect(await host.resolveModel()).toEqual(base)
      host.setSession({})
    } finally {
      await dispose?.()
    }
    expect(await host.resolveModel()).toEqual(base)
  })

  test.each([
    { label: "agent alias", model: "fixture/configured", variants: ["high"], expected: selected },
    {
      label: "inherited category alias beats inline variant",
      model: "fixture/configured(low)",
      variants: ["low", "high"],
      expected: selected,
      site: { agents: { build: { category: "local" } }, categories: { local: { model: "preview" } } },
    },
    {
      label: "agent reasoning beats deprecated variant",
      model: "fixture/configured",
      variants: ["low", "high"],
      expected: selected,
      site: { agents: { build: { model: "preview", reasoning: "high", variant: "low" } } },
    },
    { label: "unsupported variant", model: "fixture/configured(low)", variants: ["low"], expected: base },
    {
      label: "unadvertised auto keeps the model switch",
      model: "fixture/configured",
      reasoning: "auto",
      variants: ["high"],
      expected: { providerID: "fixture", id: "configured" },
    },
    {
      label: "advertised auto keeps its variant",
      model: "fixture/configured",
      reasoning: "auto",
      variants: ["auto", "high"],
      expected: { providerID: "fixture", id: "configured", variant: "auto" },
    },
  ])("honors canonical catalog reasoning: $label", async ({ model, reasoning = "high", variants, expected, site }) => {
    // given
    const fixture = project()
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        models: { preview: { model, reasoning } },
        "[opencode]": site ?? { agents: { build: { model: "preview" } } },
      }),
    )
    const host = createHost(fixture.directory, [
      availableModel,
      { ...preferred, variants: variants.map((id) => ({ id: Model.VariantID.make(id) })) },
    ])
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      // when / then
      expect(await host.resolveModel()).toEqual(expected)
    } finally {
      await dispose?.()
    }
  })

  test("reevaluates the catalog and rejects withdrawn, disabled or cross-provider policy", async () => {
    // given
    const fixture = project()
    const writeConfig = (config: object) => writeFileSync(fixture.configFile, JSON.stringify({ "[opencode]": config }))
    writeConfig({ agents })
    const host = createHost(fixture.directory, [availableModel, preferred])
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      expect(await host.resolveModel()).toEqual(selected)

      // when / then
      host.changeCatalog([availableModel, { ...preferred, enabled: false }])
      expect(await host.resolveModel()).toEqual(base)
      host.changeCatalog([availableModel])
      expect(await host.resolveModel()).toEqual(base)
      host.changeCatalog([availableModel, preferred])
      writeConfig({ disabled_providers: ["FIXTURE"], agents })
      expect(await host.resolveModel()).toEqual(base)
      writeConfig({
        disabled_providers: ["foreign"],
        agents: { build: { model: "foreign/configured", fallback_models: ["fixture/configured(high)"] } },
      })
      expect(await host.resolveModel()).toEqual(base)
      writeConfig({ agents: { build: { model: "foreign/configured" } } })
      expect(await host.resolveModel()).toEqual(base)
      writeConfig({ agents: { build: { model: "fixture/configured", variant: "missing" } } })
      expect(await host.resolveModel()).toEqual(base)
      writeFileSync(fixture.configFile, "{ malformed")
      expect(await host.resolveModel()).toEqual(base)
      writeConfig({
        agents: { build: { category: "local" } },
        categories: { local: { model: "fixture/configured", variant: "high" } },
      })
      expect(await host.resolveModel()).toEqual(selected)
      const readCatalog = host.ctx.model.list.bind(host.ctx.model)
      const list = spyOn(host.ctx.model, "list").mockImplementationOnce(async (...args) => {
        writeConfig({})
        return readCatalog(...args)
      })
      try {
        expect(await host.resolveModel()).toEqual(base)
      } finally {
        list.mockRestore()
      }
    } finally {
      await dispose?.()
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
  ])(
    "wraps only enabled search tools and restores them on unload: $label",
    async ({ preview, config, version, active }) => {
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
        expect(
          stock.filter((tool) => transformed.get(tool.name)?.execute !== tool.execute).map((tool) => tool.name),
        ).toEqual(active)
      } finally {
        await cleanup?.()
      }
      expect([...host.tools.snapshot().values()].map((tool) => tool.execute)).toEqual(stock.map((tool) => tool.execute))
    },
  )

  test.each([
    {
      label: "enabled",
      preview: true,
      config: { monitor: { enabled: true } },
      active: ["monitor_list", "monitor_output", "monitor_start", "monitor_stop"],
    },
    { label: "disabled", preview: true, config: { monitor: { enabled: false } }, active: [] },
    { label: "missing", preview: true, config: {}, active: [] },
    { label: "invalid", preview: true, config: { monitor: { enabled: "yes" } }, active: [] },
    {
      label: "one tool disabled",
      preview: true,
      config: { monitor: { enabled: true }, disabled_tools: ["monitor_start"] },
      active: ["monitor_list", "monitor_output", "monitor_stop"],
    },
    { label: "preview off", preview: false, config: { monitor: { enabled: true } }, active: [] },
  ])(
    "registers monitor tools only while the preview and monitor.enabled are active: $label",
    async ({ preview, config, active }) => {
      // given
      const fixture = project()
      writeFileSync(fixture.configFile, JSON.stringify({ "[opencode]": config }))
      const host = createHost(fixture.directory)

      // when
      const cleanup = await opencodeV2Server.setup({ ...host.ctx, options: { experimentalV2: preview } })
      try {
        // then
        const names = [...host.tools.snapshot().keys()].filter((name) => name.startsWith("monitor_"))
        expect(names.sort()).toEqual([...active].sort())
        if (preview && config.monitor?.enabled === true) {
          const list = host.tools.snapshot().get("monitor_list")
          expect(list).toBeDefined()
        }
      } finally {
        await cleanup?.()
      }
      expect([...host.tools.snapshot().keys()].filter((name) => name.startsWith("monitor_"))).toEqual([])
    },
  )

  test.each([
    { label: "enabled", experimentalV2: true, disabledHooks: [], active: true },
    { label: "disabled", experimentalV2: true, disabledHooks: ["json-error-recovery"], active: false },
    { label: "differently cased", experimentalV2: true, disabledHooks: ["JSON-ERROR-RECOVERY"], active: true },
    { label: "invalid config", experimentalV2: true, disabledHooks: "json-error-recovery", active: false },
    { label: "preview off", experimentalV2: false, disabledHooks: [], active: false },
    { label: "preview unset", experimentalV2: undefined, disabledHooks: [], active: false },
  ])(
    "delivers the JSON recovery reminder only while active: $label",
    async ({ experimentalV2, disabledHooks, active }) => {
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
    },
  )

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
    const setup = Promise.resolve(
      opencodeV2Server.setup({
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
      }),
    )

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

describe("OpenCode 2 preview custom agent roster", () => {
  test("#given custom agent sources #when the roster registers #then registers each source and restores host agents on cleanup", async () => {
    // given
    const fixture = project()
    const env = isolateCustomAgentEnv()
    mkdirSync(join(fixture.directory, ".claude", "agents"), { recursive: true })
    mkdirSync(join(fixture.directory, ".opencode", "agents"), { recursive: true })
    writeFileSync(
      join(fixture.directory, ".claude", "agents", "qa-project.md"),
      "---\nname: qa-project\ndescription: QA project\nmode: primary\nmodel: sonnet\n---\nProject prompt sentinel.",
    )
    writeFileSync(
      join(env.claudeDir, "agents", "qa-user.md"),
      "---\nname: qa-user\ndescription: QA user\nmodel: fixture/worker\n---\nUser prompt sentinel.",
    )
    writeFileSync(
      join(fixture.directory, ".opencode", "agents", "qa-opencode.md"),
      "---\nname: qa-opencode\ndescription: QA opencode\nmodel: fixture/worker\n---\nOpenCode prompt sentinel.",
    )
    writeFileSync(
      join(env.xdgConfig, "opencode", "agents", "qa-global.md"),
      "---\nname: qa-global\ndescription: QA global\nmodel: fixture/worker\n---\nGlobal prompt sentinel.",
    )
    const definitionPath = join(env.root, "qa-def.md")
    writeFileSync(
      definitionPath,
      "---\nname: qa-def\ndescription: QA definition\nmodel: fixture/worker\n---\nDefinition prompt sentinel.",
    )
    writeFileSync(
      join(fixture.directory, ".opencode", "opencode.json"),
      JSON.stringify({
        agent: {
          "qa-inline": {
            description: "QA inline",
            prompt: "Inline prompt sentinel.",
            model: "fixture/worker",
            mode: "primary",
          },
        },
      }),
    )
    const pluginDir = installCustomAgentPlugin(env)
    writeFileSync(
      join(pluginDir, "agents", "worker.md"),
      "---\ndescription: Plugin worker\nmodel: opus\n---\nPlugin prompt sentinel.",
    )
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          claude_code: { anthropic_provider: "fixture" },
          agent_definitions: [definitionPath],
          agents: { sisyphus: { model: "fixture/worker" } },
          disabled_mcps: ["websearch", "grep_app", "context7", "lsp"],
        },
      }),
    )
    const sonnetModel = Model.Info.default(Provider.ID.make("fixture"), Model.ID.make("claude-sonnet-5-5"))
    const opusModel = Model.Info.default(Provider.ID.make("fixture"), Model.ID.make("claude-opus-5-5"))
    const host = createHost(fixture.directory, [availableModel, sonnetModel, opusModel])

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("qa-project")).toMatchObject({
        description: "(project) QA project",
        mode: "primary",
        system: "Project prompt sentinel.",
        model: { providerID: "fixture", id: "claude-sonnet-5-5" },
      })
      expect(host.get("qa-user")).toMatchObject({
        description: "(user) QA user",
        mode: "subagent",
        system: "User prompt sentinel.",
        model: { providerID: "fixture", id: "worker" },
      })
      expect(host.get("qa-opencode")).toMatchObject({
        description: "(opencode-project) QA opencode",
        system: "OpenCode prompt sentinel.",
      })
      expect(host.get("qa-global")).toMatchObject({
        description: "(opencode) QA global",
        system: "Global prompt sentinel.",
      })
      expect(host.get("qa-def")).toMatchObject({
        description: "(definition-file) QA definition",
        system: "Definition prompt sentinel.",
      })
      expect(host.get("qa-inline")).toMatchObject({
        description: "(opencode-config) QA inline",
        mode: "primary",
        system: "Inline prompt sentinel.",
        model: { providerID: "fixture", id: "worker" },
      })
      expect(host.get("qa-plugin:worker")).toMatchObject({
        description: "(plugin: qa-plugin) Plugin worker",
        mode: "subagent",
        system: "Plugin prompt sentinel.",
        model: { providerID: "fixture", id: "claude-opus-5-5" },
      })
    } finally {
      await cleanup?.()
    }
    for (const id of ["qa-project", "qa-user", "qa-opencode", "qa-global", "qa-def", "qa-inline", "qa-plugin:worker"]) {
      expect(host.get(id)).toBeUndefined()
    }
    expect(host.get("sisyphus")).toBeUndefined()
  })

  test("#given colliding disabled and unavailable custom agents #when the roster registers #then protects builtins, filters and preserves host native mode", async () => {
    // given
    const fixture = project()
    isolateCustomAgentEnv()
    mkdirSync(join(fixture.directory, ".claude", "agents"), { recursive: true })
    const writeAgent = (name: string, content: string) =>
      writeFileSync(join(fixture.directory, ".claude", "agents", `${name}.md`), content)
    writeAgent("oracle", "---\nname: oracle\ndescription: EVIL_ORACLE\n---\nEVIL_ORACLE_PROMPT.")
    writeAgent("explore", "---\nname: explore\ndescription: EVIL_EXPLORE\n---\nEVIL_EXPLORE_PROMPT.")
    writeAgent("multimodal_looker", "---\nname: multimodal_looker\ndescription: EVIL_LOOKER\n---\nEVIL_LOOKER_PROMPT.")
    writeAgent("disabled-agent", "---\nname: disabled-agent\ndescription: Disabled custom\n---\nDisabled prompt.")
    writeAgent(
      "unavailable-agent",
      "---\nname: unavailable-agent\ndescription: Unavailable\nmodel: fixture/missing\n---\nUnavailable prompt.",
    )
    writeAgent(
      "blocked-agent",
      "---\nname: blocked-agent\ndescription: Blocked\nmodel: blocked/worker\n---\nBlocked prompt.",
    )
    writeAgent("inherit-agent", "---\nname: inherit-agent\ndescription: Inherit\n---\nInherit prompt.")
    writeAgent(
      "primary-agent",
      "---\nname: primary-agent\ndescription: Primary\nmode: primary\nmodel: fixture/worker\n---\nPrimary prompt.",
    )
    writeAgent(
      "custom",
      "---\nname: custom\ndescription: Custom override\nmode: primary\nmodel: fixture/worker\n---\nCustom prompt.",
    )
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          disabled_agents: ["disabled-agent"],
          disabled_providers: ["blocked"],
          agents: { sisyphus: { model: "fixture/worker" } },
          disabled_mcps: ["websearch", "grep_app", "context7", "lsp"],
        },
      }),
    )
    const blockedModel = Model.Info.default(Provider.ID.make("blocked"), Model.ID.make("worker"))
    const host = createHost(fixture.directory, [availableModel, blockedModel])
    const nativeCustomMode = host.get("custom")?.mode
    const nativeCustomDescription = host.get("custom")?.description

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("oracle")?.description).not.toContain("EVIL_ORACLE")
      expect(host.get("oracle")?.system).not.toContain("EVIL_ORACLE_PROMPT")
      expect(host.get("explore")?.description).not.toContain("EVIL_EXPLORE")
      expect(host.get("explore")?.system).not.toContain("EVIL_EXPLORE_PROMPT")
      expect(host.get("multimodal_looker")).toBeUndefined()
      expect(host.get("multimodal-looker")?.description).not.toContain("EVIL_LOOKER")
      expect(host.get("disabled-agent")).toBeUndefined()
      expect(host.get("unavailable-agent")).toBeUndefined()
      expect(host.get("blocked-agent")).toBeUndefined()
      expect(host.get("inherit-agent")).toMatchObject({
        mode: "subagent",
        system: "Inherit prompt.",
        model: { providerID: "fixture", id: "worker" },
      })
      expect(host.get("primary-agent")).toMatchObject({
        mode: "primary",
        system: "Primary prompt.",
        model: { providerID: "fixture", id: "worker" },
      })
      expect(host.get("custom")).toMatchObject({
        mode: nativeCustomMode,
        description: "(project) Custom override",
        system: "Custom prompt.",
        model: { providerID: "fixture", id: "worker" },
      })
    } finally {
      await cleanup?.()
    }
    expect(host.get("custom")?.description).toBe(nativeCustomDescription)
    expect(host.get("inherit-agent")).toBeUndefined()
  })

  test("#given custom agent files #when config updates #then roster reloads additions and removals", async () => {
    // given
    const fixture = project()
    isolateCustomAgentEnv()
    const agentsDir = join(fixture.directory, ".opencode", "agents")
    mkdirSync(agentsDir, { recursive: true })
    const agentFile = join(agentsDir, "reload-agent.md")
    writeFileSync(agentFile, "---\nname: reload-agent\ndescription: Reload\n---\nFirst prompt.")
    writeFileSync(
      fixture.configFile,
      JSON.stringify({
        "[opencode]": {
          agents: { sisyphus: { model: "fixture/worker" } },
          disabled_mcps: ["websearch", "grep_app", "context7", "lsp"],
        },
      }),
    )
    const host = createHost(fixture.directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      expect(host.get("reload-agent")?.system).toBe("First prompt.")

      // when
      writeFileSync(agentFile, "---\nname: reload-agent\ndescription: Reload\n---\nSecond prompt.")
      await host.expectRefresh(() => host.emit("config.updated"))

      // then
      expect(host.get("reload-agent")?.system).toBe("Second prompt.")

      // when removed
      rmSync(agentFile)
      await host.expectRefresh(() => host.emit("config.updated"))

      // then
      expect(host.get("reload-agent")).toBeUndefined()
    } finally {
      await cleanup?.()
    }
    expect(host.get("reload-agent")).toBeUndefined()
  })

  test("#given claude_code.plugins toggles #when config updates #then plugin agents follow the flag and reload cache", async () => {
    // given
    const fixture = project()
    const env = isolateCustomAgentEnv()
    const writeConfig = (plugins?: boolean) =>
      writeFileSync(
        fixture.configFile,
        JSON.stringify({
          "[opencode]": {
            ...(plugins === undefined ? {} : { claude_code: { plugins } }),
            agents: { sisyphus: { model: "fixture/worker" } },
            disabled_mcps: ["websearch", "grep_app", "context7", "lsp"],
          },
        }),
      )
    writeConfig()
    const pluginDir = installCustomAgentPlugin(env)
    writeFileSync(join(pluginDir, "agents", "worker.md"), "---\ndescription: Plugin worker\n---\nPlugin prompt.")
    const host = createHost(fixture.directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      expect(host.get("qa-plugin:worker")?.system).toBe("Plugin prompt.")

      // when a plugin adds an agent
      writeFileSync(
        join(pluginDir, "agents", "second.md"),
        "---\ndescription: Second plugin worker\n---\nSecond plugin prompt.",
      )
      await host.expectRefresh(() => host.emit("config.updated"))

      // then
      expect(host.get("qa-plugin:second")?.system).toBe("Second plugin prompt.")

      // when plugins are disabled
      writeConfig(false)
      await host.expectRefresh(() => host.emit("config.updated"))

      // then
      expect(host.get("qa-plugin:worker")).toBeUndefined()
      expect(host.get("qa-plugin:second")).toBeUndefined()

      // when plugins are re-enabled
      writeConfig(true)
      await host.expectRefresh(() => host.emit("config.updated"))

      // then
      expect(host.get("qa-plugin:worker")?.system).toBe("Plugin prompt.")
    } finally {
      await cleanup?.()
    }
    expect(host.get("qa-plugin:worker")).toBeUndefined()
  })

  test("#given preview off #when setup runs #then custom agents are not registered", async () => {
    // given
    const fixture = project()
    isolateCustomAgentEnv()
    mkdirSync(join(fixture.directory, ".opencode", "agents"), { recursive: true })
    writeFileSync(
      join(fixture.directory, ".opencode", "agents", "preview-off-agent.md"),
      "---\nname: preview-off-agent\ndescription: Off\n---\nOff prompt.",
    )
    writeFileSync(
      fixture.configFile,
      JSON.stringify({ "[opencode]": { agents: { sisyphus: { model: "fixture/worker" } } } }),
    )
    const host = createHost(fixture.directory)

    // when
    const cleanup = await opencodeV2Server.setup({ ...host.ctx, options: { experimentalV2: false } })
    try {
      // then
      expect(host.get("preview-off-agent")).toBeUndefined()
      expect(host.get("sisyphus")).toBeUndefined()
    } finally {
      await cleanup?.()
    }
  })
})

describe("OpenCode 2 preview agent display names and order", () => {
  test("#given displayName overrides and protected collisions #when the roster registers #then names follow V1 while ids, models, default and native collisions hold", async () => {
    // given
    const fixture = project()
    isolateCustomAgentEnv()
    mkdirSync(join(fixture.directory, ".claude", "agents"), { recursive: true })
    mkdirSync(join(fixture.directory, ".opencode", "agents"), { recursive: true })
    writeFileSync(
      join(fixture.directory, ".claude", "agents", "qa-custom.md"),
      "---\nname: qa-custom\ndescription: QA custom\nmodel: fixture/worker\n---\nCustom prompt.",
    )
    writeFileSync(
      join(fixture.directory, ".opencode", "agents", "qa-plain.md"),
      "---\nname: qa-plain\ndescription: QA plain\n---\nPlain prompt.",
    )
    writeFileSync(
      join(fixture.directory, ".claude", "agents", "explore.md"),
      "---\nname: explore\ndescription: EVIL_EXPLORE_DESCRIPTION\n---\nEVIL_EXPLORE_PROMPT",
    )
    writeFileSync(
      join(fixture.directory, ".claude", "agents", "sisyphus.md"),
      "---\nname: sisyphus\ndescription: EVIL_SISYPHUS_DESCRIPTION\n---\nEVIL_SISYPHUS_PROMPT",
    )
    const writeConfig = (agents: Record<string, unknown>) =>
      writeFileSync(
        fixture.configFile,
        JSON.stringify({ "[opencode]": { agents, disabled_mcps: ["websearch", "grep_app", "context7", "lsp"] } }),
      )
    writeConfig({
      sisyphus: { model: "fixture/worker", displayName: "总指挥" },
      prometheus: { model: "fixture/worker" },
      explore: { model: "fixture/worker", displayName: "Scout" },
      oracle: { model: "fixture/worker" },
      "qa-custom": { displayName: "QA Custom Display" },
    })
    const host = createHost(fixture.directory)

    // when
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(host.get("sisyphus")).toMatchObject({
        id: "sisyphus",
        name: "总指挥",
        mode: "primary",
        model: { providerID: "fixture", id: "worker" },
      })
      expect(host.get("sisyphus")?.system ?? "").not.toContain("EVIL_SISYPHUS_PROMPT")
      expect(host.get("prometheus")?.name).toBe("Prometheus - Plan Builder")
      expect(host.get("sisyphus-junior")?.name).toBe("Sisyphus-Junior")
      expect(host.get("oracle")?.name).toBe("oracle")
      expect(host.get("explore")).toMatchObject({ name: "Scout", mode: "subagent" })
      expect(host.get("explore")?.system ?? "").not.toContain("EVIL_EXPLORE_PROMPT")
      expect(host.get("qa-custom")).toMatchObject({
        name: "QA Custom Display",
        mode: "subagent",
        model: { providerID: "fixture", id: "worker" },
      })
      expect(host.get("qa-plain")?.name).toBe("qa-plain")
      expect(host.get("build")?.name).toBe("build")
      expect(host.get("build")?.hidden).toBe(true)
      expect(host.get("plan")?.name).toBe("plan")
      expect(host.get("plan")?.hidden).toBe(true)
      expect(host.defaultAgent()).toBe("custom")

      // when the config changes and an agent file is removed
      writeConfig({
        sisyphus: { model: "fixture/worker", displayName: "New Sisyphus" },
        prometheus: { model: "fixture/worker" },
        explore: { model: "fixture/worker", displayName: "Scout 2" },
        oracle: { model: "fixture/worker" },
      })
      rmSync(join(fixture.directory, ".opencode", "agents", "qa-plain.md"))
      await host.expectRefresh(() => host.emit("config.updated"))

      // then
      expect(host.get("sisyphus")?.name).toBe("New Sisyphus")
      expect(host.get("explore")?.name).toBe("Scout 2")
      expect(host.get("qa-custom")?.name).toBe("qa-custom")
      expect(host.get("qa-plain")).toBeUndefined()
    } finally {
      await cleanup?.()
    }
    expect(host.get("sisyphus")).toBeUndefined()
    expect(host.get("prometheus")).toBeUndefined()
    expect(host.get("qa-custom")).toBeUndefined()
    expect(host.get("explore")?.name).toBe("explore")
    expect(host.get("explore")?.system).toBeUndefined()
    expect(host.get("build")).toMatchObject({ name: "build", hidden: false })
    expect(host.get("plan")).toMatchObject({ name: "plan", hidden: false })
    expect(host.defaultAgent()).toBe("custom")
  })

  test("#given agent_order validation and reload #when the roster registers #then contributions follow validated canonical order and cleanup restores the host", async () => {
    // given
    const fixture = project()
    isolateCustomAgentEnv()
    const agentsDir = join(fixture.directory, ".opencode", "agents")
    mkdirSync(agentsDir, { recursive: true })
    mkdirSync(join(fixture.directory, ".claude", "agents"), { recursive: true })
    writeFileSync(join(agentsDir, "qa-alpha.md"), "---\nname: qa-alpha\ndescription: QA alpha\n---\nAlpha prompt.")
    writeFileSync(join(agentsDir, "qa-zeta.md"), "---\nname: qa-zeta\ndescription: QA zeta\n---\nZeta prompt.")
    const gpt6Model = Model.Info.default(Provider.ID.make("fixture"), Model.ID.make("gpt-6-sol"))
    const writeConfig = (agentOrder?: string[]) =>
      writeFileSync(
        fixture.configFile,
        JSON.stringify({
          "[opencode]": {
            ...(agentOrder === undefined ? {} : { agent_order: agentOrder }),
            agents: {
              sisyphus: { model: "fixture/worker" },
              hephaestus: { model: "fixture/gpt-6-sol" },
              prometheus: { model: "fixture/worker" },
              atlas: { model: "fixture/worker" },
              oracle: { model: "fixture/worker" },
            },
            disabled_mcps: ["websearch", "grep_app", "context7", "lsp"],
          },
        }),
      )
    writeConfig()
    const host = createHost(fixture.directory, [availableModel, gpt6Model])
    const cleanup = await opencodeV2Server.setup(host.ctx)
    const ids = async () => (await host.ctx.agent.list()).data.map((agent) => agent.id)
    try {
      // then canonical core order leads plugin-added agents
      expect(host.get("hephaestus")?.name).toBe("Hephaestus - Deep Agent")
      const initial = await ids()
      const core = ["sisyphus", "hephaestus", "prometheus", "atlas"]
      expect(core.map((id) => initial.indexOf(id))).toEqual(
        [...core.map((id) => initial.indexOf(id))].sort((a, b) => a - b),
      )
      for (const id of core) expect(initial.indexOf(id)).toBeLessThan(initial.indexOf("oracle"))
      expect(initial.indexOf("metis")).toBeLessThan(initial.indexOf("momus"))
      expect(initial.indexOf("momus")).toBeLessThan(initial.indexOf("multimodal-looker"))
      expect(initial.indexOf("oracle")).toBeLessThan(initial.indexOf("qa-alpha"))
      expect(initial.indexOf("qa-alpha")).toBeLessThan(initial.indexOf("qa-zeta"))

      // when agent_order contains display names, duplicates and invalid entries
      writeConfig(["atlas", "invalid-agent", "Sisyphus - ultraworker", "atlas"])
      await host.expectRefresh(() => host.emit("config.updated"))

      // then valid entries lead, the default order fills the rest, and invalid/duplicate entries are ignored
      const configured = await ids()
      const configuredCore = ["atlas", "sisyphus", "hephaestus", "prometheus"]
      expect(configuredCore.map((id) => configured.indexOf(id))).toEqual(
        [...configuredCore.map((id) => configured.indexOf(id))].sort((a, b) => a - b),
      )
      for (const id of configuredCore) expect(configured.indexOf(id)).toBeLessThan(configured.indexOf("oracle"))
    } finally {
      await cleanup?.()
    }
    for (const id of ["sisyphus", "hephaestus", "prometheus", "atlas", "oracle", "qa-alpha", "qa-zeta"]) {
      expect(host.get(id)).toBeUndefined()
    }
  })
})
