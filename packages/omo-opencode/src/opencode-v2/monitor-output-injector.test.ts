import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { MonitorRecord, OutputBatch } from "../features/monitor"
import { createMonitorOutputInjector } from "./monitor-output-injector"

type SessionInfo = {
  id: string
  time?: { busy?: number; idle?: number }
  outcome?: string
}

type SetupOptions = {
  handler?: (input: Record<string, unknown>) => Promise<unknown>
  getInfo?: () => SessionInfo | Promise<SessionInfo> | Error
  now?: () => number
  maxActiveDeferMs?: number
  pendingRetryMs?: number
}

function record(overrides: Partial<MonitorRecord> = {}): MonitorRecord {
  return {
    id: "mon_1",
    command: "echo fixture",
    label: "fixture",
    mode: "idle",
    parentSessionId: "ses_primary",
    startedAt: new Date(0),
    status: "running",
    counters: {
      totalLines: 1,
      matchedLines: 0,
      unmatchedLines: 1,
      droppedMatched: 0,
      droppedUnmatched: 0,
      bytesDropped: 0,
      lastSequence: 1,
    },
    ...overrides,
  }
}

function batch(seq: number, stillRunning = true): OutputBatch {
  return {
    monitorId: "mon_1",
    batchSeq: seq,
    stillRunning,
    lines: [{ stream: "stdout", seq, text: `line ${seq}` }],
  }
}

function setup(options: SetupOptions = {}) {
  const scheduled: Array<{ monitorId: string; delayMs: number; operation: () => Promise<void> }> = []
  const calls: Array<Record<string, unknown>> = []
  let released = 0
  const ctx = {
    session: {
      async synthetic(input: Record<string, unknown>) {
        calls.push(input)
        return options.handler ? options.handler(input) : {}
      },
      async get() {
        const info = options.getInfo?.() ?? { id: "ses_primary" }
        if (info instanceof Error) throw info
        return await info
      },
    },
  } as unknown as Pick<Plugin.Context, "session">
  const current = record()
  const injector = createMonitorOutputInjector(
    ctx,
    current,
    (monitorId, delayMs, operation) => scheduled.push({ monitorId, delayMs, operation }),
    () => {
      released += 1
    },
    {
      ...(options.now ? { now: options.now } : {}),
      ...(options.maxActiveDeferMs === undefined ? {} : { maxActiveDeferMs: options.maxActiveDeferMs }),
      ...(options.pendingRetryMs === undefined ? {} : { pendingRetryMs: options.pendingRetryMs }),
    },
  )
  return { injector, current, scheduled, calls, released: () => released }
}

const ACTIVE: SessionInfo = { id: "ses_primary", time: { busy: 2_000, idle: 1_500 } }
const IDLE: SessionInfo = { id: "ses_primary", time: { busy: 1_500, idle: 2_000 } }
const LAST_SCHEDULED = (scheduled: Array<{ delayMs: number; operation: () => Promise<void> }>) =>
  scheduled[scheduled.length - 1]

describe("OpenCode 2 monitor output injector", () => {
  test("#given a delivery is in flight #when another batch queues and flushes #then both batches deliver in order", async () => {
    const gate = Promise.withResolvers<void>()
    const fixture = setup({
      handler: async (input) => {
        if (fixture.calls.length === 1) await gate.promise
        return input
      },
    })
    fixture.injector.queueBatch(fixture.current, batch(1))
    fixture.injector.queueBatch(fixture.current, batch(2))
    const first = fixture.injector.flushMonitor("mon_1")
    await Promise.resolve()
    const reentrant = fixture.injector.flushMonitor("mon_1")
    gate.resolve()
    await Promise.all([first, reentrant])
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([1, 2])
  })

  test("#given a transient failure with two pending batches #when the retry runs #then original batch order is preserved", async () => {
    let attempt = 0
    const fixture = setup({
      handler: async (input) => {
        attempt += 1
        if (attempt === 1) throw new Error("transient synthetic failure")
        return input
      },
    })
    fixture.injector.queueBatch(fixture.current, batch(1))
    fixture.injector.queueBatch(fixture.current, batch(2))
    await fixture.injector.flushMonitor("mon_1")
    const retry = fixture.scheduled.find(({ delayMs }) => delayMs > 0)
    expect(retry).toBeDefined()
    await retry!.operation()
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([1, 1, 2])
  })

  test("#given a terminal monitor exits during delivery #when queued output remains #then it drains and releases once", async () => {
    const gate = Promise.withResolvers<void>()
    const fixture = setup({
      handler: async (input) => {
        if (fixture.calls.length === 1) await gate.promise
        return input
      },
    })
    fixture.injector.queueBatch(fixture.current, batch(1))
    const first = fixture.injector.flushMonitor("mon_1")
    await Promise.resolve()
    fixture.current.status = "exited"
    fixture.current.exitCode = 0
    fixture.injector.queueBatch(fixture.current, batch(2))
    const reentrant = fixture.injector.flushMonitor("mon_1")
    gate.resolve()
    await Promise.all([first, reentrant])
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([1, 2])
    expect(fixture.released()).toBe(1)
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.released()).toBe(1)
  })

  test("#given an active parent session #when a streaming batch flushes #then it stays pending and schedules a deferred retry", async () => {
    let info: SessionInfo = ACTIVE
    const fixture = setup({ getInfo: () => info, pendingRetryMs: 25 })
    fixture.injector.queueBatch(fixture.current, batch(1))
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls).toHaveLength(0)
    expect(LAST_SCHEDULED(fixture.scheduled)?.delayMs).toBe(25)

    info = IDLE
    await LAST_SCHEDULED(fixture.scheduled)!.operation()
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([1])
    expect(fixture.calls[0]).toMatchObject({ sessionID: "ses_primary", delivery: "queue", resume: true })
  })

  test("#given an active parent session #when a terminal batch waits before the 60s ceiling #then it stays pending until the ceiling", async () => {
    let now = 1_000
    const fixture = setup({ getInfo: () => ACTIVE, now: () => now })
    fixture.current.status = "exited"
    fixture.current.exitCode = 0
    fixture.injector.queueBatch(fixture.current, batch(1, false))
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls).toHaveLength(0)

    now = 60_999
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls).toHaveLength(0)

    now = 61_000
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls).toHaveLength(1)
    expect(fixture.calls[0]?.metadata).toMatchObject({ monitorId: "mon_1", batchSeq: 1 })
  })

  test("#given an active parent session with streaming batches and an over-ceiling terminal batch #when flushed #then the terminal batch dispatches first and streaming remains pending", async () => {
    let now = 1_000
    let info: SessionInfo = ACTIVE
    const fixture = setup({ getInfo: () => info, now: () => now })
    const running = record({ status: "running" })
    fixture.injector.queueBatch(running, batch(1, true))
    fixture.injector.queueBatch(running, batch(2, true))
    fixture.injector.queueBatch(record({ status: "exited", exitCode: 0 }), batch(3, false))
    now = 61_000

    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([3])

    info = IDLE
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([3, 1, 2])
  })

  test("#given an active parent session #when a streaming batch ages past the ceiling #then it is never force-dispatched", async () => {
    let now = 1_000
    const fixture = setup({ getInfo: () => ACTIVE, now: () => now })
    fixture.injector.queueBatch(fixture.current, batch(1, true))
    now = 600_000
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls).toHaveLength(0)
  })

  test("#given a configurable lower active defer ceiling #when the clock reaches it #then only the terminal batch forces", async () => {
    let now = 10
    const fixture = setup({ getInfo: () => ACTIVE, now: () => now, maxActiveDeferMs: 5_000 })
    fixture.injector.queueBatch(fixture.current, batch(1, true))
    fixture.injector.queueBatch(record({ status: "failed" }), batch(2, false))
    now = 4_000
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls).toHaveLength(0)
    now = 5_010
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([2])
  })

  test("#given an idle parent session #when pending batches flush twice #then batches deliver in sequence order exactly once", async () => {
    let info: SessionInfo = ACTIVE
    const fixture = setup({ getInfo: () => info })
    fixture.injector.queueBatch(fixture.current, batch(1))
    fixture.injector.queueBatch(fixture.current, batch(2))
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls).toHaveLength(0)

    info = IDLE
    await fixture.injector.flushMonitor("mon_1")
    await fixture.injector.flushMonitor("mon_1")
    fixture.injector.queueBatch(fixture.current, batch(2))
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([1, 2])
  })

  test("#given an idle-hook flush while session.get still reports busy #when flushed with allowActive #then pending batches deliver", async () => {
    const fixture = setup({ getInfo: () => ACTIVE })
    fixture.injector.queueBatch(fixture.current, batch(1))
    await fixture.injector.flushMonitor("mon_1", { allowActive: true })
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([1])
  })

  test("#given a deferred flush awaiting session activity #when an idle allowActive flush coalesces #then the pending batch still delivers", async () => {
    const gate = Promise.withResolvers<SessionInfo>()
    const fixture = setup({ getInfo: () => gate.promise })
    fixture.injector.queueBatch(fixture.current, batch(1))
    const first = fixture.injector.flushMonitor("mon_1")
    await Promise.resolve()
    const idle = fixture.injector.flushMonitor("mon_1", { allowActive: true })
    gate.resolve(ACTIVE)
    await Promise.all([first, idle])
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([1])
  })

  test("#given a synthetic failure during forced terminal delivery #when retry runs #then original queue time and order are preserved", async () => {
    let now = 1_000
    let info: SessionInfo = ACTIVE
    let attempt = 0
    const fixture = setup({
      getInfo: () => info,
      now: () => now,
      handler: async (input) => {
        attempt += 1
        if (attempt === 1) throw new Error("transient synthetic failure")
        return input
      },
    })
    fixture.injector.queueBatch(fixture.current, batch(1))
    fixture.injector.queueBatch(record({ status: "exited", exitCode: 1 }), batch(2, false))
    now = 61_000
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls).toHaveLength(1)
    const retry = LAST_SCHEDULED(fixture.scheduled)
    expect(retry?.delayMs).toBeGreaterThan(0)
    await retry!.operation()
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([2, 2])

    info = IDLE
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls.map((call) => (call.metadata as { batchSeq: number }).batchSeq)).toEqual([2, 2, 1])
    expect(fixture.calls).toHaveLength(3)
  })

  test("#given session.get fails #when flushing #then delivery defers fail-closed", async () => {
    let fail = true
    const fixture = setup({
      getInfo: () => (fail ? new Error("session lookup failed") : IDLE),
    })
    fixture.injector.queueBatch(fixture.current, batch(1))
    await fixture.injector.flushMonitor("mon_1")
    expect(fixture.calls).toHaveLength(0)
    expect(LAST_SCHEDULED(fixture.scheduled)?.delayMs).toBeGreaterThan(0)

    fail = false
    await LAST_SCHEDULED(fixture.scheduled)!.operation()
    expect(fixture.calls).toHaveLength(1)
  })

  test("#given pending deferred batches #when the injector closes #then nothing delivers and release never runs", async () => {
    const fixture = setup({ getInfo: () => ACTIVE, pendingRetryMs: 25 })
    fixture.current.status = "exited"
    fixture.injector.queueBatch(fixture.current, batch(1, false))
    await fixture.injector.flushMonitor("mon_1")
    fixture.injector.close()
    await LAST_SCHEDULED(fixture.scheduled)!.operation()
    expect(fixture.calls).toHaveLength(0)
    expect(fixture.released()).toBe(0)
  })
})
