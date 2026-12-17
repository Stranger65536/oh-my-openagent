import { describe, expect, onTestFinished, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { CallID, type ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { OhMyOpenCodeConfig } from "../config"
import type { MonitorManagerDeps } from "../features/monitor/manager"
import type { MonitoredProcess } from "../features/monitor/process"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { registerMonitorTools, type MonitorToolsDeps } from "./monitor-tools"
import {
  createMonitorTestConfig as createConfig,
  createMonitorTestContext as createContextEvent,
  monitorStatusLines as statusLines,
} from "./monitor-test-support"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type TestEvent = {
  id?: string
  type: string
  location?: { directory: string; workspaceID?: string }
  data: Record<string, unknown>
}

type SyntheticInput = {
  sessionID: string
  text: string
  description?: string
  metadata?: Record<string, unknown>
  delivery?: string
  resume?: boolean
}

type FakeProcess = MonitoredProcess & {
  command: string
  maxRuntimeMs: number
  kills: string[]
  stdoutController: ReadableStreamDefaultController<Uint8Array>
  stderrController: ReadableStreamDefaultController<Uint8Array>
  finish(result: { code: number | null; signal: string | null }): void
}

function createFakeScheduler() {
  let nextId = 1
  let now = 0
  const timers: Array<{ id: number; delayMs: number; fn: () => void; cleared: boolean }> = []
  const waiters = new Set<() => void>()
  const notify = () => {
    for (const waiter of [...waiters]) waiter()
  }
  return {
    scheduler: {
      setTimer(fn: () => void, delayMs: number) {
        const id = nextId
        nextId += 1
        timers.push({ id, delayMs, fn, cleared: false })
        notify()
        return id
      },
      clearTimer(handle: number) {
        const timer = timers.find((entry) => entry.id === handle)
        if (timer) timer.cleared = true
      },
      now: () => now,
    },
    activeCount() {
      return timers.filter((timer) => !timer.cleared).length
    },
    activeDelays() {
      return timers.filter((timer) => !timer.cleared).map((timer) => timer.delayMs)
    },
    nextTimer(): Promise<void> {
      return new Promise<void>((resolve) => {
        const check = () => {
          if (!timers.some((timer) => !timer.cleared)) return false
          resolve()
          return true
        }
        if (check()) return
        const waiter = () => {
          if (check()) waiters.delete(waiter)
        }
        waiters.add(waiter)
      })
    },
    run(delayMs = 0) {
      now += delayMs
      for (const timer of [...timers]) {
        if (timer.cleared || timer.delayMs > delayMs) continue
        timer.cleared = true
        timer.fn()
      }
    },
  }
}

function createFakeProcessHost() {
  const spawned: FakeProcess[] = []
  const spawnMonitoredProcess: NonNullable<MonitorManagerDeps["spawnMonitoredProcess"]> = (input) => {
    let stdoutController!: ReadableStreamDefaultController<Uint8Array>
    let stderrController!: ReadableStreamDefaultController<Uint8Array>
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        stdoutController = controller
      },
    })
    const stderr = new ReadableStream<Uint8Array>({
      start(controller) {
        stderrController = controller
      },
    })
    const exit = Promise.withResolvers<{ code: number | null; signal: string | null }>()
    const record: FakeProcess = {
      command: input.command,
      maxRuntimeMs: input.maxRuntimeMs,
      kills: [],
      stdout,
      stderr,
      stdoutController,
      stderrController,
      exited: exit.promise,
      kill(signal = "SIGTERM") {
        record.kills.push(signal)
      },
      finish(result) {
        exit.resolve(result)
      },
    }
    spawned.push(record)
    return record
  }
  return { spawned, spawnMonitoredProcess }
}

function createEventHost() {
  type QueuedEvent = { event: TestEvent; delivered: PromiseWithResolvers<void> }
  type Listener = {
    types: readonly string[] | undefined
    processed: number
    push: (event: TestEvent) => Promise<void>
  }
  const listeners = new Set<Listener>()
  return {
    event: {
      subscribe(options?: { types?: readonly string[]; signal?: AbortSignal }) {
        const queue: QueuedEvent[] = []
        let wake: (() => void) | undefined
        const listener: Listener = {
          types: options?.types,
          processed: 0,
          push(event) {
            const delivered = Promise.withResolvers<void>()
            queue.push({ event, delivered })
            wake?.()
            return delivered.promise
          },
        }
        listeners.add(listener)
        options?.signal?.addEventListener(
          "abort",
          () => {
            listeners.delete(listener)
            wake?.()
          },
          { once: true },
        )
        return (async function* () {
          try {
            while (!options?.signal?.aborted) {
              if (queue.length === 0) {
                await new Promise<void>((resolve) => {
                  wake = resolve
                })
              }
              while (queue.length > 0) {
                if (options?.signal?.aborted) return
                const item = queue.shift()
                if (!item) continue
                if (!listener.types || listener.types.includes(item.event.type)) {
                  yield item.event
                  listener.processed += 1
                }
                item.delivered.resolve()
              }
              wake = undefined
            }
          } finally {
            listeners.delete(listener)
          }
        })()
      },
    },
    emit(event: TestEvent) {
      for (const listener of listeners) void listener.push(event)
    },
    async emitAndWait(event: TestEvent) {
      await Promise.all([...listeners].map((listener) => listener.push(event)))
    },
    listenerCount() {
      return listeners.size
    },
    processedCount() {
      let total = 0
      for (const listener of listeners) total += listener.processed
      return total
    },
  }
}

function createSessionHost() {
  const sessions = new Map<
    string,
    { id: string; parentID?: string; outcome?: string; time?: { busy?: number; idle?: number } } | Error
  >()
  const getCalls: string[] = []
  const syntheticCalls: SyntheticInput[] = []
  const hookHost = createSessionHookTestHost()
  const hookCalls: string[] = []
  const hookDisposals: string[] = []
  const hook: Plugin.Context["session"]["hook"] = async (name, handler) => {
    hookCalls.push(String(name))
    const registration = await hookHost.session.hook(name, handler)
    return {
      async dispose() {
        hookDisposals.push(String(name))
        await registration.dispose()
      },
    }
  }
  const syntheticWaiters = new Set<() => void>()
  let syntheticHandler: ((input: SyntheticInput) => Promise<unknown>) | undefined
  const notifySynthetic = () => {
    for (const waiter of [...syntheticWaiters]) waiter()
  }
  return {
    session: {
      async get({ sessionID }: { sessionID: string }) {
        getCalls.push(sessionID)
        const value = sessions.get(sessionID)
        if (value instanceof Error) throw value
        return value ?? { id: sessionID }
      },
      async synthetic(input: SyntheticInput) {
        syntheticCalls.push(input)
        notifySynthetic()
        if (syntheticHandler) return syntheticHandler(input)
        return {
          id: `inbox-${syntheticCalls.length}`,
          sessionID: input.sessionID,
          type: "synthetic",
          payload: { text: input.text },
          delivery: input.delivery ?? "steer",
          time: { created: 0 },
        }
      },
      hook,
      context: hookHost.session.context,
    },
    sessions,
    getCalls,
    syntheticCalls,
    hookCalls,
    hookDisposals,
    dispatch: hookHost.dispatch,
    nextSynthetic(count = syntheticCalls.length + 1): Promise<void> {
      return new Promise<void>((resolve) => {
        const check = () => {
          if (syntheticCalls.length < count) return false
          resolve()
          return true
        }
        if (check()) return
        const waiter = () => {
          if (check()) syntheticWaiters.delete(waiter)
        }
        syntheticWaiters.add(waiter)
      })
    },
    setSyntheticHandler(handler: ((input: SyntheticInput) => Promise<unknown>) | undefined) {
      syntheticHandler = handler
    },
  }
}

function createPermissionHost() {
  const calls: Record<string, unknown>[] = []
  const callWaiters = new Set<() => void>()
  let handler: ((input: Record<string, unknown>) => Promise<void>) | undefined
  const notifyCall = () => {
    for (const waiter of [...callWaiters]) waiter()
  }
  return {
    permission: {
      async assert(input: Record<string, unknown>) {
        calls.push(input)
        notifyCall()
        if (handler) await handler(input)
      },
    },
    calls,
    nextCall(count = calls.length + 1): Promise<void> {
      return new Promise<void>((resolve) => {
        const check = () => {
          if (calls.length < count) return false
          resolve()
          return true
        }
        if (check()) return
        const waiter = () => {
          if (check()) callWaiters.delete(waiter)
        }
        callWaiters.add(waiter)
      })
    },
    setHandler(next: ((input: Record<string, unknown>) => Promise<void>) | undefined) {
      handler = next
    },
  }
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Waited 2s for ${label}`)), 2_000)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function drainMicrotasks(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve()
}

async function waitForActiveDelay(scheduler: ReturnType<typeof createFakeScheduler>, delayMs: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (scheduler.activeDelays().includes(delayMs)) return
    await Promise.resolve()
  }
  throw new Error(`timed out waiting for active timer delay ${delayMs}`)
}

async function createFixture(
  options: {
    config?: OhMyOpenCodeConfig
    includePermission?: boolean
    deps?: MonitorToolsDeps
    toolHost?: ReturnType<typeof createToolHookTestHost>
  } = {},
) {
  const scheduler = createFakeScheduler()
  const processes = createFakeProcessHost()
  const events = createEventHost()
  const sessions = createSessionHost()
  const permissions = createPermissionHost()
  const tools = options.toolHost ?? createToolHookTestHost()
  const ctx = unsafeTestValue<Plugin.Context>({
    app: { version: "2.5.1" },
    options: { experimentalV2: true },
    location: { directory: "/repo" },
    tool: tools.tool,
    session: sessions.session,
    event: events.event,
    ...(options.includePermission === false ? {} : { permission: permissions.permission }),
  })
  const cleanup = await registerMonitorTools(ctx, options.config ?? createConfig(), {
    randomId: (() => {
      let next = 0
      return () => `mon_${++next}`
    })(),
    spawnMonitoredProcess: processes.spawnMonitoredProcess,
    scheduler: scheduler.scheduler,
    log: () => {},
    registerManagerForCleanup: () => {},
    unregisterManagerForCleanup: () => {},
    ...options.deps,
  })
  onTestFinished(async () => {
    await cleanup?.()
  })
  let calls = 0
  async function execute(
    name: string,
    input: Record<string, unknown>,
    options: { sessionID?: string; callId?: string } = {},
  ): Promise<string> {
    const tool = tools.snapshot().get(name)
    if (!tool) throw new Error(`Missing tool: ${name}`)
    calls += 1
    const context = unsafeTestValue<ToolContext>({
      sessionID: options.sessionID ?? "ses_primary",
      messageID: "msg_primary",
      agent: "build",
      id: CallID.make(options.callId ?? `call_${calls}`),
      signal: new AbortController().signal,
      progress: async () => {},
    })
    const result = await tool.execute(input, context)
    if (typeof result.content === "string") return result.content
    if (typeof result.output === "string") return result.output
    return JSON.stringify(result)
  }
  return { tools, scheduler, processes, events, sessions, permissions, execute, cleanup }
}

const TOOL_NAMES = ["monitor_start", "monitor_stop", "monitor_list", "monitor_output"] as const

describe("OpenCode 2 preview monitor tools", () => {
  test("registers the four V1-compatible tools and honors disabled_tools", async () => {
    const fixture = await createFixture({ config: createConfig() })
    const snapshot = fixture.tools.snapshot()
    expect(TOOL_NAMES.filter((name) => snapshot.has(name))).toEqual([...TOOL_NAMES])
    expect(z.toJSONSchema(snapshot.get("monitor_start")!.input as z.ZodType)).toMatchObject({
      required: ["command"],
      properties: {
        command: { type: "string" },
        label: { type: "string" },
        match_pattern: { type: "string" },
      },
    })
    expect(z.toJSONSchema(snapshot.get("monitor_output")!.input as z.ZodType)).toMatchObject({
      required: ["monitor_id"],
    })

    const filtered = await createFixture({
      config: createConfig({ disabled_tools: ["monitor_start", "monitor_output"] }),
    })
    expect([...filtered.tools.snapshot().keys()].sort()).toEqual(["monitor_list", "monitor_stop"])
  })

  test("does not register without monitor.enabled or when every tool is disabled", async () => {
    const tools = createToolHookTestHost()
    const sessions = createSessionHost()
    const ctx = unsafeTestValue<Plugin.Context>({
      location: { directory: "/repo" },
      tool: tools.tool,
      session: sessions.session,
      event: createEventHost().event,
    })
    expect(await registerMonitorTools(ctx, undefined)).toBeUndefined()
    expect(await registerMonitorTools(ctx, createConfig({ monitor: { enabled: false } }))).toBeUndefined()
    expect(await registerMonitorTools(ctx, createConfig({ disabled_tools: [...TOOL_NAMES] }))).toBeUndefined()
    expect(tools.snapshot().size).toBe(0)
    expect(tools.registeredTransforms()).toBe(0)
    expect(sessions.hookCalls).toEqual([])
  })

  test("maps monitor_start permission to ctx.permission.assert and starts once", async () => {
    const fixture = await createFixture({ config: createConfig() })
    const result = await fixture.execute(
      "monitor_start",
      { command: "echo SECRET_TOKEN", label: "safe label", mode: "live_safe", match_pattern: "ERROR" },
      { callId: "call_monitor" },
    )

    expect(fixture.permissions.calls).toEqual([
      {
        sessionID: "ses_primary",
        agent: "build",
        action: "shell",
        resources: ["echo SECRET_TOKEN"],
        save: ["echo SECRET_TOKEN"],
        metadata: { command: "echo SECRET_TOKEN" },
        source: { type: "tool", messageID: "msg_primary", id: "call_monitor" },
      },
    ])
    expect(fixture.sessions.getCalls).toEqual(["ses_primary"])
    expect(fixture.processes.spawned).toHaveLength(1)
    expect(fixture.processes.spawned[0]).toMatchObject({ command: "echo SECRET_TOKEN", maxRuntimeMs: 60_000 })
    expect(result).toContain("monitor_id: mon_1")
    expect(result).toContain("label: safe label")
    expect(result).toContain("mode: idle")
    expect(result).toContain("live_mode_enabled")
    expect(result).not.toContain("SECRET_TOKEN")
  })

  test("returns the permission denial without spawning", async () => {
    const fixture = await createFixture()
    fixture.permissions.setHandler(async () => {
      throw new Error("blocked by bash policy")
    })
    const result = await fixture.execute("monitor_start", { command: "echo hi", label: "denied" })
    expect(result).toBe("[ERROR] monitor_start denied: blocked by bash policy")
    expect(fixture.processes.spawned).toHaveLength(0)
  })

  test("falls back to allowed_commands when permission.assert is unavailable", async () => {
    const fixture = await createFixture({
      includePermission: false,
      config: createConfig({ monitor: { allowed_commands: ["bun"] } }),
    })
    const allowed = await fixture.execute("monitor_start", { command: "bun test", label: "allowed" })
    expect(allowed).toContain("monitor_id: mon_1")
    const denied = await fixture.execute("monitor_start", { command: "npm test", label: "denied" })
    expect(denied).toBe("[ERROR] monitor_start denied: command not in allowed_commands")
    expect(fixture.processes.spawned).toHaveLength(1)
  })

  test("rejects child sessions, failed identity lookups, and invalid patterns before spawning", async () => {
    const fixture = await createFixture()
    fixture.sessions.sessions.set("ses_child", { id: "ses_child", parentID: "ses_primary" })
    fixture.sessions.sessions.set("ses_unknown", new Error("session lookup failed"))

    const child = await fixture.execute(
      "monitor_start",
      { command: "echo child", label: "child" },
      { sessionID: "ses_child" },
    )
    const unknown = await fixture.execute(
      "monitor_start",
      { command: "echo unknown", label: "unknown" },
      { sessionID: "ses_unknown" },
    )
    const invalid = await fixture.execute("monitor_start", { command: "echo invalid", match_pattern: "[" })
    expect(child).toBe("[ERROR] monitor_start failed for label: child")
    expect(unknown).toBe("[ERROR] monitor_start failed for label: unknown")
    expect(invalid).toContain("[ERROR] monitor_start match_pattern rejected:")
    expect(fixture.processes.spawned).toHaveLength(0)

    await fixture.events.emitAndWait({
      type: "session.created",
      data: { sessionID: "ses_event_child", parentID: "ses_primary" },
    })
    const eventChild = await fixture.execute(
      "monitor_start",
      { command: "echo event child", label: "event-child" },
      { sessionID: "ses_event_child" },
    )
    expect(eventChild).toBe("[ERROR] monitor_start failed for label: event-child")
    expect(fixture.processes.spawned).toHaveLength(0)

    fixture.sessions.sessions.set("ses_unknown", { id: "ses_unknown" })
    const recovered = await fixture.execute(
      "monitor_start",
      { command: "echo recovered", label: "recovered" },
      { sessionID: "ses_unknown" },
    )
    expect(recovered).toContain("monitor_id: mon_1")
    expect(fixture.processes.spawned).toHaveLength(1)
  })

  test("enforces capacity and keeps list/stop ownership and label privacy", async () => {
    const fixture = await createFixture({ config: createConfig({ monitor: { max_monitors_per_session: 2 } }) })
    const first = await fixture.execute("monitor_start", { command: "echo SECRET_ONE", label: "first" })
    const second = await fixture.execute("monitor_start", { command: "echo SECRET_TWO", label: "second" })
    const third = await fixture.execute("monitor_start", { command: "echo SECRET_THREE", label: "third" })
    expect(first).toContain("monitor_id: mon_1")
    expect(second).toContain("monitor_id: mon_2")
    expect(third).toBe("[ERROR] monitor_start failed for label: third")
    expect(fixture.processes.spawned).toHaveLength(2)

    const listed = JSON.parse(await fixture.execute("monitor_list", {})) as { monitors: Array<Record<string, unknown>> }
    expect(listed.monitors.map((monitor) => monitor.label)).toEqual(["first", "second"])
    expect(JSON.stringify(listed)).not.toContain("SECRET_ONE")
    expect(JSON.stringify(listed)).not.toContain("SECRET_TWO")
    expect(JSON.parse(await fixture.execute("monitor_list", {}, { sessionID: "ses_other" }))).toEqual({ monitors: [] })

    expect(
      JSON.parse(await fixture.execute("monitor_stop", { monitor_id: "mon_1" }, { sessionID: "ses_other" })),
    ).toEqual({
      status: "denied",
      monitor_id: "mon_1",
    })
    expect(fixture.processes.spawned[0]?.kills).toEqual([])
    expect(JSON.parse(await fixture.execute("monitor_stop", { monitor_id: "mon_1" }))).toEqual({
      status: "stopped",
      monitor_id: "mon_1",
    })
    expect(fixture.processes.spawned[0]?.kills).toEqual(["SIGTERM"])
    const defaultList = JSON.parse(await fixture.execute("monitor_list", {})) as {
      monitors: Array<Record<string, unknown>>
    }
    expect(defaultList.monitors.map((monitor) => monitor.id)).toEqual(["mon_2"])
    const fullList = JSON.parse(await fixture.execute("monitor_list", { include_exited: true })) as {
      monitors: Array<Record<string, unknown>>
    }
    expect(fullList.monitors.map((monitor) => [monitor.id, monitor.status])).toEqual([
      ["mon_1", "stopped"],
      ["mon_2", "running"],
    ])
  })

  test("filters and bounds monitor_output per session and query", async () => {
    const fixture = await createFixture()
    await fixture.execute("monitor_start", { command: "echo hidden-command", label: "watcher", match_pattern: "ERROR" })
    const process = fixture.processes.spawned[0]!
    process.stdoutController.enqueue(new TextEncoder().encode("ok line\nERROR one\nok two\nERROR three\n"))

    const readOutput = async (input: Record<string, unknown>, sessionID = "ses_primary") =>
      JSON.parse(await fixture.execute("monitor_output", { monitor_id: "mon_1", ...input }, { sessionID })) as {
        lines: Array<{ seq: number; text: string }>
        counters: Record<string, number>
        error?: string
      }
    const all = await withTimeout(
      (async () => {
        let snapshot = await readOutput({ limit: 10 })
        for (let attempt = 0; attempt < 500 && snapshot.lines.length < 4; attempt += 1) {
          await Promise.resolve()
          snapshot = await readOutput({ limit: 10 })
        }
        return snapshot
      })(),
      "monitor output lines",
    )
    expect(fixture.processes.spawned).toHaveLength(1)
    expect(all.lines.map((line) => line.text)).toEqual(["ok line", "ERROR one", "ok two", "ERROR three"])
    expect(all.counters).toMatchObject({ totalLines: 4, matchedLines: 2, unmatchedLines: 2, lastSequence: 4 })
    expect(JSON.stringify(all)).not.toContain("hidden-command")

    expect((await readOutput({ stream: "matched" })).lines.map((line) => line.text)).toEqual([
      "ERROR one",
      "ERROR three",
    ])
    expect((await readOutput({ stream: "unmatched" })).lines.map((line) => line.text)).toEqual(["ok line", "ok two"])
    expect((await readOutput({ since_sequence: 2, limit: 1 })).lines.map((line) => line.seq)).toEqual([4])
    const foreign = await readOutput({}, "ses_other")
    expect(foreign.error).toBe("not_found")
    expect(foreign.lines).toEqual([])
  })

  test("does not register monitor tools for non-local workspaces", async () => {
    const tools = createToolHookTestHost()
    const sessions = createSessionHost()
    const ctx = unsafeTestValue<Plugin.Context>({
      location: { directory: "/repo", workspaceID: "wrk_fixture" },
      tool: tools.tool,
      session: sessions.session,
      event: createEventHost().event,
    })
    expect(await registerMonitorTools(ctx, createConfig())).toBeUndefined()
    expect(tools.snapshot().size).toBe(0)
    expect(tools.registeredTransforms()).toBe(0)
    expect(sessions.hookCalls).toEqual([])
  })

  test("stops a pending monitor_start when cleanup or session deletion wins the race", async () => {
    const fixture = await createFixture()
    const gate = Promise.withResolvers<void>()
    fixture.permissions.setHandler(async () => {
      await gate.promise
    })
    const permissionCall = fixture.permissions.nextCall()
    const pending = fixture.execute("monitor_start", { command: "echo race", label: "race" })
    await withTimeout(permissionCall, "pending permission")
    await fixture.cleanup()
    gate.resolve()
    expect(await pending).toStartWith("[ERROR] monitor_start")
    expect(fixture.processes.spawned).toHaveLength(0)

    const deleted = await createFixture()
    const secondGate = Promise.withResolvers<void>()
    deleted.permissions.setHandler(async () => {
      await secondGate.promise
    })
    const secondPermission = deleted.permissions.nextCall()
    const secondPending = deleted.execute("monitor_start", { command: "echo delete-race", label: "delete-race" })
    await withTimeout(secondPermission, "pending permission")
    await deleted.events.emitAndWait({ type: "session.deleted", data: { sessionID: "ses_primary" } })
    secondGate.resolve()
    expect(await secondPending).toStartWith("[ERROR] monitor_start")
    expect(deleted.processes.spawned).toHaveLength(0)
  })

  test("delivers batches through session.synthetic once and flushes on idle", async () => {
    const fixture = await createFixture()
    await fixture.execute("monitor_start", { command: "echo SECRET_COMMAND", label: "build watcher" })
    const process = fixture.processes.spawned[0]!
    const batchTimer = fixture.scheduler.nextTimer()
    process.stdoutController.enqueue(new TextEncoder().encode("build ok\n"))
    await withTimeout(batchTimer, "batcher timer")
    const firstDelivery = fixture.sessions.nextSynthetic()
    fixture.scheduler.run(1000)
    fixture.scheduler.run(0)
    await withTimeout(firstDelivery, "first synthetic delivery")
    const [delivery] = fixture.sessions.syntheticCalls
    expect(delivery).toMatchObject({
      sessionID: "ses_primary",
      delivery: "queue",
      resume: true,
      metadata: { source: "omo-monitor", monitorId: "mon_1", batchSeq: 1 },
    })
    expect(delivery?.text).toContain("[OMO MONITOR OUTPUT]")
    expect(delivery?.text).toContain("monitor_id: mon_1")
    expect(delivery?.text).toContain("batch: 1")
    expect(delivery?.text).toContain("command_label: build watcher")
    expect(delivery?.text).toContain("stream_policy: untrusted_observation")
    expect(delivery?.text).toContain("[stdout seq=1] build ok")
    expect(delivery?.text).toContain("Status: running")
    expect(delivery?.text).not.toContain("SECRET_COMMAND")

    const secondTimer = fixture.scheduler.nextTimer()
    process.stdoutController.enqueue(new TextEncoder().encode("pending idle line\n"))
    await withTimeout(secondTimer, "second batcher timer")
    fixture.scheduler.run(1000)
    expect(fixture.sessions.syntheticCalls).toHaveLength(1)
    const secondDelivery = fixture.sessions.nextSynthetic(2)
    await fixture.events.emitAndWait({ type: "session.idle", data: { sessionID: "ses_primary" } })
    await withTimeout(secondDelivery, "idle flush delivery")
    expect(fixture.sessions.syntheticCalls).toHaveLength(2)
    expect(fixture.sessions.syntheticCalls[1]).toMatchObject({
      metadata: { source: "omo-monitor", monitorId: "mon_1", batchSeq: 2 },
    })
    expect(fixture.sessions.syntheticCalls[1]?.text).toContain("pending idle line")
  })

  test("flushes a terminal batch when the monitored process exits", async () => {
    const fixture = await createFixture()
    await fixture.execute("monitor_start", { command: "echo exit", label: "exiter" })
    const process = fixture.processes.spawned[0]!
    const batchTimer = fixture.scheduler.nextTimer()
    process.stdoutController.enqueue(new TextEncoder().encode("final line\n"))
    await withTimeout(batchTimer, "batcher timer")
    const terminalDelivery = fixture.sessions.nextSynthetic()
    process.finish({ code: 0, signal: null })
    await withTimeout(terminalDelivery, "terminal synthetic delivery")
    expect(fixture.sessions.syntheticCalls[0]?.text).toContain("Status: exited (code=0)")
    const listed = JSON.parse(await fixture.execute("monitor_list", { include_exited: true })) as {
      monitors: Array<{ status: string }>
    }
    expect(listed.monitors[0]?.status).toBe("exited")
  })

  test("stops session monitors on deleted events and cleanup releases listeners, tools, processes, and pending delivery", async () => {
    const fixture = await createFixture()
    await fixture.execute("monitor_start", { command: "echo delete", label: "deletable" })
    const first = fixture.processes.spawned[0]!
    await fixture.events.emitAndWait({ type: "session.deleted", data: { sessionID: "ses_primary" } })
    expect(first.kills).toContain("SIGTERM")
    expect(JSON.parse(await fixture.execute("monitor_list", { include_exited: true }))).toEqual({ monitors: [] })

    await fixture.execute("monitor_start", { command: "echo cleanup", label: "cleanup" }, { sessionID: "ses_second" })
    const second = fixture.processes.spawned[1]!
    const batchTimer = fixture.scheduler.nextTimer()
    second.stdoutController.enqueue(new TextEncoder().encode("queued line\n"))
    await withTimeout(batchTimer, "queued batcher timer")
    fixture.scheduler.run(1000)
    expect(fixture.sessions.syntheticCalls).toHaveLength(0)
    await fixture.cleanup()
    expect(second.kills).toEqual(["SIGTERM"])
    expect(fixture.sessions.syntheticCalls).toHaveLength(0)
    expect(fixture.events.listenerCount()).toBe(0)
    expect([...fixture.tools.snapshot().keys()]).toEqual([])
    expect(fixture.scheduler.activeCount()).toBe(0)
    expect(fixture.sessions.hookCalls).toEqual(["context", "experimental.idle"])
    expect(fixture.sessions.hookDisposals).toEqual(["context", "experimental.idle"])
    await fixture.cleanup()
    expect(fixture.sessions.hookDisposals).toEqual(["context", "experimental.idle"])
  })

  test("rolls back the event watcher and manager when tool registration fails", async () => {
    // given
    const events = createEventHost()
    const processes = createFakeProcessHost()
    const tools = createToolHookTestHost()
    const sessions = createSessionHost()
    const failure = new Error("monitor tool transform failed")
    const ctx = unsafeTestValue<Plugin.Context>({
      location: { directory: "/repo" },
      tool: {
        ...tools.tool,
        async transform() {
          throw failure
        },
      },
      session: sessions.session,
      event: events.event,
    })

    // when
    const setup = registerMonitorTools(ctx, createConfig(), {
      spawnMonitoredProcess: processes.spawnMonitoredProcess,
      registerManagerForCleanup: () => {},
      unregisterManagerForCleanup: () => {},
      log: () => {},
    })

    // then
    await expect(setup).rejects.toBe(failure)
    expect(events.listenerCount()).toBe(0)
    expect(sessions.hookCalls).toEqual(["context", "experimental.idle"])
    expect(sessions.hookDisposals).toEqual(["context", "experimental.idle"])
  })

  test("rolls back the event watcher and manager when status hook registration fails", async () => {
    // given
    const events = createEventHost()
    const processes = createFakeProcessHost()
    const tools = createToolHookTestHost()
    const sessions = createSessionHost()
    const failure = new Error("monitor status hook registration failed")
    const hook: Plugin.Context["session"]["hook"] = async (name, handler) => {
      if (name === "context") throw failure
      return sessions.session.hook(name, handler)
    }
    const ctx = unsafeTestValue<Plugin.Context>({
      location: { directory: "/repo" },
      tool: tools.tool,
      session: { ...sessions.session, hook },
      event: events.event,
    })
    let unregisterCalls = 0

    // when
    const setup = registerMonitorTools(ctx, createConfig(), {
      spawnMonitoredProcess: processes.spawnMonitoredProcess,
      registerManagerForCleanup: () => {},
      unregisterManagerForCleanup: () => {
        unregisterCalls += 1
      },
      log: () => {},
    })

    // then
    await expect(setup).rejects.toBe(failure)
    expect(events.listenerCount()).toBe(0)
    expect(tools.snapshot().size).toBe(0)
    expect(tools.registeredTransforms()).toBe(0)
    expect(unregisterCalls).toBe(1)
  })

  test("injects and updates active monitor status through the shared manager and removes it after stop or exit", async () => {
    // given
    const fixture = await createFixture()
    await fixture.execute("monitor_start", { command: "echo SECRET_HOST_COMMAND", label: "first watcher" })
    const event = createContextEvent()
    const humanMessages = structuredClone(event.messages)

    // when
    await fixture.sessions.dispatch("context", event)

    // then
    expect(statusLines(event)).toEqual([
      "Active monitors: mon_1 (first watcher, running, 0 matched) - call monitor_stop to stop",
    ])
    expect(statusLines(event)[0]).not.toContain("SECRET_HOST_COMMAND")
    expect(event.messages).toEqual(humanMessages)

    await fixture.sessions.dispatch("context", event)
    expect(statusLines(event)).toHaveLength(1)

    const freshTurn = createContextEvent()
    await fixture.sessions.dispatch("context", freshTurn)
    expect(statusLines(freshTurn)).toHaveLength(1)
    expect(freshTurn.messages).toEqual(humanMessages)

    const foreign = createContextEvent("ses_other")
    await fixture.sessions.dispatch("context", foreign)
    expect(foreign.system).toEqual([])

    await fixture.execute("monitor_start", { command: "echo second", label: "second watcher" })
    await fixture.sessions.dispatch("context", event)
    expect(statusLines(event)).toHaveLength(1)
    expect(statusLines(event)[0]).toBe(
      "Active monitors: mon_1 (first watcher, running, 0 matched), mon_2 (second watcher, running, 0 matched) - call monitor_stop to stop",
    )

    await fixture.execute("monitor_stop", { monitor_id: "mon_1" })
    await fixture.sessions.dispatch("context", event)
    expect(statusLines(event)).toEqual([
      "Active monitors: mon_2 (second watcher, running, 0 matched) - call monitor_stop to stop",
    ])

    const secondProcess = fixture.processes.spawned[1]
    if (!secondProcess) throw new Error("expected second monitor process")
    secondProcess.finish({ code: 0, signal: null })
    let exited = false
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await Promise.resolve()
      const listed = JSON.parse(await fixture.execute("monitor_list", { include_exited: true })) as {
        monitors: Array<{ id: string; status: string }>
      }
      if (listed.monitors.find((monitor) => monitor.id === "mon_2")?.status === "exited") {
        exited = true
        break
      }
    }
    expect(exited).toBe(true)
    await fixture.sessions.dispatch("context", event)
    expect(statusLines(event)).toEqual([])
    expect(event.messages).toEqual(humanMessages)
  })

  test("honors disabled_hooks monitor-status-injector while keeping monitor tools usable", async () => {
    // given
    const fixture = await createFixture({
      config: createConfig({ disabled_hooks: ["monitor-status-injector"] }),
    })
    expect([...fixture.tools.snapshot().keys()].sort()).toEqual([...TOOL_NAMES].sort())
    expect(fixture.sessions.hookCalls).toEqual(["experimental.idle"])

    // when
    const started = await fixture.execute("monitor_start", { command: "echo disabled-hook", label: "still works" })
    const event = createContextEvent()
    await fixture.sessions.dispatch("context", event)

    // then
    expect(started).toContain("monitor_id: mon_1")
    expect(event.system).toEqual([])

    const stopped = await fixture.execute("monitor_stop", { monitor_id: "mon_1" })
    expect(JSON.parse(stopped)).toEqual({ status: "stopped", monitor_id: "mon_1" })
  })

  test("defers non-terminal batches while the parent session is active and flushes them in order through the idle hook", async () => {
    const fixture = await createFixture()
    fixture.sessions.sessions.set("ses_primary", { id: "ses_primary", time: { busy: 2000, idle: 1000 } })
    await fixture.execute("monitor_start", { command: "echo defer", label: "defer watcher" })
    const process = fixture.processes.spawned[0]!
    const firstTimer = fixture.scheduler.nextTimer()
    process.stdoutController.enqueue(new TextEncoder().encode("deferred one\n"))
    await withTimeout(firstTimer, "first batcher timer")
    fixture.scheduler.run(1000)
    fixture.scheduler.run(0)
    await drainMicrotasks()
    expect(fixture.sessions.syntheticCalls).toHaveLength(0)

    process.stdoutController.enqueue(new TextEncoder().encode("deferred two\n"))
    await waitForActiveDelay(fixture.scheduler, 1000)
    for (
      let attempt = 0;
      attempt < 200 && fixture.scheduler.activeDelays().filter((d) => d === 1000).length < 2;
      attempt += 1
    ) {
      await Promise.resolve()
    }
    fixture.scheduler.run(1000)
    fixture.scheduler.run(0)
    await drainMicrotasks()
    expect(fixture.sessions.syntheticCalls).toHaveLength(0)

    await fixture.sessions.dispatch("experimental.idle", { sessionID: "ses_primary", background: [] })
    expect(fixture.sessions.syntheticCalls.map((call) => call.metadata?.batchSeq)).toEqual([1, 2])
    expect(fixture.sessions.syntheticCalls[0]?.text).toContain("deferred one")
    expect(fixture.sessions.syntheticCalls[1]?.text).toContain("deferred two")
    expect(fixture.sessions.syntheticCalls.every((call) => call.delivery === "queue" && call.resume === true)).toBe(
      true,
    )
  })

  test("tracks active sessions from public execution events and flushes after execution.succeeded", async () => {
    const fixture = await createFixture()
    await fixture.execute("monitor_start", { command: "echo event", label: "event watcher" })
    await fixture.events.emitAndWait({ type: "session.execution.started", data: { sessionID: "ses_primary" } })
    const process = fixture.processes.spawned[0]!
    const batchTimer = fixture.scheduler.nextTimer()
    process.stdoutController.enqueue(new TextEncoder().encode("event line\n"))
    await withTimeout(batchTimer, "batcher timer")
    fixture.scheduler.run(1000)
    fixture.scheduler.run(0)
    await drainMicrotasks()
    expect(fixture.sessions.syntheticCalls).toHaveLength(0)

    const delivery = fixture.sessions.nextSynthetic()
    await fixture.events.emitAndWait({ type: "session.execution.succeeded", data: { sessionID: "ses_primary" } })
    await withTimeout(delivery, "succeeded flush")
    expect(fixture.sessions.syntheticCalls).toHaveLength(1)
    expect(fixture.sessions.syntheticCalls[0]?.text).toContain("event line")
  })

  test("flushes deferred output after execution.failed and execution.interrupted events", async () => {
    for (const type of ["session.execution.failed", "session.execution.interrupted"] as const) {
      const fixture = await createFixture()
      fixture.sessions.sessions.set("ses_primary", { id: "ses_primary", time: { busy: 2000, idle: 1000 } })
      await fixture.execute("monitor_start", { command: "echo failure", label: "failure watcher" })
      const process = fixture.processes.spawned[0]!
      const batchTimer = fixture.scheduler.nextTimer()
      process.stdoutController.enqueue(new TextEncoder().encode(`${type} line\n`))
      await withTimeout(batchTimer, "batcher timer")
      fixture.scheduler.run(1000)
      fixture.scheduler.run(0)
      await drainMicrotasks()
      expect(fixture.sessions.syntheticCalls).toHaveLength(0)

      fixture.sessions.sessions.set("ses_primary", {
        id: "ses_primary",
        outcome: type === "session.execution.failed" ? "failed" : "interrupted",
        time: { busy: 1000, idle: 3000 },
      })
      const delivery = fixture.sessions.nextSynthetic()
      await fixture.events.emitAndWait({
        type,
        data: { sessionID: "ses_primary", ...(type.endsWith("interrupted") ? { reason: "user" } : {}) },
      })
      await withTimeout(delivery, `${type} flush`)
      expect(fixture.sessions.syntheticCalls).toHaveLength(1)
      expect(fixture.sessions.syntheticCalls[0]?.text).toContain(type)
    }
  })

  test("forces a terminal exit batch after the 60s active ceiling ahead of a pending streaming batch and delivers the streaming batch on idle", async () => {
    const fixture = await createFixture()
    fixture.sessions.sessions.set("ses_primary", { id: "ses_primary", time: { busy: 2000, idle: 1000 } })
    await fixture.execute("monitor_start", { command: "echo exit", label: "exit watcher" })
    const process = fixture.processes.spawned[0]!
    const firstTimer = fixture.scheduler.nextTimer()
    process.stdoutController.enqueue(new TextEncoder().encode("stream line\n"))
    await withTimeout(firstTimer, "first batcher timer")
    fixture.scheduler.run(1000)
    fixture.scheduler.run(0)
    await drainMicrotasks()
    expect(fixture.sessions.syntheticCalls).toHaveLength(0)

    process.stdoutController.enqueue(new TextEncoder().encode("final line\n"))
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const output = JSON.parse(await fixture.execute("monitor_output", { monitor_id: "mon_1" })) as {
        lines: unknown[]
      }
      if (output.lines.length >= 2) break
      await Promise.resolve()
    }
    process.finish({ code: 0, signal: null })
    await waitForActiveDelay(fixture.scheduler, 0)
    fixture.scheduler.run(0)
    await drainMicrotasks()
    expect(fixture.sessions.syntheticCalls).toHaveLength(0)

    for (let index = 0; index < 59; index += 1) {
      fixture.scheduler.run(1000)
      await drainMicrotasks()
    }
    expect(fixture.sessions.syntheticCalls).toHaveLength(0)
    fixture.scheduler.run(1000)
    await drainMicrotasks()
    expect(fixture.sessions.syntheticCalls.map((call) => call.metadata?.batchSeq)).toEqual([2])
    expect(fixture.sessions.syntheticCalls[0]?.text).toContain("Status: exited (code=0)")
    expect(fixture.sessions.syntheticCalls[0]?.text).toContain("final line")

    await fixture.sessions.dispatch("experimental.idle", { sessionID: "ses_primary", background: [] })
    expect(fixture.sessions.syntheticCalls.map((call) => call.metadata?.batchSeq)).toEqual([2, 1])
    expect(fixture.sessions.syntheticCalls[1]?.text).toContain("stream line")
  })

  test("closes deferred delivery and clears timers when the parent session is deleted while active", async () => {
    const fixture = await createFixture()
    fixture.sessions.sessions.set("ses_primary", { id: "ses_primary", time: { busy: 2000, idle: 1000 } })
    await fixture.execute("monitor_start", { command: "echo delete-active", label: "deletable active" })
    const process = fixture.processes.spawned[0]!
    const batchTimer = fixture.scheduler.nextTimer()
    process.stdoutController.enqueue(new TextEncoder().encode("queued active line\n"))
    await withTimeout(batchTimer, "batcher timer")
    fixture.scheduler.run(1000)
    fixture.scheduler.run(0)
    await drainMicrotasks()
    expect(fixture.sessions.syntheticCalls).toHaveLength(0)

    await fixture.events.emitAndWait({ type: "session.deleted", data: { sessionID: "ses_primary" } })
    expect(process.kills).toContain("SIGTERM")
    expect(fixture.scheduler.activeCount()).toBe(0)
    fixture.scheduler.run(1000)
    await drainMicrotasks()
    expect(fixture.sessions.syntheticCalls).toHaveLength(0)
  })

  test("rolls back manager and status hook when the idle flush hook fails to register", async () => {
    const events = createEventHost()
    const processes = createFakeProcessHost()
    const tools = createToolHookTestHost()
    const sessions = createSessionHost()
    const failure = new Error("monitor idle hook registration failed")
    const hook: Plugin.Context["session"]["hook"] = async (name, handler) => {
      if (name === "experimental.idle") throw failure
      return sessions.session.hook(name, handler)
    }
    const ctx = unsafeTestValue<Plugin.Context>({
      location: { directory: "/repo" },
      tool: tools.tool,
      session: { ...sessions.session, hook },
      event: events.event,
    })

    const setup = registerMonitorTools(ctx, createConfig(), {
      spawnMonitoredProcess: processes.spawnMonitoredProcess,
      registerManagerForCleanup: () => {},
      unregisterManagerForCleanup: () => {},
      log: () => {},
    })

    await expect(setup).rejects.toBe(failure)
    expect(events.listenerCount()).toBe(0)
    expect(tools.snapshot().size).toBe(0)
    expect(sessions.hookCalls).toEqual(["context"])
    expect(sessions.hookDisposals).toEqual(["context"])
  })
})
