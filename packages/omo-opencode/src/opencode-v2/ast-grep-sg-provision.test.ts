import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SgProvisionOptions, SgResolverOptions } from "@oh-my-opencode/utils"
import type { Plugin } from "@opencode/plugin"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import {
  clearAstGrepSgProvisionTargetsForTesting,
  registerAstGrepSgProvision,
  type AstGrepSgProvisionDeps,
} from "./ast-grep-sg-provision"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

const TARGET_DIR = join("/home/test", ".omo", "runtime", "ast-grep", "linux-x64")
const FINISHED = "[ast-grep-sg-provision] Provisioning finished"
const FAILED = "[ast-grep-sg-provision] Provisioning failed"
const HANDLER_FAILED = "[ast-grep-sg-provision] Event handler failed"
const WATCHER_STOPPED = "[ast-grep-sg-provision] Event watcher stopped"

function createEventHost() {
  return createEventBusTestHost()
}

function sessionCreatedSubscriberCount(events: ReturnType<typeof createEventHost>): number {
  return events.subscriberTypes().filter((types) => types.length === 1 && types[0] === "session.created").length
}

function config(overrides: { disabled_hooks?: string[] } = {}): OhMyOpenCodeConfig {
  return unsafeTestValue<OhMyOpenCodeConfig>({ ...overrides })
}

type Scheduled = () => Promise<void>

function createProvisionDeps(
  events: string[],
  options: { overrides?: Partial<AstGrepSgProvisionDeps>; schedule?: boolean } = {},
) {
  const scheduled: Scheduled[] = []
  const cancelled: number[] = []
  const provisionOptions: SgProvisionOptions[] = []
  const resolverOptions: SgResolverOptions[] = []
  const logs: Array<{ message: string; data?: Record<string, unknown> }> = []
  const deps: Partial<AstGrepSgProvisionDeps> = {
    arch: "x64",
    platform: "linux",
    homeDir: () => "/home/test",
    findSgBinary: (resolverOptionsInput) => {
      resolverOptions.push(resolverOptionsInput)
      events.push(`find:${resolverOptionsInput.runtimeDir}`)
      return null
    },
    log: (message, data) => {
      logs.push({ message, data })
      events.push(`log:${message}`)
    },
    provisionSgBinary: async (provisionInput) => {
      provisionOptions.push(provisionInput)
      events.push(`provision:${provisionInput.targetDir}`)
      return join(provisionInput.targetDir, "sg")
    },
    ...options.overrides,
  }
  if (options.schedule !== false && !("schedule" in (options.overrides ?? {}))) {
    deps.schedule = (task) => {
      events.push("scheduled")
      const index = scheduled.push(task)
      return () => {
        cancelled.push(index)
        events.push(`cancelled:${index}`)
      }
    }
  }
  return { deps, scheduled, cancelled, provisionOptions, resolverOptions, logs }
}

function createFixture(
  options: {
    config?: OhMyOpenCodeConfig
    workspaceID?: string
    eventsLog?: string[]
    deps?: Parameters<typeof createProvisionDeps>[1]
  } = {},
) {
  const events = createEventHost()
  const ctx = unsafeTestValue<Pick<Plugin.Context, "location" | "event">>({
    location: { directory: "/workspace", ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    event: events.event,
  })
  const provision = createProvisionDeps(options.eventsLog ?? [], options.deps)
  return {
    events,
    ctx,
    provision,
    config: "config" in options ? options.config : config(),
  }
}

async function setup(options: Parameters<typeof createFixture>[0] = {}) {
  const fixture = createFixture(options)
  const cleanup = await registerAstGrepSgProvision(fixture.ctx, fixture.config, fixture.provision.deps)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { ...fixture, cleanup }
}

async function serverFixture(options: { experimentalV2?: boolean; config?: unknown; workspaceID?: string } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "omo-v2-ast-grep-provision-"))
  const project = join(parent, "project")
  mkdirSync(join(project, ".omo"), { recursive: true })
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }))
  writeFileSync(join(project, ".omo", "omo.json"), JSON.stringify({ "[opencode]": options.config ?? {} }))
  const tools = createToolHookTestHost()
  const events = createEventHost()
  const sessions = createSessionHookTestHost()
  const experimentalV2 = "experimentalV2" in options ? options.experimentalV2 : true
  const context = unsafeTestValue<Plugin.Context>({
    app: { version: "2.5.1" },
    options: experimentalV2 === undefined ? {} : { experimentalV2 },
    location: { directory: project, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: sessions.session,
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
    event: events.event,
  })
  const cleanup = await opencodeV2Server.setup(context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { cleanup, events }
}

describe("OpenCode 2 preview ast-grep sg provision", () => {
  beforeEach(() => {
    clearAstGrepSgProvisionTargetsForTesting()
  })

  afterEach(() => {
    clearAstGrepSgProvisionTargetsForTesting()
  })

  test.each([
    { label: "missing config", value: undefined as OhMyOpenCodeConfig | undefined, active: false },
    {
      label: "disabled hook",
      value: config({ disabled_hooks: ["ast-grep-sg-provision"] }),
      active: false,
    },
    {
      label: "differently cased disabled hook name",
      value: config({ disabled_hooks: ["AST-GREP-SG-PROVISION"] }),
      active: true,
    },
    { label: "valid config", value: config(), active: true },
  ])(
    "#given $label #when registered #then registration follows the gate and cleanup is idempotent",
    async ({ value, active }) => {
      // given
      const fixture = createFixture({ config: value })

      // when
      const cleanup = await registerAstGrepSgProvision(fixture.ctx, value, fixture.provision.deps)

      // then
      expect(Boolean(cleanup)).toBe(active)
      expect(fixture.events.subscriberCount()).toBe(active ? 1 : 0)
      if (active) expect(fixture.events.requestedTypes).toEqual([["session.created"]])
      await cleanup?.()
      await cleanup?.()
      expect(fixture.events.subscriberCount()).toBe(0)
    },
  )

  test("#given a non-local workspace #when registered #then no subscription or provisioning is scheduled", async () => {
    // given
    const fixture = createFixture({ workspaceID: "wrk_remote" })

    // when
    const cleanup = await registerAstGrepSgProvision(fixture.ctx, fixture.config, fixture.provision.deps)

    // then
    expect(cleanup).toBeUndefined()
    expect(fixture.events.subscriberCount()).toBe(0)
    expect(fixture.provision.scheduled).toHaveLength(0)
  })

  test("#given missing sg #when session.created fires #then provisioning is scheduled once for the runtime dir and logs success", async () => {
    // given
    const eventsLog: string[] = []
    const host = await setup({ eventsLog })
    const targetDir = TARGET_DIR

    // when
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_1" } })

    // then
    expect(host.events.requestedTypes).toEqual([["session.created"]])
    expect(host.provision.resolverOptions).toEqual([{ runtimeDir: targetDir }])
    expect(host.provision.scheduled).toHaveLength(1)
    expect(eventsLog).toEqual([`find:${targetDir}`, "scheduled"])
    await host.provision.scheduled[0]?.()
    expect(host.provision.provisionOptions).toHaveLength(1)
    expect(host.provision.provisionOptions[0]).toMatchObject({
      arch: "x64",
      platform: "linux",
      targetDir,
    })
    expect(host.provision.provisionOptions[0]?.signal).toBeInstanceOf(AbortSignal)
    expect(host.provision.logs).toEqual([
      {
        message: FINISHED,
        data: { binaryPath: join(targetDir, "sg"), targetDir },
      },
    ])
    expect(eventsLog).toContain(`log:${FINISHED}`)

    // when: a second session.created and an unrelated event arrive
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_2" } })
    await host.events.emit({ type: "session.updated", data: { sessionID: "ses_2" } })

    // then: target provisioning is deduped and unrelated events are not observed
    expect(host.provision.scheduled).toHaveLength(1)
    expect(host.provision.resolverOptions).toHaveLength(1)
    expect(host.provision.provisionOptions).toHaveLength(1)
  })

  test("#given sg already resolves #when session.created fires #then no provisioning is scheduled", async () => {
    // given
    const resolverOptions: SgResolverOptions[] = []
    const host = await setup({
      deps: {
        overrides: {
          findSgBinary: (input) => {
            resolverOptions.push(input)
            return "/usr/bin/sg"
          },
        },
      },
    })

    // when
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_existing" } })

    // then
    expect(resolverOptions).toEqual([{ runtimeDir: TARGET_DIR }])
    expect(host.provision.scheduled).toHaveLength(0)
    expect(host.provision.provisionOptions).toHaveLength(0)
    expect(host.provision.logs).toHaveLength(0)
  })

  test("#given findSgBinary throws #when session.created fires #then the handler logs and a later event can retry", async () => {
    // given
    let failing = true
    const resolverOptions: SgResolverOptions[] = []
    const host = await setup({
      deps: {
        overrides: {
          findSgBinary: (input) => {
            resolverOptions.push(input)
            if (failing) throw new Error("probe exploded")
            return null
          },
        },
      },
    })

    // when
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_fail" } })

    // then: the event handler contains the error and does not mark the target provisioned
    expect(host.provision.scheduled).toHaveLength(0)
    expect(host.provision.logs).toEqual([{ message: HANDLER_FAILED, data: { error: "probe exploded" } }])
    expect(resolverOptions).toEqual([{ runtimeDir: TARGET_DIR }])

    // when: the resolver recovers
    failing = false
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_retry" } })

    // then: provisioning is scheduled on the retry
    expect(host.provision.scheduled).toHaveLength(1)
  })

  test("#given schedule throws #when session.created fires #then the handler logs and a later event retries", async () => {
    // given
    const host = await setup({
      deps: {
        schedule: false,
        overrides: {
          schedule: () => {
            throw new Error("schedule exploded")
          },
        },
      },
    })

    // when
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_1" } })
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_2" } })

    // then
    expect(host.provision.logs).toEqual([
      { message: HANDLER_FAILED, data: { error: "schedule exploded" } },
      { message: HANDLER_FAILED, data: { error: "schedule exploded" } },
    ])
    expect(host.provision.resolverOptions).toHaveLength(2)
  })

  test("#given provisioning fails #when the scheduled task runs #then failure is logged and a later event retries", async () => {
    // given
    const host = await setup({
      deps: {
        overrides: {
          provisionSgBinary: async () => {
            throw new Error("download failed")
          },
        },
      },
    })
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_1" } })
    const task = host.provision.scheduled[0]
    if (!task) throw new Error("expected scheduled task")

    // when
    await expect(task()).resolves.toBeUndefined()

    // then
    expect(host.provision.logs).toEqual([
      { message: FAILED, data: { error: "download failed", targetDir: TARGET_DIR } },
    ])
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_2" } })
    expect(host.provision.scheduled).toHaveLength(2)
  })

  test("#given provisioning fails repeatedly #when cleanup runs #then completed task cancels are not retained", async () => {
    // given
    const host = await setup({
      deps: {
        overrides: {
          provisionSgBinary: async () => {
            throw new Error("download failed")
          },
        },
      },
    })
    for (let index = 0; index < 2; index += 1) {
      await host.events.emit({ type: "session.created", data: { sessionID: `ses_${index}` } })
      const task = host.provision.scheduled[index]
      if (!task) throw new Error("expected scheduled task")
      await task()
    }

    // when
    await host.cleanup?.()

    // then
    expect(host.provision.scheduled).toHaveLength(2)
    expect(host.provision.cancelled).toEqual([])
  })

  test("#given an old in-flight provision settles after re-registration #when session.created fires #then the new target stays deduped", async () => {
    // given
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let calls = 0
    const host = await setup({
      deps: {
        overrides: {
          provisionSgBinary: async (input: SgProvisionOptions) => {
            calls += 1
            if (calls === 1) {
              started.resolve()
              await release.promise
            }
            return join(input.targetDir, "sg")
          },
        },
      },
    })
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_old" } })
    const firstTask = host.provision.scheduled[0]
    if (!firstTask) throw new Error("expected scheduled task")
    const running = firstTask()
    await started.promise

    // when
    await host.cleanup?.()
    const cleanupAgain = await registerAstGrepSgProvision(host.ctx, host.config, host.provision.deps)
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_new" } })
    expect(host.provision.scheduled).toHaveLength(2)
    release.resolve()
    await running
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_third" } })

    // then
    expect(host.provision.scheduled).toHaveLength(2)
    await cleanupAgain?.()
  })

  test("#given subscribe throws synchronously #when registered #then setup rejects without leaving state", async () => {
    // given
    const failure = new Error("subscribe failed")
    const fixture = createFixture()
    const ctx = unsafeTestValue<Pick<Plugin.Context, "location" | "event">>({
      location: { directory: "/workspace" },
      event: {
        subscribe() {
          throw failure
        },
      },
    })

    // when / then
    await expect(registerAstGrepSgProvision(ctx, fixture.config, fixture.provision.deps)).rejects.toBe(failure)
  })

  test("#given the event stream fails #when the watcher runs #then the failure is logged and cleanup still resolves", async () => {
    // given
    const logs: Array<{ message: string; data?: Record<string, unknown> }> = []
    const logged = Promise.withResolvers<void>()
    const fixture = createFixture({
      deps: {
        overrides: {
          log: (message, data) => {
            logs.push({ message, data })
            logged.resolve()
          },
        },
      },
    })
    const ctx = unsafeTestValue<Pick<Plugin.Context, "location" | "event">>({
      location: { directory: "/workspace" },
      event: {
        subscribe: () =>
          (async function* () {
            throw new Error("stream failed")
          })(),
      },
    })

    // when
    const cleanup = await registerAstGrepSgProvision(ctx, fixture.config, fixture.provision.deps)
    await logged.promise

    // then
    expect(logs).toEqual([{ message: WATCHER_STOPPED, data: { error: "Error: stream failed" } }])
    await expect(cleanup?.()).resolves.toBeUndefined()
  })

  test("#given a pending scheduled provision #when cleanup runs twice #then the timer is cancelled once and late work is skipped", async () => {
    // given
    const host = await setup()
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_1" } })
    const task = host.provision.scheduled[0]
    if (!task) throw new Error("expected scheduled task")

    // when
    await host.cleanup?.()
    await host.cleanup?.()

    // then
    expect(host.provision.cancelled).toEqual([1])
    expect(host.events.subscriberCount()).toBe(0)
    await task()
    expect(host.provision.provisionOptions).toHaveLength(0)
    expect(host.provision.logs).toHaveLength(0)
  })

  test("#given provisioning is in flight #when cleanup runs #then the abort signal stops it without a failure log", async () => {
    // given
    const started = Promise.withResolvers<void>()
    let signal: AbortSignal | undefined
    const host = await setup({
      deps: {
        overrides: {
          provisionSgBinary: (input) => {
            signal = input.signal
            return new Promise<string>((_, reject) => {
              input.signal?.addEventListener(
                "abort",
                () => {
                  reject(new Error("aborted"))
                },
                { once: true },
              )
              started.resolve()
            })
          },
        },
      },
    })
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_1" } })
    const task = host.provision.scheduled[0]
    if (!task) throw new Error("expected scheduled task")
    const running = task()
    await started.promise

    // when
    await host.cleanup?.()
    await running

    // then
    expect(signal?.aborted).toBe(true)
    expect(host.provision.logs).toHaveLength(0)

    // when - a new registration retries the aborted target
    const cleanupAgain = await registerAstGrepSgProvision(host.ctx, host.config, host.provision.deps)
    await host.events.emit({ type: "session.created", data: { sessionID: "ses_2" } })
    expect(host.provision.scheduled).toHaveLength(2)
    await cleanupAgain?.()
  })

  test("#given the default scheduler #when session.created fires and cleanup runs #then the timer is unrefed and cancelled", async () => {
    // given
    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    const handles: Array<{ callback: () => void; unrefCalls: number; cleared: boolean; unref?: () => void }> = []
    globalThis.setTimeout = ((callback: () => void) => {
      const handle = {
        callback,
        unrefCalls: 0,
        cleared: false,
        unref() {
          handle.unrefCalls += 1
        },
      }
      handles.push(handle)
      return handle
    }) as unknown as typeof setTimeout
    globalThis.clearTimeout = ((handle: unknown) => {
      if (handle && typeof handle === "object" && "cleared" in handle) {
        ;(handle as { cleared: boolean }).cleared = true
      }
    }) as unknown as typeof clearTimeout
    const host = createFixture({ deps: { schedule: false } })
    let cleanup: Plugin.Cleanup | undefined
    let scheduleHandle: (typeof handles)[number] | undefined
    try {
      cleanup = await registerAstGrepSgProvision(host.ctx, host.config, host.provision.deps)

      // when
      await host.events.emit({ type: "session.created", data: { sessionID: "ses_timer" } })
      scheduleHandle = handles.find((handle) => handle.unrefCalls > 0)
      await cleanup?.()
    } finally {
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
      await cleanup?.()
    }

    // then
    expect(scheduleHandle).toBeDefined()
    expect(scheduleHandle?.unrefCalls).toBe(1)
    expect(scheduleHandle?.cleared).toBe(true)
    expect(host.events.subscriberCount()).toBe(0)
    scheduleHandle?.callback()
    await Promise.resolve()
    expect(host.provision.provisionOptions).toHaveLength(0)
  })
})

describe("OpenCode 2 preview ast-grep sg provision server wiring", () => {
  beforeEach(() => {
    clearAstGrepSgProvisionTargetsForTesting()
  })

  afterEach(() => {
    clearAstGrepSgProvisionTargetsForTesting()
  })

  test.each([
    { label: "preview off", experimentalV2: false, config: {}, active: false },
    { label: "preview unset", experimentalV2: undefined, config: {}, active: false },
    { label: "invalid config", config: { disabled_hooks: "ast-grep-sg-provision" }, active: false },
    {
      label: "disabled hook",
      config: { disabled_hooks: ["ast-grep-sg-provision"] },
      active: false,
    },
    { label: "enabled", config: {}, active: true },
  ])(
    "#when $label #then the session.created subscription is active only for a valid local preview with the hook enabled",
    async ({ active, ...options }) => {
      // given
      const host = await serverFixture(options)

      // when / then
      expect(sessionCreatedSubscriberCount(host.events)).toBe(active ? 1 : 0)
      await host.cleanup?.()
      expect(host.events.subscriberCount()).toBe(0)
    },
  )

  test("#given a non-local workspace #when the server preview loads #then ast-grep provision stays inactive", async () => {
    // given / when
    const host = await serverFixture({ workspaceID: "wrk_remote" })

    // then
    expect(sessionCreatedSubscriberCount(host.events)).toBe(0)
  })
})
