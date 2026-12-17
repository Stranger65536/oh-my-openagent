import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { SessionModelResolve, SessionPrompt } from "@opencode/plugin/promise/session"
import { getAgentDisplayName } from "../shared/agent-display-names"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type ResolveEvent = SessionModelResolve
type StoredAssistant = { readonly type: "assistant"; readonly agent: string; readonly model: ResolveEvent["model"] }
type BusEvent = {
  readonly type: string
  readonly data: Record<string, unknown>
  readonly location?: { directory: string; workspaceID?: string }
}

const sessionA = "ses_fixture_a" as SessionPrompt["sessionID"]
const sessionB = "ses_fixture_b" as SessionPrompt["sessionID"]
const hephaestusDisplay = getAgentDisplayName("hephaestus")

function catalogModel(id: string, options: { provider?: string; enabled?: boolean; variants?: string[] } = {}) {
  const base = Model.Info.default(Provider.ID.make(options.provider ?? "openai"), Model.ID.make(id))
  return {
    ...base,
    enabled: options.enabled ?? true,
    variants: (options.variants ?? []).map((variant) => ({ id: Model.VariantID.make(variant) })),
  }
}

const defaultCatalog = [
  catalogModel("gpt-5.5", { variants: ["low", "medium", "high", "xhigh"] }),
  catalogModel("gpt-6-sol", { variants: ["low", "medium", "high", "xhigh"] }),
  catalogModel("gpt-5.6-sol", { variants: ["low", "medium", "high"] }),
  catalogModel("gpt-5.4", { variants: ["low", "medium", "high"] }),
  catalogModel("gpt-4o", { variants: ["low", "medium"] }),
  catalogModel("claude-opus-4-7", { variants: ["low", "medium", "high", "max"] }),
]

function ref(id: string, variant?: string): ResolveEvent["model"] {
  const parsed = Model.Ref.parse(`openai/${id}`)
  return variant === undefined ? parsed : { ...parsed, variant: Model.VariantID.make(variant) }
}

function createEventBus() {
  const listeners = new Set<{
    types: readonly string[] | undefined
    push: (event: BusEvent) => void
  }>()
  return {
    subscribe(options: { types?: readonly string[]; signal?: AbortSignal }) {
      let closed = false
      const queue: BusEvent[] = []
      let wake: (() => void) | undefined
      const finish = () => {
        closed = true
        listeners.delete(entry)
        wake?.()
        wake = undefined
      }
      const entry = {
        types: options.types,
        push(event: BusEvent) {
          if (closed) return
          queue.push(event)
          wake?.()
          wake = undefined
        },
      }
      listeners.add(entry)
      options.signal?.addEventListener("abort", finish, { once: true })
      return (async function* () {
        try {
          while (!closed && !options.signal?.aborted) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve
              })
              if (closed || options.signal?.aborted) return
            }
            while (queue.length > 0 && !closed) {
              const item = queue.shift()
              if (item) yield item
            }
          }
        } finally {
          finish()
        }
      })()
    },
  }
}

function project(config: unknown = {}) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-model-family-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function createHost(
  directory: string,
  options: {
    catalog?: ReturnType<typeof catalogModel>[]
    preview?: boolean | "unset"
    workspaceID?: string
    listError?: Error
  } = {},
) {
  let catalog = options.catalog ?? defaultCatalog
  let listError = options.listError
  const history = new Map<string, StoredAssistant[]>()
  const sessions = createSessionHookTestHost(async ({ sessionID }) => [...(history.get(sessionID) ?? [])])
  const bus = createEventBus()
  const sessionState = new Map<string, { agent?: string; model?: ResolveEvent["model"] }>()
  const agentModels = new Map<string, ResolveEvent["model"] | undefined>()
  const availableAgents = new Set(["build", "sisyphus", "hephaestus"])
  const switched: Array<{ sessionID: string; agent: string }> = []
  let switchError: Error | undefined
  let sessionGetError: Error | undefined
  const tools = createToolHookTestHost()
  const mcp = createMcpTestHost()
  const previewOptions = options.preview === "unset" ? {} : { experimentalV2: options.preview ?? true }
  const context = {
    app: { version: "2.5.1" },
    options: previewOptions,
    location: { directory, workspaceID: options.workspaceID },
    agent: {
      async get({ agentID: requested }: { agentID: string }) {
        if (!availableAgents.has(requested)) throw new Error(`Agent not found: ${requested}`)
        const agent = Agent.Info.default(Agent.ID.make(requested))
        return { data: { ...agent, model: agentModels.get(requested) } }
      },
      async transform() {
        return { async dispose() {} }
      },
      async reload() {},
    },
    model: {
      async list() {
        if (listError) throw listError
        return { data: catalog }
      },
      async default() {
        return { data: catalog[0] }
      },
    },
    session: {
      ...sessions.session,
      async get({ sessionID }: { sessionID: string }) {
        if (sessionGetError) throw sessionGetError
        const state = sessionState.get(sessionID)
        return state === undefined ? undefined : { id: sessionID, ...state }
      },
      async switchAgent({ sessionID, agent }: { sessionID: string; agent: string }) {
        if (switchError) throw switchError
        switched.push({ sessionID, agent })
        const state = sessionState.get(sessionID) ?? {}
        sessionState.set(sessionID, { ...state, agent })
      },
      prompt() {
        throw new Error("Unexpected plugin prompt admission")
      },
      synthetic() {
        throw new Error("Unexpected plugin synthetic admission")
      },
      compact() {
        throw new Error("Unexpected plugin compaction admission")
      },
      command() {
        throw new Error("Unexpected plugin command admission")
      },
    },
    tool: tools.tool,
    mcp: mcp.mcp,
    event: {
      subscribe: (request: { types?: readonly string[]; signal?: AbortSignal }) => bus.subscribe(request),
    },
  } as Plugin.Context

  let counter = 0
  async function admit(options: { sessionID?: SessionPrompt["sessionID"] } = {}) {
    const sessionID = options.sessionID ?? sessionA
    const messageID = `msg_${++counter}` as SessionPrompt["messageID"]
    const event: SessionPrompt = {
      sessionID,
      messageID,
      prompt: { text: "Fixture prompt" },
      delivery: "steer",
    }
    await sessions.dispatch("prompt", event)
  }

  async function resolve(
    model: ResolveEvent["model"],
    options: { sessionID?: SessionPrompt["sessionID"]; kind?: ResolveEvent["kind"]; agent?: string } = {},
  ) {
    const event: ResolveEvent = {
      sessionID: options.sessionID ?? sessionA,
      agent: Agent.ID.make(options.agent ?? "sisyphus"),
      kind: options.kind ?? "primary",
      model,
    }
    await sessions.dispatch("experimental.model.resolve", event)
    return event.model
  }

  return {
    ctx: context,
    bus,
    sessions,
    admitted: admit,
    resolve,
    switched,
    recordedSwitch: (sessionID: string, agent: string) =>
      switched.some((entry) => entry.sessionID === sessionID && entry.agent === agent),
    setSession(sessionID: string, state: { agent?: string; model?: ResolveEvent["model"] } | undefined) {
      if (state === undefined) sessionState.delete(sessionID)
      else sessionState.set(sessionID, state)
    },
    sessionState,
    setAgentModel(agent: string, model: ResolveEvent["model"] | undefined) {
      agentModels.set(agent, model)
    },
    setAgentAvailable(agent: string, available: boolean) {
      if (available) availableAgents.add(agent)
      else availableAgents.delete(agent)
    },
    setSwitchError(error: Error | undefined) {
      switchError = error
    },
    setSessionGetError(error: Error | undefined) {
      sessionGetError = error
    },
    setHistory(sessionID: string, messages: StoredAssistant[]) {
      history.set(sessionID, messages)
    },
    setCatalog(next: typeof catalog) {
      catalog = next
    },
    setListError(next: Error | undefined) {
      listError = next
    },
  }
}

async function setup(
  config: unknown = {},
  options: {
    catalog?: ReturnType<typeof catalogModel>[]
    preview?: boolean | "unset"
    workspaceID?: string
    listError?: Error
  } = {},
) {
  const directory = project(config)
  const host = createHost(directory, options)
  const cleanup = await opencodeV2Server.setup(host.ctx)
  return { directory, host, cleanup }
}

describe("OpenCode 2 preview model-family guards", () => {
  test.each([
    { label: "preview off", config: {}, preview: false },
    { label: "preview unset", config: {}, preview: "unset" as const },
    { label: "both hooks disabled", config: { disabled_hooks: ["no-sisyphus-gpt", "no-hephaestus-non-gpt"] } },
    { label: "invalid config", config: { disabled_hooks: "no-sisyphus-gpt" } },
    { label: "non-local workspace", config: {}, workspaceID: "wrk_fixture" },
  ])("#when $label #then all model-family guards stay inactive", async ({ config, preview, workspaceID }) => {
    // given
    const { host, cleanup } = await setup(config, { preview, workspaceID })
    host.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-4o") })
    try {
      // when
      await host.admitted()
      const hephaestus = await host.resolve(ref("claude-opus-4-7"), { agent: "hephaestus" })
      const variant = await host.resolve(ref("gpt-5.5", "default"))

      // then
      expect(host.switched).toEqual([])
      expect(hephaestus).toEqual(ref("claude-opus-4-7"))
      expect(variant).toEqual(ref("gpt-5.5", "default"))
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    {
      label: "no-hephaestus-non-gpt disabled only",
      disabled: ["no-hephaestus-non-gpt"],
      refusesHephaestus: false,
      appliesVariant: true,
      redirectsSisyphus: true,
    },
    {
      label: "no-sisyphus-gpt disabled only",
      disabled: ["no-sisyphus-gpt"],
      refusesHephaestus: true,
      appliesVariant: false,
      redirectsSisyphus: false,
    },
    {
      label: "differently cased disabled name",
      disabled: ["NO-HEPHAESTUS-NON-GPT", "NO-SISYPHUS-GPT"],
      refusesHephaestus: true,
      appliesVariant: true,
      redirectsSisyphus: true,
    },
  ])(
    "#when $label #then disabled_hooks gates each model-family guard independently",
    async ({ disabled, refusesHephaestus, appliesVariant, redirectsSisyphus }) => {
      // given
      const { host, cleanup } = await setup({ disabled_hooks: disabled })
      host.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-4o") })
      host.setSession(sessionB, { agent: "hephaestus", model: ref("claude-opus-4-7") })
      try {
        // when
        const refusal = host.resolve(ref("claude-opus-4-7"), {
          sessionID: sessionB,
          agent: "hephaestus",
        })
        const variant = await host.resolve(ref("gpt-5.5", "default"))
        await host.admitted()

        // then
        if (refusesHephaestus) {
          await expect(refusal).rejects.toMatchObject({ name: "HephaestusRequiresGptError" })
        } else {
          expect(await refusal).toEqual(ref("claude-opus-4-7"))
        }
        expect(variant).toEqual(appliesVariant ? ref("gpt-5.5", "medium") : ref("gpt-5.5", "default"))
        expect(host.recordedSwitch(sessionA, "hephaestus")).toBe(redirectsSisyphus)
      } finally {
        await cleanup?.()
      }
    },
  )

  test("refuses a non-GPT Hephaestus primary with the exact V1 error", async () => {
    // given
    const { host, cleanup } = await setup()
    try {
      // when
      const refusal = host.resolve(ref("claude-opus-4-7"), { agent: "hephaestus" })

      // then
      await expect(refusal).rejects.toMatchObject({
        name: "HephaestusRequiresGptError",
        message: "Hephaestus requires a GPT-family model (got claude-opus-4-7). Use Sisyphus for non-GPT models.",
      })
    } finally {
      await cleanup?.()
    }
  })

  test("normalizes the Hephaestus display name before refusing non-GPT models", async () => {
    // given
    const { host, cleanup } = await setup()
    try {
      // when
      const refusal = host.resolve(ref("claude-opus-4-7"), { agent: hephaestusDisplay })

      // then
      await expect(refusal).rejects.toMatchObject({
        name: "HephaestusRequiresGptError",
        message: "Hephaestus requires a GPT-family model (got claude-opus-4-7). Use Sisyphus for non-GPT models.",
      })
    } finally {
      await cleanup?.()
    }
  })

  test("allows GPT Hephaestus models and leaves non-primary requests untouched", async () => {
    // given
    const { host, cleanup } = await setup()
    try {
      // when
      const gpt = await host.resolve(ref("gpt-5.5"), { agent: "hephaestus" })
      const title = await host.resolve(ref("claude-opus-4-7"), { agent: "hephaestus", kind: "title" })
      const compaction = await host.resolve(ref("claude-opus-4-7"), {
        agent: "hephaestus",
        kind: "compaction",
      })

      // then
      expect(gpt).toEqual(ref("gpt-5.5"))
      expect(title).toEqual(ref("claude-opus-4-7"))
      expect(compaction).toEqual(ref("claude-opus-4-7"))
    } finally {
      await cleanup?.()
    }
  })

  test("honors hephaestus.allow_non_gpt_model from the OmO config", async () => {
    // given
    const { host, cleanup } = await setup({
      agents: { hephaestus: { allow_non_gpt_model: true } },
    })
    try {
      // when
      const resolved = await host.resolve(ref("claude-opus-4-7"), { agent: "hephaestus" })

      // then
      expect(resolved).toEqual(ref("claude-opus-4-7"))
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    { label: "gpt-5.5", model: "gpt-5.5", expected: "medium" },
    { label: "gpt-6 Sol", model: "gpt-6-sol", expected: "high" },
    { label: "gpt-5.6 Sol fallback chain", model: "gpt-5.6-sol", expected: "medium" },
  ])("#when Sisyphus uses $label #then it requests the native variant $expected", async ({ model, expected }) => {
    // given
    const { host, cleanup } = await setup()
    try {
      // when
      const resolved = await host.resolve(ref(model, "default"))

      // then
      expect(resolved).toEqual(ref(model, expected))
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    { label: "gpt-5.4 native model without chain variant", model: "gpt-5.4" },
    { label: "non-native gpt-4o", model: "gpt-4o" },
    { label: "non-GPT Claude", model: "claude-opus-4-7" },
    { label: "high model id", model: "gpt-5.5-high" },
    { label: "dotted high model id", model: "gpt-5.4-high" },
  ])("#when Sisyphus uses $label #then no GPT-native variant is applied", async ({ model }) => {
    // given
    const { host, cleanup } = await setup()
    try {
      // when
      const resolved = await host.resolve(ref(model, "default"))

      // then
      expect(resolved).toEqual(ref(model, "default"))
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    { label: "explicit low variant", variant: "low" },
    { label: "explicit high variant", variant: "high" },
    { label: "explicit max variant", variant: "max" },
  ])("#when Sisyphus has an $label #then it is preserved", async ({ variant }) => {
    // given
    const { host, cleanup } = await setup()
    try {
      // when
      const resolved = await host.resolve(ref("gpt-5.5", variant))

      // then
      expect(resolved).toEqual(ref("gpt-5.5", variant))
    } finally {
      await cleanup?.()
    }
  })

  test("requires an enabled catalog model that advertises the native variant", async () => {
    // given
    const { host, cleanup } = await setup()
    try {
      host.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-5.5", "default") })

      // when
      host.setCatalog([catalogModel("gpt-5.5", { variants: ["low"] })])
      const unsupported = await host.resolve(ref("gpt-5.5", "default"))
      host.setCatalog([catalogModel("gpt-5.5", { enabled: false, variants: ["medium"] })])
      const disabled = await host.resolve(ref("gpt-5.5", "default"))
      host.setCatalog([defaultCatalog[1]])
      const missing = await host.resolve(ref("gpt-5.5", "default"))
      host.setListError(new Error("fixture catalog failure"))
      const failed = await host.resolve(ref("gpt-5.5", "default"))
      host.setListError(undefined)
      host.setCatalog(defaultCatalog)
      const supported = await host.resolve(ref("gpt-5.5", "default"))

      // then
      expect(unsupported).toEqual(ref("gpt-5.5", "default"))
      expect(disabled).toEqual(ref("gpt-5.5", "default"))
      expect(missing).toEqual(ref("gpt-5.5", "default"))
      expect(failed).toEqual(ref("gpt-5.5", "default"))
      expect(supported).toEqual(ref("gpt-5.5", "medium"))
    } finally {
      await cleanup?.()
    }
  })

  test("leaves non-Sisyphus agents and non-primary requests without a native variant", async () => {
    // given
    const { host, cleanup } = await setup()
    try {
      // when
      const hephaestus = await host.resolve(ref("gpt-5.5", "default"), { agent: "hephaestus" })
      const title = await host.resolve(ref("gpt-5.5", "default"), { kind: "title" })

      // then
      expect(hephaestus).toEqual(ref("gpt-5.5", "default"))
      expect(title).toEqual(ref("gpt-5.5", "default"))
    } finally {
      await cleanup?.()
    }
  })

  test("switches a Sisyphus non-native GPT session to Hephaestus from the prompt hook for the current turn", async () => {
    // given
    const { host, cleanup } = await setup()
    host.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-4o") })
    try {
      // when
      await host.admitted()
      const resolved = await host.resolve(ref("gpt-4o"), { agent: "hephaestus" })

      // then
      expect(host.switched).toEqual([{ sessionID: sessionA, agent: "hephaestus" }])
      expect(host.sessionState.get(sessionA)?.agent).toBe("hephaestus")
      expect(resolved).toEqual(ref("gpt-4o"))
    } finally {
      await cleanup?.()
    }
  })

  test("resolves the prompt-time model from session, agent, last assistant, then default", async () => {
    // given
    const { host, cleanup } = await setup()
    try {
      host.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-4o") })
      host.setSession(sessionB, { agent: "sisyphus" })
      host.setAgentModel("sisyphus", ref("gpt-5.5"))
      const sessionC = "ses_fixture_c" as SessionPrompt["sessionID"]
      host.setHistory(sessionC, [{ type: "assistant", agent: "sisyphus", model: ref("gpt-4o") }])

      // when
      await host.admitted({ sessionID: sessionA })
      await host.admitted({ sessionID: sessionB })
      host.setAgentModel("sisyphus", undefined)
      host.setSession(sessionC, { agent: "sisyphus" })
      await host.admitted({ sessionID: sessionC })
      const sessionD = "ses_fixture_d" as SessionPrompt["sessionID"]
      host.setSession(sessionD, { agent: "sisyphus" })
      host.setCatalog([catalogModel("gpt-4o", { variants: ["low"] }), ...defaultCatalog])
      await host.admitted({ sessionID: sessionD })

      // then
      expect(host.switched).toEqual([
        { sessionID: sessionA, agent: "hephaestus" },
        { sessionID: sessionC, agent: "hephaestus" },
        { sessionID: sessionD, agent: "hephaestus" },
      ])
      expect(host.recordedSwitch(sessionB, "hephaestus")).toBe(false)
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    { label: "native GPT-5.5", model: "gpt-5.5" },
    { label: "native GPT-6", model: "gpt-6-sol" },
    { label: "native GPT-5.4", model: "gpt-5.4" },
    { label: "non-GPT Claude", model: "claude-opus-4-7" },
  ])("#when Sisyphus uses $label #then the prompt hook keeps Sisyphus", async ({ model }) => {
    // given
    const { host, cleanup } = await setup()
    host.setSession(sessionA, { agent: "sisyphus", model: ref(model) })
    try {
      // when
      await host.admitted()

      // then
      expect(host.switched).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("prefers an explicit session or agent model over lower-priority selections", async () => {
    // given
    const { host, cleanup } = await setup()
    host.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-5.5") })
    host.setAgentModel("sisyphus", ref("gpt-4o"))
    host.setSession(sessionB, { agent: "sisyphus" })
    host.setAgentModel("sisyphus", ref("gpt-5.5"))
    host.setHistory(sessionB, [{ type: "assistant", agent: "sisyphus", model: ref("gpt-4o") }])
    try {
      // when
      await host.admitted({ sessionID: sessionA })
      await host.admitted({ sessionID: sessionB })

      // then
      expect(host.switched).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("keeps Sisyphus when Hephaestus is unavailable or the session is not Sisyphus", async () => {
    // given
    const { host, cleanup } = await setup()
    host.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-4o") })
    host.setSession(sessionB, { agent: "build", model: ref("gpt-4o") })
    host.setAgentAvailable("hephaestus", false)
    try {
      // when
      await host.admitted({ sessionID: sessionA })
      await host.admitted({ sessionID: sessionB })

      // then
      expect(host.switched).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("fails closed without rejecting prompt admission when switching or reads fail", async () => {
    // given
    const { host, cleanup } = await setup()
    host.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-4o") })
    host.setSession(sessionB, { agent: "sisyphus", model: ref("gpt-4o") })
    host.setSwitchError(new Error("switch fixture failure"))
    try {
      // when
      await host.admitted({ sessionID: sessionA })
      host.setSwitchError(undefined)
      host.setSessionGetError(new Error("session read fixture failure"))
      await host.admitted({ sessionID: sessionB })
      host.setSessionGetError(undefined)
      await host.admitted({ sessionID: "ses_missing" as SessionPrompt["sessionID"] })

      // then
      expect(host.switched).toEqual([])
      expect(host.sessionState.get(sessionA)?.agent).toBe("sisyphus")
    } finally {
      await cleanup?.()
    }
  })

  test("stops applying both guards when the live config disables them", async () => {
    // given
    const { directory, host, cleanup } = await setup()
    host.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-4o") })
    try {
      // when
      writeFileSync(
        join(directory, ".omo", "omo.json"),
        JSON.stringify({ "[opencode]": { disabled_hooks: ["no-sisyphus-gpt"] } }),
      )
      await host.admitted()
      const variant = await host.resolve(ref("gpt-5.5", "default"))
      const hephaestus = host.resolve(ref("claude-opus-4-7"), { agent: "hephaestus" })

      // then
      expect(host.switched).toEqual([])
      expect(variant).toEqual(ref("gpt-5.5", "default"))
      await expect(hephaestus).rejects.toMatchObject({ name: "HephaestusRequiresGptError" })
    } finally {
      await cleanup?.()
    }
  })

  test("disposes both hooks on cleanup and rolls back a partial setup", async () => {
    // given
    const { host, cleanup } = await setup()
    host.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-4o") })
    await host.admitted()
    const variant = await host.resolve(ref("gpt-5.5", "default"))
    const refusal = host.resolve(ref("claude-opus-4-7"), { agent: "hephaestus" })
    expect(host.recordedSwitch(sessionA, "hephaestus")).toBe(true)
    expect(variant).toEqual(ref("gpt-5.5", "medium"))
    await expect(refusal).rejects.toMatchObject({ name: "HephaestusRequiresGptError" })

    // when
    await cleanup?.()
    host.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-4o") })
    host.switched.length = 0
    await host.admitted()
    const afterCleanupVariant = await host.resolve(ref("gpt-5.5", "default"))
    const afterCleanupRefusal = await host.resolve(ref("claude-opus-4-7"), { agent: "hephaestus" })

    // then
    expect(host.switched).toEqual([])
    expect(afterCleanupVariant).toEqual(ref("gpt-5.5", "default"))
    expect(afterCleanupRefusal).toEqual(ref("claude-opus-4-7"))

    const failingDirectory = project()
    const failingHost = createHost(failingDirectory)
    failingHost.setSession(sessionA, { agent: "sisyphus", model: ref("gpt-4o") })
    const register = failingHost.ctx.session.hook
    const failure = new Error("Resolve registration failed")
    const hook: Plugin.Context["session"]["hook"] = async (name, handler) => {
      if (name === "experimental.model.resolve") throw failure
      return register(name, handler)
    }
    const setupFailed = Promise.resolve(
      opencodeV2Server.setup({
        ...failingHost.ctx,
        session: { ...failingHost.ctx.session, hook },
      }),
    ).then(async (result) => {
      await result?.()
    })
    await expect(setupFailed).rejects.toBe(failure)
    await failingHost.admitted()
    expect(failingHost.switched).toEqual([])
  })
})
