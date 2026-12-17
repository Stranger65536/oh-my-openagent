import { afterEach, describe, expect, onTestFinished, setSystemTime, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { createGoalController } from "../hooks/goal/controller"
import { diffGoalUsage, elapsedSecondsSinceGoal, parseSessionUsage } from "./goal-usage"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

const defaultConfig = { "[opencode]": { goal: { enabled: true } } }
const sessionA = "ses_usage_a"
const sessionB = "ses_usage_b"
const T0 = new Date("2026-12-17T00:00:00.000Z")

afterEach(() => {
  setSystemTime()
})

type EmittedEvent = {
  id?: string
  type: string
  location?: { directory: string; workspaceID?: string }
  data: unknown
}

function createEventHost(directory: string) {
  type Subscriber = {
    types: readonly string[]
    queue: Array<{ event: EmittedEvent; delivered: PromiseWithResolvers<void> }>
    wake?: () => void
    closed: boolean
  }
  const subscribers = new Set<Subscriber>()
  const wake = (subscriber: Subscriber) => {
    const resolve = subscriber.wake
    subscriber.wake = undefined
    resolve?.()
  }
  return {
    subscribe({ types, signal }: { types?: readonly string[]; signal?: AbortSignal }): AsyncIterable<unknown> {
      const subscriber: Subscriber = { types: types ?? [], queue: [], closed: false }
      subscribers.add(subscriber)
      const abort = () => {
        subscriber.closed = true
        wake(subscriber)
      }
      if (signal?.aborted) subscriber.closed = true
      else signal?.addEventListener("abort", abort, { once: true })
      return (async function* () {
        try {
          while (!subscriber.closed) {
            if (subscriber.queue.length === 0) {
              await new Promise<void>((resolve) => {
                subscriber.wake = resolve
                if (subscriber.closed) resolve()
              })
            }
            while (subscriber.queue.length > 0 && !subscriber.closed) {
              const item = subscriber.queue.shift()
              if (!item) break
              yield item.event
              item.delivered.resolve()
            }
          }
        } finally {
          signal?.removeEventListener("abort", abort)
          subscribers.delete(subscriber)
        }
      })()
    },
    async emitAndWait(event: EmittedEvent) {
      const deliveries: Promise<void>[] = []
      for (const subscriber of subscribers) {
        if (!subscriber.types.includes(event.type)) continue
        const delivered = Promise.withResolvers<void>()
        subscriber.queue.push({
          event: { id: `evt_${event.type}`, ...event },
          delivered,
        })
        wake(subscriber)
        deliveries.push(delivered.promise)
      }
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
    subscriberCount: () => subscribers.size,
  }
}

function usageEvent(
  sessionID: string,
  tokens: {
    input?: number
    output?: number
    reasoning?: number
    cache?: { read?: number; write?: number }
  },
  cost = 0,
): EmittedEvent {
  return {
    type: "session.usage.updated",
    data: {
      sessionID,
      cost,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
        ...tokens,
      },
    },
  }
}

function fixture(
  options: {
    config?: unknown
    experimentalV2?: boolean
    workspaceID?: string
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-goal-usage-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? defaultConfig))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))

  const tools = createToolHookTestHost()
  const events = createEventHost(directory)
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.experimentalV2 ?? true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: {
      ...createSessionHookTestHost().session,
      async get({ sessionID }: { sessionID: string }) {
        return unsafeTestValue({
          id: sessionID,
          time: { created: 1, updated: 1 },
          cost: 0,
          tokens: {},
          location: { directory },
        })
      },
      async synthetic() {
        throw new Error("Unexpected synthetic admission")
      },
      prompt() {
        throw new Error("Unexpected plugin prompt admission")
      },
      compact() {
        throw new Error("Unexpected plugin compaction admission")
      },
      command() {
        throw new Error("Unexpected plugin command admission")
      },
    },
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
    event: { subscribe: events.subscribe },
  } as unknown as Plugin.Context

  return {
    directory,
    context,
    events,
    tools,
    controller: createGoalController({ projectDir: directory }),
  }
}

async function mounted(options: Parameters<typeof fixture>[0] = {}) {
  const host = fixture(options)
  let cleanup: Plugin.Cleanup | undefined = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    const current = cleanup
    cleanup = undefined
    await current?.()
  })
  return {
    ...host,
    cleanup: async () => {
      const current = cleanup
      cleanup = undefined
      await current?.()
    },
  }
}

function goalFile(directory: string, sessionID: string): string {
  return join(directory, ".omo", "goal", `${encodeURIComponent(sessionID)}.json`)
}

function readMirror(directory: string, sessionID: string) {
  return JSON.parse(readFileSync(join(directory, ".omo", "ulw-loop", sessionID, "goals.json"), "utf8"))
}

describe("OpenCode 2 preview goal usage accounting", () => {
  test("#given preview off or gated config #when usage events arrive #then goal state is untouched", async () => {
    const cases = [
      { label: "preview off", experimentalV2: false, config: defaultConfig },
      { label: "goal disabled", config: { "[opencode]": { goal: { enabled: false } } } },
      { label: "goal absent", config: { "[opencode]": {} } },
      { label: "invalid config", config: { "[opencode]": { goal: { enabled: true }, disabled_tools: "get_goal" } } },
      { label: "goal hook disabled", config: { "[opencode]": { goal: { enabled: true }, disabled_hooks: ["goal"] } } },
      { label: "non-local workspace", workspaceID: "wrk_fixture", config: defaultConfig },
    ] as const
    for (const spec of cases) {
      setSystemTime(T0)
      const host = await mounted({
        experimentalV2: "experimentalV2" in spec ? spec.experimentalV2 : undefined,
        config: spec.config,
        ...("workspaceID" in spec ? { workspaceID: spec.workspaceID } : {}),
      })
      host.controller.setGoal(sessionA, "Ship the preview")
      const before = readFileSync(goalFile(host.directory, sessionA), "utf8")
      setSystemTime(new Date(T0.getTime() + 5_000))
      await host.events.emitAndWait(usageEvent(sessionA, { input: 10, output: 20 }))
      expect(readFileSync(goalFile(host.directory, sessionA), "utf8"), spec.label).toBe(before)
      expect(host.controller.getGoal(sessionA), spec.label).toMatchObject({ tokensUsed: 0, timeUsedSeconds: 0 })
      await host.cleanup()
    }
  })

  test("#given an active goal #when cumulative usage events arrive #then input+output deltas and elapsed seconds accrue once", async () => {
    setSystemTime(T0)
    const host = await mounted()
    const goal = host.controller.setGoal(sessionA, "Ship usage")
    onTestFinished(() => host.cleanup())

    setSystemTime(new Date(T0.getTime() + 5_000))
    await host.events.emitAndWait(
      usageEvent(sessionA, { input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 5 } }, 0.12),
    )
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 30, timeUsedSeconds: 5 })
    expect(readMirror(host.directory, sessionA).goals[0]).toMatchObject({ id: goal.id, status: "in_progress" })

    setSystemTime(new Date(T0.getTime() + 8_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 15, output: 25 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 40, timeUsedSeconds: 8 })

    setSystemTime(new Date(T0.getTime() + 20_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 15, output: 25 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 40, timeUsedSeconds: 8 })

    await host.events.emitAndWait(usageEvent(sessionA, { input: 10, output: 20 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 40, timeUsedSeconds: 8 })

    setSystemTime(new Date(T0.getTime() + 35_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 20, output: 25 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 45, timeUsedSeconds: 35 })
  })

  test("#given a goal session baseline is evicted #when its cumulative usage returns #then only later deltas accrue", async () => {
    setSystemTime(T0)
    const host = await mounted()
    host.controller.setGoal(sessionA, "Ship eviction safety")
    onTestFinished(() => host.cleanup())

    setSystemTime(new Date(T0.getTime() + 5_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 10, output: 10 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 20, timeUsedSeconds: 5 })

    for (let index = 0; index < 260; index += 1) {
      await host.events.emitAndWait(usageEvent(`ses_other_${index}`, { input: 1, output: 1 }))
    }

    setSystemTime(new Date(T0.getTime() + 10_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 100, output: 100 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 20, timeUsedSeconds: 5 })

    setSystemTime(new Date(T0.getTime() + 12_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 115, output: 125 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 60, timeUsedSeconds: 12 })
  })

  test("#given paused and complete goals #when usage events arrive #then totals are kept and inactive usage is not accrued", async () => {
    setSystemTime(T0)
    const host = await mounted()
    host.controller.setGoal(sessionA, "Ship paused usage")
    onTestFinished(() => host.cleanup())

    setSystemTime(new Date(T0.getTime() + 2_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 10, output: 5 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 15, timeUsedSeconds: 2 })

    host.controller.pauseGoal(sessionA)
    setSystemTime(new Date(T0.getTime() + 10_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 50, output: 20 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({
      status: "paused",
      tokensUsed: 15,
      timeUsedSeconds: 2,
    })

    host.controller.resumeGoal(sessionA)
    setSystemTime(new Date(T0.getTime() + 14_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 60, output: 20 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({
      status: "active",
      tokensUsed: 25,
      timeUsedSeconds: 6,
    })

    host.controller.markComplete(sessionA)
    setSystemTime(new Date(T0.getTime() + 20_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 100, output: 50 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({
      status: "complete",
      tokensUsed: 25,
      timeUsedSeconds: 6,
    })
  })

  test("#when usage events are malformed #then they are ignored without breaking the observer loop", async () => {
    setSystemTime(T0)
    const host = await mounted()
    host.controller.setGoal(sessionA, "Ship malformed")
    onTestFinished(() => host.cleanup())

    setSystemTime(new Date(T0.getTime() + 3_000))
    const malformed: unknown[] = [
      null,
      "bad",
      { sessionID: sessionA },
      { sessionID: sessionA, tokens: null },
      { sessionID: sessionA, tokens: "bad" },
      { sessionID: sessionA, tokens: { input: "10", output: 5 } },
      { sessionID: sessionA, tokens: { input: Number.NaN, output: 5 } },
      { sessionID: sessionA, tokens: { input: -1, output: 5 } },
      { sessionID: "", tokens: { input: 10, output: 5 } },
      { tokens: { input: 10, output: 5 } },
    ]
    for (const data of malformed) {
      await host.events.emitAndWait({ type: "session.usage.updated", data })
    }
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 0, timeUsedSeconds: 0 })

    await host.events.emitAndWait(usageEvent(sessionA, { input: 7, output: 8 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 15, timeUsedSeconds: 3 })
  })

  test("#when a session is deleted #then its goal and usage state are cleared without touching another session", async () => {
    setSystemTime(T0)
    const host = await mounted()
    host.controller.setGoal(sessionA, "Ship A")
    host.controller.setGoal(sessionB, "Ship B")
    onTestFinished(() => host.cleanup())

    setSystemTime(new Date(T0.getTime() + 2_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 4, output: 6 }))
    await host.events.emitAndWait(usageEvent(sessionB, { input: 1, output: 1 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 10, timeUsedSeconds: 2 })
    expect(host.controller.getGoal(sessionB)).toMatchObject({ tokensUsed: 2, timeUsedSeconds: 2 })

    await host.events.emitAndWait({ type: "session.deleted", data: { sessionID: sessionA } })
    expect(host.controller.getGoal(sessionA)).toBeNull()
    expect(existsSync(goalFile(host.directory, sessionA))).toBe(false)
    expect(readMirror(host.directory, sessionA)).toMatchObject({ goals: [] })

    await host.events.emitAndWait(usageEvent(sessionA, { input: 10, output: 10 }))
    expect(host.controller.getGoal(sessionA)).toBeNull()

    host.controller.setGoal(sessionA, "Recreated goal after deletion")
    setSystemTime(new Date(T0.getTime() + 3_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 20, output: 20 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 0, timeUsedSeconds: 0 })

    setSystemTime(new Date(T0.getTime() + 4_000))
    await host.events.emitAndWait(usageEvent(sessionB, { input: 3, output: 4 }))
    expect(host.controller.getGoal(sessionB)).toMatchObject({ tokensUsed: 7, timeUsedSeconds: 4 })
  })

  test("#when usage events belong to another location #then they are ignored", async () => {
    setSystemTime(T0)
    const host = await mounted()
    host.controller.setGoal(sessionA, "Ship location filter")
    onTestFinished(() => host.cleanup())

    setSystemTime(new Date(T0.getTime() + 2_000))
    await host.events.emitAndWait({
      ...usageEvent(sessionA, { input: 5, output: 5 }),
      location: { directory: join(host.directory, "other"), workspaceID: undefined },
    })
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 0, timeUsedSeconds: 0 })

    await host.events.emitAndWait(usageEvent(sessionA, { input: 5, output: 5 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 10, timeUsedSeconds: 2 })
  })

  test("#when goal storage fails for one event #then the observer logs and continues with later events", async () => {
    setSystemTime(T0)
    const host = await mounted()
    host.controller.setGoal(sessionA, "Ship errors")
    onTestFinished(() => host.cleanup())

    const file = goalFile(host.directory, sessionA)
    const backup = readFileSync(file, "utf8")
    rmSync(file)
    mkdirSync(file)
    setSystemTime(new Date(T0.getTime() + 2_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 5, output: 5 }))
    rmSync(file, { recursive: true, force: true })
    writeFileSync(file, backup)

    setSystemTime(new Date(T0.getTime() + 5_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 8, output: 9 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 7, timeUsedSeconds: 5 })
  })

  test("#when the preview cleans up #then the usage watcher is disposed and later events do not accrue", async () => {
    setSystemTime(T0)
    const host = await mounted()
    host.controller.setGoal(sessionA, "Ship cleanup")
    setSystemTime(new Date(T0.getTime() + 2_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 1, output: 2 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 3, timeUsedSeconds: 2 })

    await host.cleanup()
    expect(host.events.subscriberCount()).toBe(0)
    setSystemTime(new Date(T0.getTime() + 10_000))
    await host.events.emitAndWait(usageEvent(sessionA, { input: 4, output: 5 }))
    expect(host.controller.getGoal(sessionA)).toMatchObject({ tokensUsed: 3, timeUsedSeconds: 2 })
  })

  test("#given cumulative totals reset downward #when usage delta is computed #then stale snapshots are ignored and the high-water baseline is kept", () => {
    const previous = { input: 10, output: 20, reasoning: 1, cacheRead: 2, cacheWrite: 3 }
    const stale = { input: 4, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }

    expect(diffGoalUsage(previous, previous)).toBeUndefined()
    expect(diffGoalUsage(previous, stale)).toBeUndefined()
    expect(diffGoalUsage(previous, { ...previous, input: 12 })?.usage).toMatchObject({ input: 2, output: 0 })
    expect(diffGoalUsage(previous, { ...previous, input: 12, output: 10 })).toMatchObject({
      usage: { input: 2, output: 0 },
      totals: { input: 12, output: 20 },
    })
    expect(diffGoalUsage(previous, { ...previous, output: 22 })?.usage).toMatchObject({ input: 0, output: 2 })
  })

  test("#given missing or malformed usage payloads #when parsed #then they are rejected", () => {
    expect(parseSessionUsage(null)).toBeUndefined()
    expect(parseSessionUsage({ sessionID: "s" })).toBeUndefined()
    expect(
      parseSessionUsage({ sessionID: "s", tokens: { input: Number.POSITIVE_INFINITY, output: 1 } }),
    ).toBeUndefined()
    expect(parseSessionUsage({ sessionID: "s", tokens: { input: 1, output: -2 } })).toBeUndefined()
    expect(parseSessionUsage({ tokens: { input: 1, output: 2 } })).toBeUndefined()
    expect(
      parseSessionUsage({
        sessionID: "s",
        tokens: { input: 2, output: 3, reasoning: 4, cache: { read: 5, write: 6 } },
      }),
    ).toEqual({
      sessionID: "s",
      totals: { input: 2, output: 3, reasoning: 4, cacheRead: 5, cacheWrite: 6 },
    })
  })

  test("#given goal timestamps #when elapsed seconds are computed #then it is whole nonnegative seconds from the latest start", () => {
    expect(elapsedSecondsSinceGoal({ updatedAt: 100 }, 105)).toBe(5)
    expect(elapsedSecondsSinceGoal({ updatedAt: 100, lastStartedAt: 103 }, 105)).toBe(2)
    expect(elapsedSecondsSinceGoal({ updatedAt: 100 }, 100)).toBe(0)
    expect(elapsedSecondsSinceGoal({ updatedAt: 200 }, 100)).toBe(0)
  })
})
