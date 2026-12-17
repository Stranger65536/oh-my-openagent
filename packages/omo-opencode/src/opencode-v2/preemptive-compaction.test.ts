import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { SessionModelRequest } from "@opencode/plugin/promise/session"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type BusEvent = {
  readonly type: string
  readonly data: Record<string, unknown>
  readonly location?: { directory: string; workspaceID?: string }
}
type LocationFixture = { directory: string; workspaceID?: string }
type TokenFixture = {
  readonly input?: number
  readonly output?: number
  readonly reasoning?: number
  readonly cache?: { readonly read?: number; readonly write?: number }
}
type CompactInput = Parameters<Plugin.Context["session"]["compact"]>[0]
type CompactResult = Awaited<ReturnType<Plugin.Context["session"]["compact"]>>

const sessionA = "ses_a" as SessionModelRequest["sessionID"]
const sessionB = "ses_b" as SessionModelRequest["sessionID"]
const agentID = Agent.ID.make("build")
const modelRef = Model.Ref.parse("fixture/gpt-4-fake")

function catalogModel(id: string, contextLimit: number, providerID = "fixture") {
  const base = Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id))
  return {
    ...base,
    enabled: true,
    limit: { ...base.limit, context: contextLimit, output: 8192 },
  }
}

function tokens(input: number, read = 0, write = 0): TokenFixture {
  return { input, output: 5, reasoning: 0, cache: { read, write } }
}

function requestEvent(
  overrides: Partial<Pick<SessionModelRequest, "sessionID" | "agent" | "kind" | "model">> = {},
): SessionModelRequest {
  return {
    sessionID: overrides.sessionID ?? sessionA,
    agent: overrides.agent ?? agentID,
    kind: overrides.kind ?? "primary",
    model: overrides.model ?? modelRef,
    headers: {},
  }
}

function createEventBus(directory: string) {
  const listeners = new Set<{
    types: readonly string[] | undefined
    push: (event: BusEvent) => Promise<void>
  }>()
  let sequence = 0
  const createEntry = (event: Omit<BusEvent, "id">) => ({
    ...event,
    id: `evt_${++sequence}`,
    location: event.location ?? { directory },
  })
  return {
    subscribe(options: { types?: readonly string[]; signal?: AbortSignal }) {
      const queue: Array<{ event: BusEvent; delivered: PromiseWithResolvers<void> }> = []
      let wake: (() => void) | undefined
      let closed = false
      const finish = () => {
        closed = true
        listeners.delete(entry)
        wake?.()
        wake = undefined
      }
      const entry = {
        types: options.types,
        push(event: BusEvent) {
          if (closed) return Promise.resolve()
          const delivered = Promise.withResolvers<void>()
          queue.push({ event, delivered })
          wake?.()
          wake = undefined
          return delivered.promise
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
              if (!item) continue
              yield item.event
              item.delivered.resolve()
            }
          }
        } finally {
          finish()
        }
      })()
    },
    async emitAndWait(event: { type: string; data: Record<string, unknown> }, location?: LocationFixture) {
      const emitted = createEntry({ ...event, ...(location ? { location } : {}) })
      const deliveries = [...listeners].flatMap((listener) =>
        !listener.types || listener.types.includes(event.type) ? [listener.push(emitted)] : [],
      )
      if (deliveries.length === 0) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all(deliveries),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`event ${event.type} was not processed`)), 2_000)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    },
    listenerCount() {
      return listeners.size
    },
  }
}

function project(config: unknown) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-preemptive-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }))
  return directory
}

function createHost(
  directory: string,
  options: {
    preview?: boolean
    catalog?: ReturnType<typeof catalogModel>[]
    compact?: (input: CompactInput) => Promise<CompactResult>
    workspaceID?: string
  } = {},
) {
  let catalog = options.catalog ?? [catalogModel("gpt-4-fake", 100_000)]
  let listError: (() => unknown) | undefined
  let listHook: (() => Promise<void> | void) | undefined
  let compactImpl = options.compact
  const bus = createEventBus(directory)
  const hooks = createSessionHookTestHost()
  const compactCalls: string[] = []
  const listCalls: unknown[] = []
  let stepSequence = 0
  const session = {
    ...hooks.session,
    async compact(input: CompactInput) {
      compactCalls.push(input.sessionID)
      if (compactImpl) return compactImpl(input)
      return {
        id: `msg_compaction_${compactCalls.length}`,
        sessionID: input.sessionID,
        type: "compaction",
        payload: {},
        delivery: "steer",
        time: { created: 1 },
      } as CompactResult
    },
  }
  const ctx = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.preview ?? true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    agent: {
      async get() {
        return { data: undefined }
      },
      async transform() {
        return { async dispose() {} }
      },
      async reload() {},
    },
    model: {
      async list(input?: unknown) {
        listCalls.push(input)
        const error = listError?.()
        if (error) throw error
        await listHook?.()
        return { location: { directory }, data: catalog }
      },
      async default() {
        return { location: { directory }, data: catalog[0] }
      },
    },
    session,
    tool: createToolHookTestHost().tool,
    mcp: createMcpTestHost().mcp,
    event: {
      subscribe: (request: { types?: readonly string[]; signal?: AbortSignal }) => bus.subscribe(request),
    },
  } as Plugin.Context
  return {
    ctx,
    bus,
    hooks,
    compactCalls,
    listCalls,
    setCatalog(next: ReturnType<typeof catalogModel>[]) {
      catalog = next
    },
    setListError(next: (() => unknown) | undefined) {
      listError = next
    },
    setListHook(next: (() => Promise<void> | void) | undefined) {
      listHook = next
    },
    setCompact(next: ((input: CompactInput) => Promise<CompactResult>) | undefined) {
      compactImpl = next
    },
    async request(event: SessionModelRequest) {
      await hooks.dispatch("model.request", event)
    },
    async step(
      sessionID: string,
      stepTokens: TokenFixture,
      overrides: { finish?: string; location?: LocationFixture; assistantMessageID?: string } = {},
    ) {
      await bus.emitAndWait(
        {
          type: "session.step.ended",
          data: {
            sessionID,
            assistantMessageID: overrides.assistantMessageID ?? `msg_step_${++stepSequence}`,
            finish: overrides.finish ?? "stop",
            cost: 0,
            tokens: stepTokens,
          },
        },
        overrides.location,
      )
    },
  }
}

function useFakeClock(start = 1_700_000_000_000) {
  const original = Date.now
  let current = start
  Date.now = () => current
  onTestFinished(() => {
    Date.now = original
  })
  return {
    advance(ms: number) {
      current += ms
    },
  }
}

describe("OpenCode 2 preview preemptive compaction", () => {
  test.each([
    ["preview off", { experimental: { preemptive_compaction: true } }, false],
    ["config absent", {}, true],
    ["preemptive compaction false", { experimental: { preemptive_compaction: false } }, true],
    [
      "hook disabled",
      { experimental: { preemptive_compaction: true }, disabled_hooks: ["preemptive-compaction"] },
      true,
    ],
    ["invalid experimental value", { experimental: { preemptive_compaction: "yes" } }, true],
  ] as const)("stays off without an opt-in: %s", async (_label, config, preview) => {
    // given
    const directory = project(config)
    const host = createHost(directory, { preview })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // when
      await host.request(requestEvent())
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("stays off in a non-local workspace even when enabled", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory, { workspaceID: "wrk_fixture" })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // when
      await host.request(requestEvent())
      await host.step(sessionA, tokens(90_000))
      await host.step(sessionA, tokens(90_000), { location: { directory, workspaceID: "wrk_fixture" } })

      // then
      expect(host.compactCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("triggers public session.compact at the 78% threshold using the matching model catalog limit", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory, {
      catalog: [catalogModel("other", 200_000), catalogModel("gpt-4-fake", 100_000)],
    })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // when
      await host.request(requestEvent())
      await host.step(sessionA, tokens(70_000, 8_000))

      // then
      expect(host.compactCalls).toEqual([sessionA])
      expect(host.listCalls).toContainEqual({ location: { directory }, types: ["chat"] })
    } finally {
      await cleanup?.()
    }
  })

  test("skips usage below threshold and counts cache read and write tokens toward the window", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // when
      await host.request(requestEvent())
      await host.step(sessionA, tokens(69_000, 5_000, 3_000))

      // then
      expect(host.compactCalls).toEqual([])

      // when
      await host.step(sessionA, tokens(70_000, 3_000, 5_000))

      // then
      expect(host.compactCalls).toEqual([sessionA])
    } finally {
      await cleanup?.()
    }
  })

  test("does not treat cumulative session.usage.updated totals as window usage", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())

      // when
      await host.bus.emitAndWait({
        type: "session.usage.updated",
        data: { sessionID: sessionA, cost: 0, tokens: tokens(900_000, 50_000) },
      })
      await host.step(sessionA, tokens(1_000))

      // then
      expect(host.compactCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("fails closed on catalog errors and invalid limits, then recovers on a valid catalog", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      host.setListError(() => new Error("fixture catalog offline"))

      // when
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([])

      // when
      host.setListError(undefined)
      host.setCatalog([catalogModel("gpt-4-fake", 0)])
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([])

      // when
      host.setCatalog([catalogModel("other", 200_000)])
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([])

      // when
      host.setCatalog([catalogModel("gpt-4-fake", 100_000)])
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([sessionA])
    } finally {
      await cleanup?.()
    }
  })

  test("enforces the 60s cooldown across new step boundaries and allows re-compaction after it", async () => {
    // given
    const clock = useFakeClock()
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.step(sessionA, tokens(80_000, 10_000))
      expect(host.compactCalls).toEqual([sessionA])
      await host.bus.emitAndWait({
        type: "session.compaction.started",
        data: { sessionID: sessionA, reason: "manual" },
      })
      await host.bus.emitAndWait({
        type: "session.compaction.ended",
        data: { sessionID: sessionA, reason: "manual", text: "" },
      })

      // when
      clock.advance(30_000)
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([sessionA])

      // when
      clock.advance(30_000)
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([sessionA, sessionA])
    } finally {
      await cleanup?.()
    }
  })

  test("triggers at most once per assistant step boundary even after the cooldown", async () => {
    // given
    const clock = useFakeClock()
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.step(sessionA, tokens(80_000, 10_000), { assistantMessageID: "msg_boundary_1" })
      expect(host.compactCalls).toHaveLength(1)
      await host.bus.emitAndWait({
        type: "session.compaction.started",
        data: { sessionID: sessionA, reason: "manual" },
      })
      await host.bus.emitAndWait({
        type: "session.compaction.ended",
        data: { sessionID: sessionA, reason: "manual", text: "" },
      })

      // when
      clock.advance(61_000)
      await host.step(sessionA, tokens(80_000, 10_000), { assistantMessageID: "msg_boundary_1" })

      // then
      expect(host.compactCalls).toHaveLength(1)

      // when
      await host.step(sessionA, tokens(80_000, 10_000), { assistantMessageID: "msg_boundary_2" })

      // then
      expect(host.compactCalls).toHaveLength(2)
    } finally {
      await cleanup?.()
    }
  })

  test("blocks re-entry while compaction is in flight until it fails", async () => {
    // given
    const clock = useFakeClock()
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.step(sessionA, tokens(80_000, 10_000))
      expect(host.compactCalls).toEqual([sessionA])

      // when
      clock.advance(61_000)
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toHaveLength(1)

      // when
      await host.bus.emitAndWait({
        type: "session.compaction.failed",
        data: {
          sessionID: sessionA,
          reason: "manual",
          error: { type: "compaction.failed", message: "fixture failure" },
        },
      })
      clock.advance(61_000)
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toHaveLength(2)
    } finally {
      await cleanup?.()
    }
  })

  test("respects a host manual compaction already in flight", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.bus.emitAndWait({
        type: "session.compaction.started",
        data: { sessionID: sessionA, reason: "manual" },
      })
      await host.request(requestEvent())

      // when
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([])

      // when
      await host.bus.emitAndWait({
        type: "session.compaction.ended",
        data: { sessionID: sessionA, reason: "manual", text: "" },
      })
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([sessionA])
    } finally {
      await cleanup?.()
    }
  })

  test("clears an in-flight trigger when its compaction inbox item is cancelled", async () => {
    // given
    const clock = useFakeClock()
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.step(sessionA, tokens(80_000, 10_000))
      expect(host.compactCalls).toHaveLength(1)

      // when
      clock.advance(61_000)
      await host.bus.emitAndWait({
        type: "session.inbox.cancelled",
        data: { sessionID: sessionA, inboxID: "msg_other" },
      })
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toHaveLength(1)

      // when
      clock.advance(61_000)
      await host.bus.emitAndWait({
        type: "session.inbox.cancelled",
        data: { sessionID: sessionA, inboxID: "msg_compaction_1" },
      })
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toHaveLength(2)
    } finally {
      await cleanup?.()
    }
  })

  test("clears tracked session state on session deletion", async () => {
    // given
    useFakeClock()
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.step(sessionA, tokens(80_000, 10_000))
      expect(host.compactCalls).toHaveLength(1)
      await host.bus.emitAndWait({
        type: "session.compaction.started",
        data: { sessionID: sessionA, reason: "manual" },
      })
      await host.bus.emitAndWait({
        type: "session.compaction.ended",
        data: { sessionID: sessionA, reason: "manual", text: "" },
      })

      // when
      await host.bus.emitAndWait({ type: "session.deleted", data: { sessionID: sessionA } })
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toHaveLength(1)

      // when
      await host.request(requestEvent())
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toHaveLength(2)
    } finally {
      await cleanup?.()
    }
  })

  test("ignores non-primary and compaction-agent requests and events from other locations", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // when
      await host.request(requestEvent({ kind: "compaction" }))
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([])

      // when
      await host.request(requestEvent({ agent: Agent.ID.make("compaction") }))
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([])

      // when
      await host.request(requestEvent())
      await host.step(sessionA, tokens(80_000, 10_000), {
        location: { directory: join(directory, "other") },
      })

      // then
      expect(host.compactCalls).toEqual([])

      // when
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([sessionA])
    } finally {
      await cleanup?.()
    }
  })

  test("contains compaction admission failures and enforces cooldown before retrying", async () => {
    // given
    const clock = useFakeClock()
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      host.setCompact(async () => {
        throw new Error("fixture compact rejected")
      })
      await host.request(requestEvent())

      // when
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toHaveLength(1)
      await host.step(sessionA, tokens(80_000, 10_000))
      expect(host.compactCalls).toHaveLength(1)

      // when
      host.setCompact(undefined)
      clock.advance(60_000)
      await host.step(sessionA, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toHaveLength(2)
    } finally {
      await cleanup?.()
    }
  })

  test("keeps sessions isolated from each other's guards", async () => {
    // given
    useFakeClock()
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent({ sessionID: sessionA }))
      await host.step(sessionA, tokens(80_000, 10_000))
      expect(host.compactCalls).toEqual([sessionA])

      // when
      await host.request(requestEvent({ sessionID: sessionB }))
      await host.step(sessionB, tokens(80_000, 10_000))

      // then
      expect(host.compactCalls).toEqual([sessionA, sessionB])
    } finally {
      await cleanup?.()
    }
  })

  test("does not trigger compact when cleanup happens during a pending catalog read", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    host.setListHook(async () => {
      entered.resolve()
      await release.promise
    })
    await host.request(requestEvent())

    // when
    const stepDone = host.step(sessionA, tokens(80_000, 10_000))
    await entered.promise
    const disposing = cleanup?.()
    release.resolve()
    await stepDone
    await disposing

    // then
    expect(host.compactCalls).toEqual([])
    expect(host.bus.listenerCount()).toBe(0)
  })

  test("disposes the observer and model request hook on cleanup", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    await host.request(requestEvent())
    await host.step(sessionA, tokens(80_000, 10_000))
    expect(host.compactCalls).toHaveLength(1)

    // when
    await cleanup?.()

    // then
    expect(host.bus.listenerCount()).toBe(0)
    await host.request(requestEvent({ sessionID: sessionB }))
    await host.step(sessionB, tokens(80_000, 10_000))
    expect(host.compactCalls).toHaveLength(1)
  })
})
