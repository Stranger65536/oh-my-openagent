import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { MonitorRecord, OutputBatch } from "../features/monitor"
import { createMonitorOutputInjector } from "./monitor-output-injector"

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

function batch(seq: number): OutputBatch {
  return {
    monitorId: "mon_1",
    batchSeq: seq,
    stillRunning: true,
    lines: [{ stream: "stdout", seq, text: `line ${seq}` }],
  }
}

function setup(handler?: (input: Record<string, unknown>) => Promise<unknown>) {
  const scheduled: Array<{ monitorId: string; delayMs: number; operation: () => Promise<void> }> = []
  const calls: Array<Record<string, unknown>> = []
  let released = 0
  const ctx = {
    session: {
      async synthetic(input: Record<string, unknown>) {
        calls.push(input)
        return handler ? handler(input) : {}
      },
    },
  } as unknown as Pick<Plugin.Context, "session">
  const current = record()
  const injector = createMonitorOutputInjector(
    ctx,
    current,
    (monitorId, delayMs, operation) => scheduled.push({ monitorId, delayMs, operation }),
    () => { released += 1 },
  )
  return { injector, current, scheduled, calls, released: () => released }
}

describe("OpenCode 2 monitor output injector", () => {
  test("#given a delivery is in flight #when another batch queues and flushes #then both batches deliver in order", async () => {
    const gate = Promise.withResolvers<void>()
    const fixture = setup(async (input) => {
      if (fixture.calls.length === 1) await gate.promise
      return input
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
    const fixture = setup(async (input) => {
      attempt += 1
      if (attempt === 1) throw new Error("transient synthetic failure")
      return input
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
    const fixture = setup(async (input) => {
      if (fixture.calls.length === 1) await gate.promise
      return input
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
  })
})
