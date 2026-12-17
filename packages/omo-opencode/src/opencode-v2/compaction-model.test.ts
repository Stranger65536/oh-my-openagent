import { describe, expect, onTestFinished, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { AgentEditor } from "@opencode/plugin/promise/agent"
import type { SessionModelResolve } from "@opencode/plugin/promise/session"
import { _flushForTesting, _resetLoggerForTesting, _setLoggerForTesting } from "../shared/logger"
import { configuredCompactionTarget, splitCompactionModel } from "./compaction-model"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

const baseModel = {
  ...Model.Info.default(Provider.ID.make("fixture"), Model.ID.make("worker")),
  enabled: true,
}
const compactorModel = {
  ...Model.Info.default(Provider.ID.make("fixture"), Model.ID.make("compactor")),
  enabled: true,
  variants: [
    { id: Model.VariantID.make("none") },
    { id: Model.VariantID.make("low") },
    { id: Model.VariantID.make("high") },
  ],
}
const secondModel = {
  ...Model.Info.default(Provider.ID.make("fixture"), Model.ID.make("second")),
  enabled: true,
}

function project(config: unknown = {}) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-compaction-model-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function createHost(
  directory: string,
  options: { preview?: boolean; workspaceID?: string; catalog?: ReturnType<typeof modelInfo>[] } = {},
) {
  let catalog = options.catalog ?? [baseModel, compactorModel, secondModel]
  const sessions = createSessionHookTestHost()
  let roster: ReturnType<AgentEditor["list"]> = []
  let replay: ((editor: AgentEditor) => void) | undefined
  const reload = () => {
    const agents = new Map<string, ReturnType<AgentEditor["list"]>[number]>([
      ["build", Agent.Info.default(Agent.ID.make("build"))],
    ])
    replay?.({
      list: () => [...agents.values()],
      get: (id) => agents.get(id),
      default: () => {},
      update(id, update) {
        const agent = agents.get(id) ?? Agent.Info.default(Agent.ID.make(id))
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
    options: { experimentalV2: options.preview ?? true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    agent: {
      async get({ agentID }: { agentID: string }) {
        return { data: roster.find(({ id }) => id === agentID) }
      },
      async transform(transform: (editor: AgentEditor) => void) {
        replay = transform
        reload()
        return {
          async dispose() {
            replay = undefined
            reload()
          },
        }
      },
      async reload() {
        reload()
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
    session: {
      ...sessions.session,
      async get() {
        return {}
      },
    },
    tool: createToolHookTestHost().tool,
    mcp: createMcpTestHost().mcp,
    event: {
      async *subscribe({ signal }: { signal?: AbortSignal }) {
        if (!signal) return
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
      },
    },
  } as unknown as Plugin.Context
  reload()
  return {
    ctx,
    async resolve(
      kind: SessionModelResolve["kind"] = "compaction",
      input: { agent?: string; model?: ReturnType<typeof modelInfo> } = {},
    ) {
      const model = input.model ?? baseModel
      const event = {
        sessionID: "ses_fixture" as SessionModelResolve["sessionID"],
        agent: Agent.ID.make(input.agent ?? "build"),
        kind,
        model: { providerID: model.providerID, id: model.id },
      }
      await sessions.dispatch("experimental.model.resolve", event)
      return event.model
    },
    setCatalog(next: typeof catalog) {
      catalog = next
    },
  }
}

function modelInfo(id: string, provider = "fixture") {
  return {
    ...Model.Info.default(Provider.ID.make(provider), Model.ID.make(id)),
    enabled: true,
    variants: [] as Array<{ id: Model.VariantID }>,
  }
}

function writeConfig(directory: string, config: unknown) {
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
}

describe("compaction model resolution", () => {
  test("#given provider/model strings #when splitCompactionModel runs #then it follows V1 first-slash semantics", () => {
    // given / when / then
    expect(splitCompactionModel("openai/gpt-4-compact")).toEqual({ providerID: "openai", modelID: "gpt-4-compact" })
    expect(splitCompactionModel("openrouter/openai/gpt:free")).toEqual({
      providerID: "openrouter",
      modelID: "openai/gpt:free",
    })
    expect(splitCompactionModel("fixture/model(high)")).toEqual({ providerID: "fixture", modelID: "model(high)" })
    for (const raw of ["", "noprovider", "/model", "provider/"]) expect(splitCompactionModel(raw)).toBeUndefined()
  })

  test.each([
    { label: "display name", agent: "Atlas - Plan Executor", key: "atlas" },
    { label: "legacy display name", agent: "Sisyphus (Ultraworker)", key: "sisyphus" },
    { label: "case-insensitive key", agent: "BUILD", key: "build" },
  ])("#given $label #when resolving the agent override #then it uses the V1 agent key", ({ agent, key }) => {
    // given
    const config = { agents: { [key]: { compaction: { model: "fixture/compactor" } } } }
    // when
    const target = configuredCompactionTarget({ agent, model: { providerID: "fixture", id: "worker" } }, config)
    // then
    expect(target).toEqual({ kind: "configured", id: "compactor" })
  })

  test("#given conflicting reasoning and deprecated variant #when resolving #then reasoning wins", () => {
    // given
    const config = {
      agents: { build: { compaction: { model: "fixture/compactor", reasoning: "high", variant: "low" } } },
    }
    // when
    const target = configuredCompactionTarget(
      { agent: "build", model: { providerID: "fixture", id: "worker" } },
      config,
    )
    // then
    expect(target).toEqual({ kind: "configured", id: "compactor", variant: "high" })
  })

  test("#given reasoning without a model override #when resolving #then it keeps the current model id", () => {
    // given
    const config = { agents: { build: { compaction: { reasoning: "off" } } } }
    // when
    const target = configuredCompactionTarget(
      { agent: "build", model: { providerID: "fixture", id: "worker" } },
      config,
    )
    // then
    expect(target).toEqual({ kind: "configured", id: "worker", variant: "off" })
  })

  test("#given a cross-provider target #when resolving #then it reports cross-provider instead of configured", () => {
    // given
    const config = { agents: { build: { compaction: { model: "foreign/compactor" } } } }
    // when
    const target = configuredCompactionTarget(
      { agent: "build", model: { providerID: "fixture", id: "worker" } },
      config,
    )
    // then
    expect(target).toEqual({ kind: "cross-provider", providerID: "foreign", modelID: "compactor" })
  })

  test("#given no compaction config or a malformed model #when resolving #then it stays unchanged", () => {
    // given / when / then
    expect(configuredCompactionTarget({ agent: "build", model: { providerID: "fixture", id: "worker" } }, {})).toEqual({
      kind: "none",
    })
    expect(
      configuredCompactionTarget(
        { agent: "build", model: { providerID: "fixture", id: "worker" } },
        { agents: { build: { compaction: { model: "noprovider" } } } },
      ),
    ).toEqual({ kind: "none" })
  })
})

describe("OpenCode 2 preview compaction model hook", () => {
  test("targets a same-provider model for compaction only and leaves primary, title and generate resolution intact", async () => {
    // given
    const directory = project({
      agents: {
        build: { model: "fixture/second", compaction: { model: "fixture/compactor" } },
      },
    })
    const host = createHost(directory)

    // when
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "compactor" })
      expect(await host.resolve("primary")).toEqual({ providerID: "fixture", id: "second" })
      expect(await host.resolve("title")).toEqual({ providerID: "fixture", id: "worker" })
      expect(await host.resolve("generate")).toEqual({ providerID: "fixture", id: "worker" })
    } finally {
      await dispose?.()
    }
    expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "worker" })
  })

  test("applies a hidden target model without catalog validation", async () => {
    // given
    const directory = project({ agents: { build: { compaction: { model: "fixture/hidden" } } } })
    const host = createHost(directory)

    // when
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "hidden" })
    } finally {
      await dispose?.()
    }
  })

  test.each([
    { label: "high", reasoning: "high", expected: "high" },
    { label: "off normalized to none", reasoning: "off", expected: "none" },
  ])("applies validated compaction reasoning: $label", async ({ reasoning, expected }) => {
    // given
    const directory = project({
      agents: { build: { compaction: { model: "fixture/compactor", reasoning } } },
    })
    const host = createHost(directory)

    // when
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(await host.resolve("compaction")).toEqual({
        providerID: "fixture",
        id: "compactor",
        variant: expected,
      })
    } finally {
      await dispose?.()
    }
  })

  test("drops an unsupported reasoning variant, keeps the model target and logs a structured skip", async () => {
    // given
    const directory = project({
      agents: { build: { compaction: { model: "fixture/compactor", reasoning: "bogus" } } },
    })
    const logFile = join(directory, "compaction-model.log")
    _setLoggerForTesting({ filePath: logFile })
    onTestFinished(() => _resetLoggerForTesting())
    const host = createHost(directory)

    // when
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "compactor" })
      _flushForTesting()
      expect(readFileSync(logFile, "utf8")).toContain("compaction reasoning skipped")
    } finally {
      await dispose?.()
    }
  })

  test("drops reasoning for a hidden target model that has no catalog variants", async () => {
    // given
    const directory = project({
      agents: { build: { compaction: { model: "fixture/hidden", reasoning: "high" } } },
    })
    const host = createHost(directory)

    // when
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "hidden" })
    } finally {
      await dispose?.()
    }
  })

  test("leaves a cross-provider target unchanged and logs a structured skip", async () => {
    // given
    const directory = project({ agents: { build: { compaction: { model: "foreign/compactor" } } } })
    const logFile = join(directory, "compaction-model.log")
    _setLoggerForTesting({ filePath: logFile })
    onTestFinished(() => _resetLoggerForTesting())
    const host = createHost(directory)

    // when
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "worker" })
      _flushForTesting()
      const log = readFileSync(logFile, "utf8")
      expect(log).toContain("compaction model skipped: cross-provider selection is host-limited")
      expect(log).toContain("targetProviderID")
      expect(log).toContain("foreign")
    } finally {
      await dispose?.()
    }
  })

  test.each([
    { label: "non-local workspace", options: { workspaceID: "wrk_fixture" } },
    { label: "preview off", options: { preview: false } },
  ])("stays inert for $label", async ({ options }) => {
    // given
    const directory = project({ agents: { build: { compaction: { model: "fixture/compactor" } } } })
    const host = createHost(directory, options)

    // when
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "worker" })
    } finally {
      await dispose?.()
    }
  })

  test.each([
    {
      label: "invalid schema value",
      raw: JSON.stringify({ "[opencode]": { agents: { build: { compaction: { model: 42 } } } } }),
    },
    { label: "malformed config", raw: "{ malformed" },
  ])("ignores $label and keeps the compaction model unchanged", async ({ raw }) => {
    // given
    const directory = project()
    writeFileSync(join(directory, ".omo", "omo.json"), raw)
    const host = createHost(directory)

    // when
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "worker" })
    } finally {
      await dispose?.()
    }
  })

  test("reads live config per compaction resolve and ignores malformed edits", async () => {
    // given
    const directory = project({ agents: { build: { compaction: { model: "fixture/compactor" } } } })
    const host = createHost(directory)
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "compactor" })

      // when
      writeConfig(directory, { agents: { build: { compaction: { model: "fixture/second" } } } })
      expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "second" })
      writeFileSync(join(directory, ".omo", "omo.json"), "{ malformed")

      // then
      expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "worker" })
    } finally {
      await dispose?.()
    }
  })

  test("applies reasoning-only config to the current compaction model", async () => {
    // given
    const directory = project({ agents: { build: { compaction: { reasoning: "high" } } } })
    const withWorkerVariants = {
      ...baseModel,
      variants: [{ id: Model.VariantID.make("high") }],
    }
    const host = createHost(directory, { catalog: [withWorkerVariants, compactorModel] })

    // when
    const dispose = await opencodeV2Server.setup(host.ctx)
    try {
      // then
      expect(await host.resolve("compaction")).toEqual({ providerID: "fixture", id: "worker", variant: "high" })
    } finally {
      await dispose?.()
    }
  })
})
