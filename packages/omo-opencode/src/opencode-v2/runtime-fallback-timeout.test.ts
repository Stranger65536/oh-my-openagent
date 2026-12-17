import { describe, expect, onTestFinished, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type {
  SessionModelRequest,
  SessionModelResolve,
  SessionPrompt,
  SessionRetry,
} from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { _flushForTesting, _resetLoggerForTesting, _setLoggerForTesting } from "../shared/logger"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { createModelFallbackController } from "./model-fallback-controller"
import { resolveFallbackPolicy } from "./model-fallback-policy"
import { COMPACTION_WATCHDOG_BUDGET_MS, createRuntimeFallbackCompaction } from "./runtime-fallback-compaction"
import {
  createRuntimeFallbackWatchdog,
  MAX_TRACKED_WATCHDOG_SESSIONS,
  type WatchdogClock,
  type WatchdogTimer,
} from "./runtime-fallback-watchdog"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type ResolveEvent = SessionModelResolve
type RetryEvent = SessionRetry
type RequestEvent = SessionModelRequest

const sessionID = "ses_fixture" as ResolveEvent["sessionID"]
const childID = "ses_child" as ResolveEvent["sessionID"]
const agentID = Agent.ID.make("build")
const worker = "fixture/worker"
const fallback = "fixture/fallback"
const other = "fixture/other"

function ref(value: string) {
  return Model.Ref.parse(value)
}

function catalogModel(id: string, options: { provider?: string; enabled?: boolean; variants?: string[] } = {}) {
  const base = Model.Info.default(Provider.ID.make(options.provider ?? "fixture"), Model.ID.make(id))
  return {
    ...base,
    enabled: options.enabled ?? true,
    variants: (options.variants ?? []).map((variant) => ({ id: Model.VariantID.make(variant) })),
  }
}

function resolveEvent(
  model = worker,
  overrides: { kind?: ResolveEvent["kind"]; agent?: ResolveEvent["agent"]; sessionID?: ResolveEvent["sessionID"] } = {},
): ResolveEvent {
  return {
    sessionID: overrides.sessionID ?? sessionID,
    agent: overrides.agent ?? agentID,
    kind: overrides.kind ?? "primary",
    model: ref(model),
  }
}

function requestEvent(
  model = worker,
  options: { kind?: RequestEvent["kind"]; agent?: RequestEvent["agent"]; sessionID?: RequestEvent["sessionID"] } = {},
): RequestEvent {
  return {
    sessionID: options.sessionID ?? sessionID,
    agent: options.agent ?? agentID,
    model: ref(model),
    kind: options.kind ?? "primary",
    headers: {},
  }
}

function retryEvent(
  overrides: Partial<Pick<RetryEvent, "sessionID" | "agent" | "model" | "error" | "attempt" | "decision">> = {},
): RetryEvent {
  return {
    sessionID: overrides.sessionID ?? sessionID,
    agent: overrides.agent ?? agentID,
    model: overrides.model ?? ref(worker),
    error: overrides.error ?? {
      type: "provider.internal",
      message: "Synthetic primary failure",
      status: 500,
    },
    attempt: overrides.attempt ?? 2,
    decision: overrides.decision ?? { retry: true, delay: 1000 },
  }
}

function runtimeConfig(runtime: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): OhMyOpenCodeConfig {
  return unsafeTestValue<OhMyOpenCodeConfig>({
    runtime_fallback: {
      enabled: true,
      cooldown_seconds: 0,
      restore_primary_after_cooldown: false,
      ...runtime,
    },
    agents: { build: { model: worker, fallback_models: [fallback] } },
    ...extra,
  })
}

type FakeTimerEntry = {
  timer: { id: number; unrefCalls: number; cleared: boolean }
  callback: () => void
  at: number
  delay: number
}

function createFakeClock() {
  let now = 0
  let nextID = 1
  const entries = new Map<number, FakeTimerEntry>()
  const clock: WatchdogClock = {
    setTimeout: (callback, delayMs) => {
      const id = nextID++
      const timer = { id, unrefCalls: 0, cleared: false }
      entries.set(id, { timer, callback, at: now + delayMs, delay: delayMs })
      return unsafeTestValue<WatchdogTimer>({
        unref: () => {
          timer.unrefCalls += 1
        },
        __id: id,
      })
    },
    clearTimeout: (timer) => {
      const id = unsafeTestValue<{ __id: number }>(timer).__id
      const entry = entries.get(id)
      if (!entry) return
      entry.timer.cleared = true
      entries.delete(id)
    },
  }
  return {
    clock,
    entries,
    advanceBy(ms: number) {
      now += ms
      const due = [...entries.entries()]
        .filter(([, entry]) => entry.at <= now)
        .sort((left, right) => left[1].at - right[1].at)
      for (const [id, entry] of due) {
        if (!entries.has(id)) continue
        entries.delete(id)
        entry.callback()
      }
    },
    delays: () => [...entries.values()].map((entry) => entry.delay),
    unrefCalls: () => [...entries.values()].map((entry) => entry.timer.unrefCalls),
    now: () => now,
  }
}

async function flushAsync() {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function createControllerHarness(
  readConfig: () => OhMyOpenCodeConfig | undefined,
  options: {
    catalog?: ReturnType<typeof catalogModel>[]
    interruptError?: Error
    session?: { parentID?: string; agent?: string }
  } = {},
) {
  const clock = createFakeClock()
  const interrupts: string[] = []
  let active = true
  const catalog = options.catalog ?? [
    catalogModel("worker"),
    catalogModel("fallback", { variants: ["high"] }),
    catalogModel("other"),
  ]
  const ctx = unsafeTestValue<Plugin.Context>({
    location: { directory: "/fixture" },
    agent: {
      async get() {
        return { data: Agent.Info.default(agentID) }
      },
    },
    model: {
      async list() {
        return { data: catalog }
      },
    },
    session: {
      async get() {
        return { agent: "build", ...(options.session ?? {}) }
      },
      async interrupt(input: { sessionID: string }) {
        interrupts.push(String(input.sessionID))
        if (options.interruptError) throw options.interruptError
        return { interrupted: true }
      },
    },
  })
  const controller = createModelFallbackController({
    ctx,
    readConfig,
    isActive: () => active,
    now: () => clock.now(),
    clock: clock.clock,
  })
  return {
    controller,
    clock,
    interrupts,
    setActive(value: boolean) {
      active = value
    },
  }
}

async function armFallback(controller: ReturnType<typeof createModelFallbackController>, sid = sessionID) {
  controller.recordRequest(requestEvent(worker, { sessionID: sid }))
  await controller.handleRetry(retryEvent({ sessionID: sid }))
  const resolved = resolveEvent(worker, { sessionID: sid })
  await controller.resolvePrimary(resolved)
  return resolved
}

function project(config: unknown) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-runtime-timeout-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function writeConfig(directory: string, config: unknown) {
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
}

function createHost(
  directory: string,
  options: {
    catalog?: ReturnType<typeof catalogModel>[]
    session?: { model?: Model.Ref; parentID?: string; agent?: string }
    preview?: boolean
    workspaceID?: string
    interruptError?: Error
    sessionParentIDs?: Record<string, string>
  } = {},
) {
  const catalog = options.catalog ?? [
    catalogModel("worker"),
    catalogModel("fallback", { variants: ["high"] }),
    catalogModel("other"),
  ]
  const session = { agent: "build", ...(options.session ?? {}) }
  const bus = createEventBusTestHost({ directory })
  const sessions = createSessionHookTestHost()
  const interrupts: string[] = []
  const ctx = unsafeTestValue<Plugin.Context>({
    app: { version: "2.5.1" },
    options: { experimentalV2: options.preview ?? true },
    location: { directory, workspaceID: options.workspaceID },
    agent: {
      async get({ agentID: requested }: { agentID: string }) {
        return { data: requested === agentID ? Agent.Info.default(agentID) : undefined }
      },
      async transform() {
        return { async dispose() {} }
      },
      async reload() {},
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
      async get({ sessionID: requested }: { sessionID: string }) {
        const parentID = options.sessionParentIDs?.[String(requested)]
        return { ...session, ...(parentID === undefined ? {} : { parentID }) }
      },
      async interrupt(input: { sessionID: string }) {
        interrupts.push(String(input.sessionID))
        if (options.interruptError) throw options.interruptError
        return { interrupted: true }
      },
    },
    tool: createToolHookTestHost().tool,
    mcp: createMcpTestHost().mcp,
    event: bus.event,
  })
  return {
    ctx,
    bus,
    sessions,
    interrupts,
    async resolve(event: ResolveEvent) {
      await sessions.dispatch("experimental.model.resolve", event)
      return event.model
    },
    async request(event: RequestEvent) {
      await sessions.dispatch("model.request", event)
    },
    async retry(event: RetryEvent) {
      await sessions.dispatch("retry", event)
    },
    async prompt(sid: ResolveEvent["sessionID"]) {
      const event: SessionPrompt = {
        sessionID: sid,
        messageID: "msg_fixture" as SessionPrompt["messageID"],
        prompt: { text: "Fixture prompt" },
        delivery: "steer",
      }
      await sessions.dispatch("prompt", event)
    },
  }
}

async function prepare(
  agentFallback: string[] | undefined,
  fallbackConfig: Record<string, unknown>,
  options: Parameters<typeof createHost>[1] = {},
) {
  const directory = project({
    ...fallbackConfig,
    agents: { build: { model: worker, ...(agentFallback ? { fallback_models: agentFallback } : {}) } },
  })
  const host = createHost(directory, options)
  const cleanup = await opencodeV2Server.setup(host.ctx)
  return { directory, host, cleanup }
}

async function armHostFallback(host: ReturnType<typeof createHost>) {
  await host.request(requestEvent(worker))
  const retry = retryEvent()
  await host.retry(retry)
  expect(retry.decision).toEqual({ retry: true, delay: 1000 })
  expect(await host.resolve(resolveEvent(worker))).toEqual(ref(fallback))
}

async function waitForInterrupts(host: ReturnType<typeof createHost>, expected: number, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (host.interrupts.length >= expected) return [...host.interrupts]
    await sleep(10)
  }
  return [...host.interrupts]
}

describe("OpenCode 2 runtime fallback watchdog primitives", () => {
  test("#given a fallback timeout #when armed #then the timer is unref'd and fires once", () => {
    // given
    const clock = createFakeClock()
    const fired: Array<[string, string]> = []
    const watchdog = createRuntimeFallbackWatchdog({
      clock: clock.clock,
      onExpire: (sid, kind) => {
        fired.push([sid, kind])
      },
    })

    // when
    expect(watchdog.arm("ses_a", "timeout", 1000)).toBe(true)

    // then
    expect(watchdog.trackedCount()).toBe(1)
    expect(watchdog.kindOf("ses_a")).toBe("timeout")
    expect(clock.unrefCalls()).toEqual([1])
    clock.advanceBy(999)
    expect(fired).toEqual([])
    clock.advanceBy(1)
    expect(fired).toEqual([["ses_a", "timeout"]])
    expect(watchdog.trackedCount()).toBe(0)
  })

  test("#given a disabled or invalid timeout #when armed #then nothing is scheduled", () => {
    const clock = createFakeClock()
    const watchdog = createRuntimeFallbackWatchdog({ clock: clock.clock, onExpire: () => {} })
    for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(watchdog.arm("ses_a", "timeout", value)).toBe(false)
    }
    expect(watchdog.trackedCount()).toBe(0)
    expect(clock.entries.size).toBe(0)
  })

  test("#given an armed watchdog #when cancelled or re-armed #then the old timer cannot fire", () => {
    const clock = createFakeClock()
    const fired: Array<[string, string]> = []
    const watchdog = createRuntimeFallbackWatchdog({
      clock: clock.clock,
      onExpire: (sid, kind) => {
        fired.push([sid, kind])
      },
    })
    watchdog.arm("ses_a", "timeout", 100)
    expect(watchdog.cancel("ses_a")).toBe("timeout")
    expect(watchdog.cancel("ses_a")).toBeUndefined()
    watchdog.arm("ses_b", "timeout", 100)
    watchdog.arm("ses_b", "first-prompt", 200)
    expect(watchdog.trackedCount()).toBe(1)
    clock.advanceBy(100)
    expect(fired).toEqual([])
    clock.advanceBy(100)
    expect(fired).toEqual([["ses_b", "first-prompt"]])
    expect(clock.entries.size).toBe(0)
  })

  test("#given more sessions than the cap #when armed #then the oldest timer is evicted and cleared", () => {
    const clock = createFakeClock()
    const watchdog = createRuntimeFallbackWatchdog({ clock: clock.clock, onExpire: () => {} })
    for (let index = 0; index < MAX_TRACKED_WATCHDOG_SESSIONS + 4; index++) {
      watchdog.arm(`ses_${index}`, "timeout", 1000)
    }
    expect(watchdog.trackedCount()).toBe(MAX_TRACKED_WATCHDOG_SESSIONS)
    expect(watchdog.kindOf("ses_0")).toBeUndefined()
    expect(watchdog.kindOf(`ses_${MAX_TRACKED_WATCHDOG_SESSIONS + 3}`)).toBe("timeout")
    expect(clock.entries.size).toBe(MAX_TRACKED_WATCHDOG_SESSIONS)
  })

  test("#given clear is called twice #when armed afterward #then cleanup is idempotent and ignores new arms", () => {
    const clock = createFakeClock()
    const fired: string[] = []
    const watchdog = createRuntimeFallbackWatchdog({
      clock: clock.clock,
      onExpire: (sid) => {
        fired.push(sid)
      },
    })
    watchdog.arm("ses_a", "timeout", 10)
    watchdog.clear()
    watchdog.clear()
    expect(watchdog.trackedCount()).toBe(0)
    expect(clock.entries.size).toBe(0)
    expect(watchdog.arm("ses_b", "timeout", 10)).toBe(false)
    clock.advanceBy(100)
    expect(fired).toEqual([])
  })

  test("#given an expiry handler that rejects #when the timer fires #then the error is reported", async () => {
    const clock = createFakeClock()
    const errors: string[] = []
    const watchdog = createRuntimeFallbackWatchdog({
      clock: clock.clock,
      onExpire: async () => {
        throw new Error("expiry failure")
      },
      onError: (sid, kind, error) => {
        errors.push(`${sid}:${kind}:${error instanceof Error ? error.message : String(error)}`)
      },
    })
    watchdog.arm("ses_a", "timeout", 10)
    clock.advanceBy(10)
    await flushAsync()
    expect(errors).toEqual(["ses_a:timeout:expiry failure"])
  })

  test("#given more in-flight compactions than the tracking cap #when started #then the oldest compaction is evicted", () => {
    const armedDelays: number[] = []
    const tracker = createRuntimeFallbackCompaction({
      now: () => 0,
      kindOf: () => "timeout",
      armTimeout: (_sessionID, delayMs) => {
        armedDelays.push(delayMs)
        return true
      },
      cancel: () => {},
      windowOf: () => ({ timeoutMs: 1000, timeoutSeconds: 1 }),
      maxTrackedSessions: 2,
    })

    tracker.handleStarted("ses_a", "start")
    tracker.handleStarted("ses_b", "start")
    tracker.handleStarted("ses_c", "start")

    expect(COMPACTION_WATCHDOG_BUDGET_MS).toBe(600_000)
    expect(tracker.trackedCount()).toBe(2)
    expect(armedDelays).toEqual([1000, 1000, 1000])
    expect(tracker.handleExpiry("ses_a", 1)).toBeUndefined()
    tracker.clear()
    expect(tracker.trackedCount()).toBe(0)
  })
})

describe("OpenCode 2 runtime fallback timeout watchdog policy and lifecycle", () => {
  test("#given runtime fallback #when parsed #then timeout defaults and overrides match V1", () => {
    expect(resolveFallbackPolicy({ runtime_fallback: true })).toEqual({
      mode: "runtime",
      retryOnErrors: [429, 500, 502, 503, 504],
      maxFallbackAttempts: 3,
      cooldownSeconds: 60,
      restorePrimaryAfterCooldown: false,
      timeoutSeconds: 30,
      firstPromptTimeoutSeconds: 300,
    })
    expect(
      resolveFallbackPolicy({
        runtime_fallback: { enabled: true, timeout_seconds: 0, first_prompt_timeout_seconds: 5 },
      }),
    ).toMatchObject({
      mode: "runtime",
      timeoutSeconds: 0,
      firstPromptTimeoutSeconds: 5,
    })
  })

  test("#given an accepted fallback retry #when timeout_seconds elapses #then interrupt runs once and state resets to primary", async () => {
    // given
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }))
    const resolved = await armFallback(harness.controller)
    expect(resolved.model).toEqual(ref(fallback))
    expect(harness.clock.delays()).toEqual([1000])
    expect(harness.interrupts).toEqual([])

    // when
    harness.clock.advanceBy(1000)
    await flushAsync()

    // then
    expect(harness.interrupts).toEqual([sessionID])
    const after = resolveEvent(worker)
    await harness.controller.resolvePrimary(after)
    expect(after.model).toEqual(ref(worker))
    harness.clock.advanceBy(10_000)
    await flushAsync()
    expect(harness.interrupts).toEqual([sessionID])
  })

  test("#given an interrupt failure #when the timeout fires #then state still resets and the error does not escape", async () => {
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }), {
      interruptError: new Error("host refused interrupt"),
    })
    await armFallback(harness.controller)
    harness.clock.advanceBy(1000)
    await flushAsync()
    expect(harness.interrupts).toEqual([sessionID])
    const after = resolveEvent(worker)
    await harness.controller.resolvePrimary(after)
    expect(after.model).toEqual(ref(worker))
  })

  test("#given a normal primary turn #when timeout_seconds is enabled #then no watchdog is armed", async () => {
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }))
    const resolved = resolveEvent(worker)
    await harness.controller.resolvePrimary(resolved)
    expect(resolved.model).toEqual(ref(worker))
    expect(harness.clock.entries.size).toBe(0)
    harness.clock.advanceBy(5000)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
  })

  test.each([
    ["timeout_seconds 0", runtimeConfig({ timeout_seconds: 0 })],
    ["first_prompt_timeout_seconds only", runtimeConfig({ timeout_seconds: 0, first_prompt_timeout_seconds: 1 })],
    [
      "model_fallback mode",
      unsafeTestValue<OhMyOpenCodeConfig>({
        model_fallback: true,
        agents: { build: { model: worker, fallback_models: [fallback] } },
      }),
    ],
  ])("#given %s #when a fallback retry is accepted #then no timeout watchdog is armed", async (_, config) => {
    const harness = createControllerHarness(() => config)
    await armFallback(harness.controller)
    expect(harness.clock.entries.size).toBe(0)
    harness.clock.advanceBy(5000)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
  })

  test.each([
    [
      "execution succeeded",
      (controller: ReturnType<typeof createModelFallbackController>) =>
        controller.handleLifecycle("session.execution.succeeded", sessionID),
    ],
    [
      "execution failed",
      (controller: ReturnType<typeof createModelFallbackController>) =>
        controller.handleLifecycle("session.execution.failed", sessionID),
    ],
    [
      "execution interrupted",
      (controller: ReturnType<typeof createModelFallbackController>) =>
        controller.handleLifecycle("session.execution.interrupted", sessionID),
    ],
    [
      "inbox delivered",
      (controller: ReturnType<typeof createModelFallbackController>) =>
        controller.handleLifecycle("session.inbox.delivered", sessionID),
    ],
    [
      "model selected",
      (controller: ReturnType<typeof createModelFallbackController>) =>
        controller.handleLifecycle("session.model.selected", sessionID),
    ],
    [
      "session deleted",
      (controller: ReturnType<typeof createModelFallbackController>) =>
        controller.handleLifecycle("session.deleted", sessionID),
    ],
  ])("#given an armed fallback timeout #when %s arrives #then the timer is cancelled", async (_, cancel) => {
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }))
    await armFallback(harness.controller)
    expect(harness.clock.entries.size).toBe(1)
    cancel(harness.controller)
    expect(harness.clock.entries.size).toBe(0)
    harness.clock.advanceBy(5000)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
  })

  test("#given an armed fallback timeout #when assistant progress arrives #then the inactivity timer is re-armed and fires only after a stall", async () => {
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }))
    await armFallback(harness.controller)
    harness.clock.advanceBy(600)

    harness.controller.handleProgress(sessionID)

    expect(harness.clock.entries.size).toBe(1)
    expect(harness.clock.delays()).toEqual([1000])
    harness.clock.advanceBy(600)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
    harness.clock.advanceBy(400)
    await flushAsync()
    expect(harness.interrupts).toEqual([sessionID])
  })

  test("#given an armed fallback timeout #when repeated progress deltas arrive #then config is not reread per event", async () => {
    let reads = 0
    const config = runtimeConfig({ timeout_seconds: 1 })
    const harness = createControllerHarness(() => {
      reads += 1
      return config
    })
    await armFallback(harness.controller)
    const readsAfterArm = reads

    for (let index = 0; index < 100; index++) {
      harness.controller.handleProgress(sessionID, "session.text.delta")
    }

    expect(reads).toBe(readsAfterArm)
    expect(harness.clock.entries.size).toBe(1)
    expect(harness.clock.delays()).toEqual([1000])
  })

  test("#given an armed fallback timeout #when session.compaction.started arrives #then expiry defers without interrupting during compaction", async () => {
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }))
    await armFallback(harness.controller)
    harness.clock.advanceBy(300)

    harness.controller.handleProgress(sessionID, "session.compaction.started")

    expect(harness.clock.delays()).toEqual([1000])
    harness.clock.advanceBy(1000)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
    expect(harness.clock.entries.size).toBe(1)
  })

  test("#given an accepted fallback and armed timeout #when model.selected repeats the current fallback #then state and timer are kept", async () => {
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }))
    await armFallback(harness.controller)
    expect(harness.clock.entries.size).toBe(1)

    harness.controller.handleLifecycle("session.model.selected", sessionID, { providerID: "fixture", id: "fallback" })

    expect(harness.clock.entries.size).toBe(1)
    const kept = resolveEvent(worker)
    await harness.controller.resolvePrimary(kept)
    expect(kept.model).toEqual(ref(fallback))

    harness.controller.handleLifecycle("session.model.selected", sessionID, { providerID: "fixture", id: "other" })
    expect(harness.clock.entries.size).toBe(0)
    const after = resolveEvent(worker)
    await harness.controller.resolvePrimary(after)
    expect(after.model).toEqual(ref(worker))
  })

  test("#given a proactive configured fallback #when compaction ends and model.selected repeats the fallback #then the timer is kept and still interrupts", async () => {
    const config = unsafeTestValue<OhMyOpenCodeConfig>({
      runtime_fallback: { enabled: true, timeout_seconds: 1 },
      agents: { build: { model: "fixture/worker", fallback_models: [fallback] } },
    })
    const harness = createControllerHarness(() => config, {
      catalog: [catalogModel("fallback"), catalogModel("other")],
    })
    const resolved = resolveEvent(worker)
    await harness.controller.resolvePrimary(resolved)
    expect(resolved.model).toEqual(ref(fallback))
    expect(harness.clock.entries.size).toBe(1)

    harness.controller.handleProgress(sessionID, "session.compaction.started")
    harness.controller.handleProgress(sessionID, "session.compaction.ended")
    harness.controller.handleLifecycle("session.model.selected", sessionID, { providerID: "fixture", id: "fallback" })

    expect(harness.clock.entries.size).toBe(1)
    expect(harness.clock.delays()).toEqual([1000])
    harness.clock.advanceBy(1000)
    await flushAsync()
    expect(harness.interrupts).toEqual([sessionID])
  })

  test.each(["session.compaction.ended", "session.compaction.failed"])(
    "#given compaction in flight #when %s arrives #then a fresh full timeout window is armed from the end event",
    async (reason) => {
      const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }))
      await armFallback(harness.controller)
      harness.clock.advanceBy(300)
      harness.controller.handleProgress(sessionID, "session.compaction.started")
      harness.clock.advanceBy(200)

      harness.controller.handleProgress(sessionID, reason)

      expect(harness.clock.delays()).toEqual([1000])
      harness.clock.advanceBy(999)
      await flushAsync()
      expect(harness.interrupts).toEqual([])
      harness.clock.advanceBy(1)
      await flushAsync()
      expect(harness.interrupts).toEqual([sessionID])
    },
  )

  test("#given compaction in flight #when repeated started and progress events arrive #then the budget is not extended and progress rearm is capped", async () => {
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 10 }))
    await armFallback(harness.controller)
    harness.controller.handleProgress(sessionID, "session.compaction.started")

    while (harness.clock.now() < 599_000) {
      harness.clock.advanceBy(Math.min(10_000, 599_000 - harness.clock.now()))
    }
    harness.controller.handleProgress(sessionID, "session.compaction.started")
    harness.controller.handleProgress(sessionID, "session.text.delta")

    expect(harness.clock.delays()).toEqual([1000])
    harness.clock.advanceBy(999)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
    harness.clock.advanceBy(1)
    await flushAsync()
    expect(harness.interrupts).toEqual([sessionID])
  })

  test("#given compaction in flight #when compaction events repeat #then config is not reread per event", async () => {
    let reads = 0
    const config = runtimeConfig({ timeout_seconds: 1 })
    const harness = createControllerHarness(() => {
      reads += 1
      return config
    })
    await armFallback(harness.controller)
    const readsAfterArm = reads

    harness.controller.handleProgress(sessionID, "session.compaction.started")
    harness.controller.handleProgress(sessionID, "session.compaction.ended")
    harness.controller.handleProgress(sessionID, "session.compaction.failed")

    expect(reads).toBe(readsAfterArm)
  })

  test("#given compaction remains in flight #when the 600 second budget expires #then it interrupts once, resets state, clears session and logs", async () => {
    const logFile = join(tmpdir(), `omo-v2-compaction-budget-${process.pid}-${Date.now()}.log`)
    onTestFinished(() => {
      _resetLoggerForTesting()
      rmSync(logFile, { force: true })
    })
    _setLoggerForTesting({ filePath: logFile })
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 10 }))
    await armFallback(harness.controller)
    harness.controller.handleProgress(sessionID, "session.compaction.started")
    expect(harness.clock.delays()).toEqual([10_000])

    while (harness.clock.now() < COMPACTION_WATCHDOG_BUDGET_MS - 10_000) harness.clock.advanceBy(10_000)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
    harness.clock.advanceBy(9_999)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
    harness.clock.advanceBy(1)
    await flushAsync()

    expect(harness.interrupts).toEqual([sessionID])
    expect(harness.clock.entries.size).toBe(0)
    harness.controller.handleProgress(sessionID, "session.compaction.ended")
    expect(harness.clock.entries.size).toBe(0)
    harness.clock.advanceBy(10_000)
    await flushAsync()
    expect(harness.interrupts).toEqual([sessionID])
    expect(harness.controller.fallbackStates.get(sessionID)?.current).toEqual({ providerID: "fixture", id: "worker" })
    _flushForTesting()
    expect(existsSync(logFile)).toBe(true)
    const lines = readFileSync(logFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.includes("[opencode-v2] runtime fallback watchdog"))
    const payloads = lines.map((line) => JSON.parse(line.slice(line.indexOf("{"))))
    expect(
      payloads.some(
        (row) => row.sessionID === sessionID && row.kind === "timeout" && row.reason === "compaction-in-flight",
      ),
    ).toBe(true)
    expect(
      payloads.some(
        (row) =>
          row.sessionID === sessionID && row.kind === "timeout" && row.budgetMs === COMPACTION_WATCHDOG_BUDGET_MS,
      ),
    ).toBe(true)
    expect(payloads.some((row) => row.sessionID === sessionID && row.interrupted === true)).toBe(true)
  })

  test("#given deferred compaction #when the session is deleted or cleared #then compaction tracking and timer are cleaned", async () => {
    for (const action of ["deleted", "clearSession", "clear"] as const) {
      const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }))
      await armFallback(harness.controller)
      harness.controller.handleProgress(sessionID, "session.compaction.started")
      expect(harness.clock.entries.size).toBe(1)
      if (action === "deleted") harness.controller.handleLifecycle("session.deleted", sessionID)
      else if (action === "clearSession") harness.controller.clearSession(sessionID)
      else harness.controller.clear()
      expect(harness.clock.entries.size).toBe(0)
      harness.controller.handleProgress(sessionID, "session.compaction.ended")
      expect(harness.clock.entries.size).toBe(0)
      harness.clock.advanceBy(600_000)
      await flushAsync()
      expect(harness.interrupts).toEqual([])
    }
  })

  test("#given a child prompt with no configured fallback model #when first_prompt_timeout_seconds elapses #then no watchdog arms or interrupts", async () => {
    const config = unsafeTestValue<OhMyOpenCodeConfig>({
      runtime_fallback: { enabled: true, timeout_seconds: 0, first_prompt_timeout_seconds: 1 },
      agents: { build: { model: worker } },
    })
    const harness = createControllerHarness(() => config, { session: { parentID: sessionID, agent: "build" } })

    await harness.controller.handlePrompt(childID)

    expect(harness.clock.entries.size).toBe(0)
    harness.clock.advanceBy(1000)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
  })

  test("#given live config disables the runtime timeout #when the timer expires #then no interrupt is issued", async () => {
    const cases = [
      runtimeConfig({ enabled: false }),
      runtimeConfig({ timeout_seconds: 0 }),
      runtimeConfig({ timeout_seconds: 1 }, { disabled_hooks: ["runtime-fallback"] }),
    ]
    for (const nextConfig of cases) {
      let config = runtimeConfig({ timeout_seconds: 1 })
      const harness = createControllerHarness(() => config)
      await armFallback(harness.controller)
      config = nextConfig
      harness.clock.advanceBy(1000)
      await flushAsync()
      expect(harness.interrupts).toEqual([])
      expect(harness.clock.entries.size).toBe(0)
    }
  })

  test("#given a proactive configured fallback #when the timeout elapses #then the fallback turn is interrupted", async () => {
    const config = unsafeTestValue<OhMyOpenCodeConfig>({
      runtime_fallback: { enabled: true, timeout_seconds: 1 },
      agents: { build: { model: "fixture/worker", fallback_models: [fallback] } },
    })
    const harness = createControllerHarness(() => config, {
      catalog: [catalogModel("fallback"), catalogModel("other")],
    })
    const resolved = resolveEvent(worker)
    await harness.controller.resolvePrimary(resolved)
    expect(resolved.model).toEqual(ref(fallback))
    expect(harness.clock.delays()).toEqual([1000])
    harness.clock.advanceBy(1000)
    await flushAsync()
    expect(harness.interrupts).toEqual([sessionID])
  })

  test("#given a child session prompt #when first_prompt_timeout_seconds elapses #then the child is interrupted once", async () => {
    const harness = createControllerHarness(() =>
      runtimeConfig({ timeout_seconds: 0, first_prompt_timeout_seconds: 1 }),
    )
    harness.controller.observeSessionCreated(childID, sessionID)
    await harness.controller.handlePrompt(childID)
    expect(harness.clock.delays()).toEqual([1000])
    harness.clock.advanceBy(1000)
    await flushAsync()
    expect(harness.interrupts).toEqual([childID])
  })

  test("#given a child session identified only by session.get #when the prompt starts #then the watchdog arms", async () => {
    const harness = createControllerHarness(
      () => runtimeConfig({ timeout_seconds: 0, first_prompt_timeout_seconds: 1 }),
      { session: { parentID: sessionID } },
    )
    await harness.controller.handlePrompt(childID)
    harness.controller.handleLifecycle("session.execution.started", childID)
    harness.controller.handleLifecycle("session.inbox.delivered", childID)
    expect(harness.clock.delays()).toEqual([1000])
    harness.clock.advanceBy(1000)
    await flushAsync()
    expect(harness.interrupts).toEqual([childID])
  })

  test("#given an armed child fallback timeout #when a new prompt arrives #then the fallback timeout is kept", async () => {
    const harness = createControllerHarness(
      () => runtimeConfig({ timeout_seconds: 1, first_prompt_timeout_seconds: 5 }),
      { session: { parentID: sessionID } },
    )
    await armFallback(harness.controller, childID)
    expect(harness.clock.delays()).toEqual([1000])
    await harness.controller.handlePrompt(childID)
    expect(harness.clock.delays()).toEqual([1000])
    harness.clock.advanceBy(1000)
    await flushAsync()
    expect(harness.interrupts).toEqual([childID])
  })

  test("#given a child first-prompt watchdog #when compaction starts #then it is cancelled without compaction deferral", async () => {
    const harness = createControllerHarness(() =>
      runtimeConfig({ timeout_seconds: 0, first_prompt_timeout_seconds: 1 }),
    )
    harness.controller.observeSessionCreated(childID, sessionID)
    await harness.controller.handlePrompt(childID)
    expect(harness.clock.delays()).toEqual([1000])

    harness.controller.handleProgress(childID, "session.compaction.started")

    expect(harness.clock.entries.size).toBe(0)
    harness.clock.advanceBy(1000)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
  })

  test("#given a child first-prompt watchdog #when progress, idle, deletion, zero timeout or disabled config occurs #then it is cancelled or skipped", async () => {
    const base = () => runtimeConfig({ timeout_seconds: 0, first_prompt_timeout_seconds: 1 })

    const progress = createControllerHarness(base)
    progress.controller.observeSessionCreated(childID, sessionID)
    await progress.controller.handlePrompt(childID)
    progress.controller.handleProgress(childID)
    progress.clock.advanceBy(1000)
    await flushAsync()
    expect(progress.interrupts).toEqual([])

    const deleted = createControllerHarness(base)
    deleted.controller.observeSessionCreated(childID, sessionID)
    await deleted.controller.handlePrompt(childID)
    deleted.controller.handleLifecycle("session.deleted", childID)
    deleted.clock.advanceBy(1000)
    await flushAsync()
    expect(deleted.interrupts).toEqual([])
    await deleted.controller.handlePrompt(childID)
    expect(deleted.clock.entries.size).toBe(0)

    const parent = createControllerHarness(base)
    parent.controller.observeSessionCreated(sessionID, undefined)
    await parent.controller.handlePrompt(sessionID)
    expect(parent.clock.entries.size).toBe(0)

    const disabled = createControllerHarness(() =>
      runtimeConfig({ timeout_seconds: 0, first_prompt_timeout_seconds: 0 }),
    )
    disabled.controller.observeSessionCreated(childID, sessionID)
    await disabled.controller.handlePrompt(childID)
    expect(disabled.clock.entries.size).toBe(0)

    let liveConfig = base()
    const live = createControllerHarness(() => liveConfig)
    live.controller.observeSessionCreated(childID, sessionID)
    await live.controller.handlePrompt(childID)
    liveConfig = runtimeConfig({ enabled: false, timeout_seconds: 0, first_prompt_timeout_seconds: 1 })
    live.clock.advanceBy(1000)
    await flushAsync()
    expect(live.interrupts).toEqual([])
  })

  test("#given an armed watchdog #when the controller is cleared twice #then cleanup is idempotent", async () => {
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }))
    await armFallback(harness.controller)
    expect(harness.clock.entries.size).toBe(1)
    harness.controller.clear()
    harness.controller.clear()
    expect(harness.clock.entries.size).toBe(0)
    harness.clock.advanceBy(5000)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
  })

  test("#given an active watchdog #when the controller becomes inactive #then expiry does not interrupt", async () => {
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }))
    await armFallback(harness.controller)
    harness.setActive(false)
    harness.clock.advanceBy(1000)
    await flushAsync()
    expect(harness.interrupts).toEqual([])
  })

  test("#given the timeout expires #when logging #then structured watchdog events are recorded", async () => {
    const logFile = join(tmpdir(), `omo-v2-watchdog-${process.pid}-${Date.now()}.log`)
    onTestFinished(() => {
      _resetLoggerForTesting()
      rmSync(logFile, { force: true })
    })
    _setLoggerForTesting({ filePath: logFile })
    const harness = createControllerHarness(() => runtimeConfig({ timeout_seconds: 1 }))
    await armFallback(harness.controller)
    harness.clock.advanceBy(1000)
    await flushAsync()
    _flushForTesting()
    expect(existsSync(logFile)).toBe(true)
    const lines = readFileSync(logFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.includes("[opencode-v2] runtime fallback watchdog"))
    expect(lines.length).toBeGreaterThanOrEqual(3)
    const payloads = lines.map((line) => JSON.parse(line.slice(line.indexOf("{"))))
    expect(
      payloads.some((row) => row.sessionID === sessionID && row.kind === "timeout" && row.timeoutSeconds === 1),
    ).toBe(true)
    expect(payloads.some((row) => row.sessionID === sessionID && row.interrupted === true)).toBe(true)
  })
})

describe("OpenCode 2 runtime fallback timeout watchdog preview wiring", () => {
  test("#given preview on and a hanging fallback turn #when timeout_seconds elapses #then the public interrupt path is used", async () => {
    const { host, cleanup } = await prepare([fallback], {
      runtime_fallback: { enabled: true, cooldown_seconds: 0, timeout_seconds: 0.03 },
    })
    try {
      await armHostFallback(host)
      expect(await waitForInterrupts(host, 1)).toEqual([sessionID])
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))
    } finally {
      await cleanup?.()
    }
    expect(host.bus.listenerCount()).toBe(0)
    await cleanup?.()
  })

  test("#given an armed fallback timeout #when assistant progress arrives and the turn then stalls #then the re-armed timer interrupts", async () => {
    const { host, cleanup } = await prepare([fallback], {
      runtime_fallback: { enabled: true, cooldown_seconds: 0, timeout_seconds: 0.05 },
    })
    try {
      await armHostFallback(host)
      await host.bus.emitAndWait({ type: "session.text.delta", data: { sessionID } })
      expect(await waitForInterrupts(host, 1)).toEqual([sessionID])
    } finally {
      await cleanup?.()
    }
  })

  test("#given an armed fallback timeout #when idle arrives #then the timer is cancelled", async () => {
    const { host, cleanup } = await prepare([fallback], {
      runtime_fallback: { enabled: true, cooldown_seconds: 0, timeout_seconds: 0.03 },
    })
    try {
      await armHostFallback(host)
      await host.sessions.dispatch("experimental.idle", { sessionID, background: [] })
      await sleep(100)
      expect(host.interrupts).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("#given a compaction inbox delivery and armed fallback timeout #when compaction holds past timeout and then ends #then no interrupt occurs during compaction and a fresh window interrupts after end", async () => {
    const { host, cleanup } = await prepare([fallback], {
      runtime_fallback: { enabled: true, cooldown_seconds: 0, timeout_seconds: 0.08 },
    })
    try {
      await armHostFallback(host)
      await host.bus.emitAndWait({
        type: "session.inbox.enqueued",
        data: { sessionID, inboxID: "inbox_compaction", item: { type: "compaction" } },
      })
      await host.bus.emitAndWait({
        type: "session.inbox.delivered",
        data: { sessionID, inboxID: "inbox_compaction" },
      })
      await host.bus.emitAndWait({ type: "session.compaction.started", data: { sessionID } })
      await sleep(160)
      expect(host.interrupts).toEqual([])
      await host.bus.emitAndWait({ type: "session.compaction.ended", data: { sessionID } })
      await host.bus.emitAndWait({ type: "session.model.selected", data: { sessionID, model: ref(fallback) } })
      expect(await waitForInterrupts(host, 1)).toEqual([sessionID])
    } finally {
      await cleanup?.()
    }
  })

  test("#given an armed watchdog #when cleanup runs twice #then timers and listeners are cleared idempotently", async () => {
    const { host, cleanup } = await prepare([fallback], {
      runtime_fallback: { enabled: true, cooldown_seconds: 0, timeout_seconds: 0.03 },
    })
    await armHostFallback(host)
    await cleanup?.()
    await cleanup?.()
    expect(host.bus.listenerCount()).toBe(0)
    await sleep(100)
    expect(host.interrupts).toEqual([])
  })

  test("#given preview on and a child prompt #when first_prompt_timeout_seconds elapses #then the child is interrupted", async () => {
    const { host, cleanup } = await prepare(
      [fallback],
      {
        runtime_fallback: {
          enabled: true,
          cooldown_seconds: 0,
          timeout_seconds: 0,
          first_prompt_timeout_seconds: 0.03,
        },
      },
      { sessionParentIDs: { [childID]: sessionID } },
    )
    try {
      await host.prompt(childID)
      expect(await waitForInterrupts(host, 1)).toEqual([childID])
      await host.prompt(sessionID)
      await sleep(100)
      expect(host.interrupts).toEqual([childID])
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    {
      label: "preview off",
      preview: false,
      workspaceID: undefined,
      config: runtimeConfig({ timeout_seconds: 0.03 }),
    },
    {
      label: "disabled runtime hook",
      preview: true,
      workspaceID: undefined,
      config: runtimeConfig({ timeout_seconds: 0.03 }, { disabled_hooks: ["runtime-fallback"] }),
    },
    {
      label: "non-local workspace",
      preview: true,
      workspaceID: "wrk_fixture",
      config: runtimeConfig({ timeout_seconds: 0.03 }),
    },
    {
      label: "invalid timeout",
      preview: true,
      workspaceID: undefined,
      config: runtimeConfig({ timeout_seconds: -1 }),
    },
  ])("#given $label #when a primary failure occurs #then no watchdog interrupts the session", async (item) => {
    const directory = project({
      ...item.config,
      agents: { build: { model: worker, fallback_models: [fallback] } },
    })
    const host = createHost(directory, { preview: item.preview, workspaceID: item.workspaceID })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent(worker))
      const retry = retryEvent({ decision: { retry: false } })
      await host.retry(retry)
      expect(retry.decision).toEqual({ retry: false })
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))
      await sleep(100)
      expect(host.interrupts).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("#given live config disables the timeout before expiry #when the timer fires #then the host is not interrupted", async () => {
    const { directory, host, cleanup } = await prepare([fallback], {
      runtime_fallback: { enabled: true, cooldown_seconds: 0, timeout_seconds: 0.08 },
    })
    try {
      await armHostFallback(host)
      writeConfig(directory, {
        runtime_fallback: { enabled: true, cooldown_seconds: 0, timeout_seconds: 0 },
        agents: { build: { model: worker, fallback_models: [fallback] } },
      })
      await sleep(180)
      expect(host.interrupts).toEqual([])
    } finally {
      await cleanup?.()
    }
  })
})
