import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { SessionModelResolve, SessionPrompt } from "@opencode/plugin/promise/session"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type ResolveEvent = SessionModelResolve
type BusEvent = {
  readonly type: string
  readonly data: Record<string, unknown>
  readonly location?: { directory: string; workspaceID?: string }
}
type StoredMessage =
  | { readonly type: "user"; readonly id: string; readonly text: string; readonly metadata?: Record<string, unknown> }
  | {
      readonly type: "synthetic"
      readonly id: string
      readonly text: string
      readonly metadata?: Record<string, unknown>
    }

const sessionA = "ses_fixture_a" as SessionPrompt["sessionID"]
const sessionB = "ses_fixture_b" as SessionPrompt["sessionID"]
const agentID = Agent.ID.make("build")

function catalogModel(id: string, options: { provider?: string; enabled?: boolean; variants?: string[] } = {}) {
  const base = Model.Info.default(Provider.ID.make(options.provider ?? "fixture"), Model.ID.make(id))
  return {
    ...base,
    enabled: options.enabled ?? true,
    variants: (options.variants ?? []).map((variant) => ({ id: Model.VariantID.make(variant) })),
  }
}

const thinkingModel = catalogModel("base", { variants: ["low", "medium", "high"] })

function ref(id = "base", variant?: string): ResolveEvent["model"] {
  const parsed = Model.Ref.parse(`fixture/${id}`)
  return variant === undefined ? parsed : { ...parsed, variant: Model.VariantID.make(variant) }
}

function createEventBus(directory: string) {
  const listeners = new Set<{
    types: readonly string[] | undefined
    push: (event: BusEvent) => void
  }>()
  let sequence = 0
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
    emit(event: { type: string; data: Record<string, unknown> }) {
      const emitted = { ...event, id: `evt_${++sequence}`, location: { directory } }
      for (const listener of [...listeners]) {
        if (!listener.types || listener.types.includes(event.type)) listener.push(emitted)
      }
    },
    listenerCount() {
      return listeners.size
    },
  }
}

function project(config: unknown = {}) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-think-mode-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function createHost(
  directory: string,
  options: {
    catalog?: ReturnType<typeof catalogModel>[]
    preview?: boolean
    listError?: Error
  } = {},
) {
  let catalog = options.catalog ?? [thinkingModel]
  let listError = options.listError
  const history = new Map<string, StoredMessage[]>()
  const sessions = createSessionHookTestHost(async ({ sessionID }) => [...(history.get(sessionID) ?? [])])
  const bus = createEventBus(directory)
  const sessionModels = new Map<string, ResolveEvent["model"] | undefined>()
  const agentModels = new Map<string, ResolveEvent["model"] | undefined>()
  const tools = createToolHookTestHost()
  const mcp = createMcpTestHost()
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.preview ?? true },
    location: { directory, workspaceID: undefined },
    agent: {
      async get({ agentID: requested }: { agentID: string }) {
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
        return { model: sessionModels.get(sessionID) }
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
  function preparePrompt(
    text: string,
    options: {
      sessionID?: SessionPrompt["sessionID"]
      messageID?: SessionPrompt["messageID"]
      metadata?: Record<string, unknown>
    } = {},
  ) {
    const sessionID = options.sessionID ?? sessionA
    const messageID = options.messageID ?? (`msg_${++counter}` as SessionPrompt["messageID"])
    const event: SessionPrompt = {
      sessionID,
      messageID,
      prompt: { text },
      delivery: "steer",
      metadata: options.metadata,
    }
    return {
      sessionID,
      messageID,
      async dispatch() {
        await sessions.dispatch("prompt", event)
        return event
      },
    }
  }

  async function admit(
    text: string,
    options: {
      sessionID?: SessionPrompt["sessionID"]
      messageID?: SessionPrompt["messageID"]
      metadata?: Record<string, unknown>
      store?: boolean
      synthetic?: boolean
    } = {},
  ) {
    const prepared = preparePrompt(text, options)
    let event: SessionPrompt | undefined
    if (!options.synthetic) {
      event = await prepared.dispatch()
    } else {
      event = {
        sessionID: prepared.sessionID,
        messageID: prepared.messageID,
        prompt: { text },
        delivery: "steer",
        metadata: options.metadata,
      }
    }
    const message: StoredMessage = {
      type: options.synthetic ? "synthetic" : "user",
      id: prepared.messageID,
      text,
      metadata: event.metadata,
    }
    if (options.store ?? true) {
      const stored = history.get(prepared.sessionID) ?? []
      stored.push(message)
      history.set(prepared.sessionID, stored)
    }
    return { event, message, sessionID: prepared.sessionID, messageID: prepared.messageID }
  }

  async function resolve(
    model: ResolveEvent["model"] = ref(),
    options: { sessionID?: SessionPrompt["sessionID"]; kind?: ResolveEvent["kind"]; agent?: string } = {},
  ) {
    const event: ResolveEvent = {
      sessionID: options.sessionID ?? sessionA,
      agent: Agent.ID.make(options.agent ?? agentID),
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
    admit,
    preparePrompt,
    resolve,
    history,
    setCatalog(next: typeof catalog) {
      catalog = next
    },
    setListError(next: Error | undefined) {
      listError = next
    },
    setSessionModel(sessionID: string, model: ResolveEvent["model"] | undefined) {
      sessionModels.set(sessionID, model)
    },
    setAgentModel(agent: string, model: ResolveEvent["model"] | undefined) {
      agentModels.set(agent, model)
    },
  }
}

async function setup(
  config: unknown = {},
  options: {
    catalog?: ReturnType<typeof catalogModel>[]
    preview?: boolean
    listError?: Error
  } = {},
) {
  const directory = project(config)
  const host = createHost(directory, options)
  const cleanup = await opencodeV2Server.setup(host.ctx)
  return { directory, host, cleanup }
}

describe("OpenCode 2 preview think mode", () => {
  test.each([
    { label: "disabled hook", config: { disabled_hooks: ["think-mode"] } },
    { label: "invalid config", config: { disabled_hooks: "think-mode" } },
    { label: "preview off", config: {}, preview: false },
  ])("stays inactive when gated: $label", async ({ config, preview }) => {
    const { host, cleanup } = await setup(config, { preview })
    try {
      const metadata = { fixture: "preserved" }
      const admitted = await host.admit("think about this", { metadata })
      expect(admitted.message.metadata).toEqual(metadata)
      expect(await host.resolve(ref())).toEqual(ref())
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    "Please think about this",
    "ultrathink about this",
    "이 문제를 생각해줘",
    "réfléchis à ce point",
    "denk darüber nach",
  ])("requests the high variant for think keyword: %s", async (text) => {
    const { host, cleanup } = await setup()
    try {
      const metadata = { fixture: "preserved" }
      const admitted = await host.admit(text, { metadata })
      expect(admitted.message.metadata).toMatchObject(metadata)
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    { label: "fenced code", text: "Explain this:\n```ts\n// think deeply\n```" },
    { label: "inline code", text: "Use `think` in the example" },
    { label: "system reminder", text: "<system-reminder>think about this</system-reminder>\nSolve directly" },
    { label: "internal marker", text: "<!-- OMO_INTERNAL_INITIATOR --> think about this" },
    { label: "system directive", text: "[SYSTEM DIRECTIVE: OH-MY-OPENCODE - TODO CONTINUATION] think" },
    { label: "slash command", text: "/command think about this" },
  ])("ignores non-user keyword text: $label", async ({ text }) => {
    const { host, cleanup } = await setup()
    try {
      const metadata = { fixture: "preserved" }
      const admitted = await host.admit(text, { metadata })
      expect(admitted.message.metadata).toEqual(metadata)
      expect(await host.resolve(ref())).toEqual(ref())
    } finally {
      await cleanup?.()
    }
  })

  test("keeps high through the same turn and restores the default on a later plain turn", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))
      expect(await host.resolve(ref("base", "high"))).toEqual(ref("base", "high"))

      await host.admit("plain follow-up")
      expect(await host.resolve(ref("base", "high"))).toEqual(ref())
      expect(await host.resolve(ref())).toEqual(ref())

      await host.admit("ultrathink again")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))
    } finally {
      await cleanup?.()
    }
  })

  test("restores the host default variant sentinel after a think turn", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(ref("base", "default"))).toEqual(ref("base", "high"))

      await host.admit("plain follow-up")
      expect(await host.resolve(ref("base", "default"))).toEqual(ref("base", "default"))
    } finally {
      await cleanup?.()
    }
  })

  test("does not carry think mode into a synthetic continuation turn", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))

      await host.admit("Continue the goal", { synthetic: true })
      expect(await host.resolve(ref("base", "high"))).toEqual(ref())
    } finally {
      await cleanup?.()
    }
  })

  test("changes only primary requests and leaves auxiliary requests untouched", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      for (const kind of ["title", "compaction", "generate"] as const) {
        expect(await host.resolve(ref(), { kind })).toEqual(ref())
      }
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))
      expect(await host.resolve(ref("base", "high"), { kind: "title" })).toEqual(ref("base", "high"))
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    { label: "explicit low variant", model: ref("base", "low"), expected: ref("base", "low") },
    { label: "explicit max variant", model: ref("base", "max"), expected: ref("base", "max") },
    { label: "explicit high variant", model: ref("base", "high"), expected: ref("base", "high") },
    { label: "default variant sentinel", model: ref("base", "default"), expected: ref("base", "high") },
    { label: "high model id", model: ref("gpt-5-high"), expected: ref("gpt-5-high") },
    { label: "dotted high model id", model: ref("gpt-5.4-high"), expected: ref("gpt-5.4-high") },
  ])("preserves explicit variant and high model guard: $label", async ({ model, expected }) => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(model)).toEqual(expected)
    } finally {
      await cleanup?.()
    }
  })

  test("requires an enabled catalog model that advertises the high variant", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")

      host.setCatalog([catalogModel("base", { variants: ["low", "medium"] })])
      expect(await host.resolve(ref())).toEqual(ref())

      host.setCatalog([catalogModel("base", { enabled: false, variants: ["high"] })])
      expect(await host.resolve(ref())).toEqual(ref())

      host.setCatalog([catalogModel("other", { variants: ["high"] })])
      expect(await host.resolve(ref())).toEqual(ref())

      host.setListError(new Error("fixture catalog failure"))
      expect(await host.resolve(ref())).toEqual(ref())

      host.setListError(undefined)
      host.setCatalog([thinkingModel])
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))
    } finally {
      await cleanup?.()
    }
  })

  test("requires the matching provider in the model catalog", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      host.setCatalog([catalogModel("base", { provider: "other", variants: ["high"] })])
      expect(await host.resolve(ref())).toEqual(ref())

      host.setCatalog([catalogModel("base", { provider: "fixture", variants: ["high"] })])
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))
    } finally {
      await cleanup?.()
    }
  })

  test("preserves runtime max through think and plain turns", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think with runtime max")
      expect(await host.resolve(ref("base", "max"))).toEqual(ref("base", "max"))

      await host.admit("plain with runtime max")
      expect(await host.resolve(ref("base", "max"))).toEqual(ref("base", "max"))
    } finally {
      await cleanup?.()
    }
  })

  test("does not clear an explicit session or agent max variant selected after think mode", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))

      host.setSessionModel(sessionA, ref("base", "max"))
      await host.admit("plain follow-up")
      expect(await host.resolve(ref("base", "max"))).toEqual(ref("base", "max"))

      host.setSessionModel(sessionA, undefined)
      await host.admit("think again")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))
      host.setAgentModel(agentID, ref("base", "max"))
      await host.admit("plain follow-up")
      expect(await host.resolve(ref("base", "max"))).toEqual(ref("base", "max"))
    } finally {
      await cleanup?.()
    }
  })

  test("does not clear an explicit variant selected after think mode", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))

      host.setSessionModel(sessionA, ref("base", "high"))
      await host.admit("plain follow-up")
      expect(await host.resolve(ref("base", "high"))).toEqual(ref("base", "high"))
    } finally {
      await cleanup?.()
    }
  })

  test("does not clear an explicit agent variant selected after think mode", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))

      host.setAgentModel(agentID, ref("base", "high"))
      await host.admit("plain follow-up")
      expect(await host.resolve(ref("base", "high"))).toEqual(ref("base", "high"))
    } finally {
      await cleanup?.()
    }
  })

  test("preserves a different explicit variant on a plain follow-up", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))

      await host.admit("plain follow-up")
      expect(await host.resolve(ref("base", "low"))).toEqual(ref("base", "low"))
    } finally {
      await cleanup?.()
    }
  })

  test("stops applying and restores the variant when think-mode is disabled after setup", async () => {
    const { directory, host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))

      writeFileSync(
        join(directory, ".omo", "omo.json"),
        JSON.stringify({ "[opencode]": { disabled_hooks: ["think-mode"] } }),
      )
      const metadata = { fixture: "preserved" }
      const admitted = await host.admit("think again after disable", { metadata })
      expect(admitted.message.metadata).toEqual(metadata)
      expect(await host.resolve(ref("base", "high"))).toEqual(ref())
    } finally {
      await cleanup?.()
    }
  })

  test("does not clear a configured variant selected after think mode", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))

      writeFileSync(
        join(host.ctx.location.directory, ".omo", "omo.json"),
        JSON.stringify({ "[opencode]": { agents: { build: { model: "fixture/base", reasoning: "high" } } } }),
      )
      await host.admit("plain follow-up")
      expect(await host.resolve(ref("base", "high"))).toEqual(ref("base", "high"))
    } finally {
      await cleanup?.()
    }
  })

  test("restores when a configured high variant belongs to another model", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))

      writeFileSync(
        join(host.ctx.location.directory, ".omo", "omo.json"),
        JSON.stringify({ "[opencode]": { agents: { build: { model: "fixture/other", reasoning: "high" } } } }),
      )
      await host.admit("plain follow-up")
      expect(await host.resolve(ref("base", "high"))).toEqual(ref())
    } finally {
      await cleanup?.()
    }
  })

  test("restores when an explicit session or agent variant belongs to another model", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("think about this")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))
      host.setSessionModel(sessionA, ref("other", "high"))
      await host.admit("plain follow-up")
      expect(await host.resolve(ref("base", "high"))).toEqual(ref())

      await host.admit("think again")
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))
      host.setAgentModel(agentID, ref("other", "high"))
      await host.admit("plain follow-up")
      expect(await host.resolve(ref("base", "high"))).toEqual(ref())
    } finally {
      await cleanup?.()
    }
  })

  test("keeps sessions isolated and rejects copied metadata", async () => {
    const { host, cleanup } = await setup()
    try {
      const admittedA = await host.admit("think about session A", { sessionID: sessionA })
      const copied = { ...(admittedA.message.metadata ?? {}) }
      await host.admit("plain session B", { sessionID: sessionB, metadata: copied })

      expect(await host.resolve(ref(), { sessionID: sessionB })).toEqual(ref())
      expect(await host.resolve(ref(), { sessionID: sessionA })).toEqual(ref("base", "high"))
    } finally {
      await cleanup?.()
    }
  })

  test("waits for a queued admission to enter the session context", async () => {
    const { host, cleanup } = await setup()
    try {
      await host.admit("plain first turn")
      expect(await host.resolve(ref())).toEqual(ref())

      const queued = host.preparePrompt("think about the next turn")
      const queuedEvent = await queued.dispatch()
      expect(await host.resolve(ref())).toEqual(ref())

      host.history.get(sessionA)?.push({
        type: "user",
        id: queued.messageID,
        text: "think about the next turn",
        metadata: queuedEvent.metadata,
      })
      expect(await host.resolve(ref())).toEqual(ref("base", "high"))
    } finally {
      await cleanup?.()
    }
  })

  test("disposes hooks and the deletion watcher on cleanup, and rolls back a partial setup", async () => {
    const { host, cleanup } = await setup()
    await host.admit("think about this")
    expect(await host.resolve(ref())).toEqual(ref("base", "high"))
    expect(host.bus.listenerCount()).toBeGreaterThan(0)

    await cleanup?.()
    expect(host.bus.listenerCount()).toBe(0)
    expect(await host.resolve(ref("base", "high"))).toEqual(ref("base", "high"))
    const metadata = { fixture: "preserved" }
    const admitted = await host.admit("think after cleanup", { metadata })
    expect(admitted.message.metadata).toEqual(metadata)

    const failingDirectory = project()
    const failingHost = createHost(failingDirectory)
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
    const failedAdmit = await failingHost.admit("think after failed setup", { metadata })
    expect(failedAdmit.message.metadata).toEqual(metadata)
    expect(failingHost.bus.listenerCount()).toBe(0)
  })
})
