import { afterEach, beforeEach, describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Schema } from "effect"
import { tool as legacyTool } from "@opencode-ai/plugin/tool"
import { Agent, type Plugin } from "@opencode/plugin"
import {
  CallID,
  Error as ToolError,
  type Result,
  type ToolContext,
  type ToolHooks,
} from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { buildSessionReminderMessage } from "../hooks/interactive-bash-session/constants"
import { parseTmuxCommand } from "../hooks/interactive-bash-session/tmux-command-parser"
import * as spawnModule from "../shared/spawn-with-windows-hide"
import {
  BLOCKED_TMUX_SUBCOMMANDS,
  DEFAULT_TIMEOUT_MS,
  INTERACTIVE_BASH_DESCRIPTION,
  PROHIBITED_TMUX_SUBCOMMANDS,
} from "../tools/interactive-bash/constants"
import { executeInteractiveBash, interactive_bash, tokenizeCommand } from "../tools/interactive-bash/tools"
import { resetTmuxPathCacheForTesting } from "../tools/interactive-bash/tmux-path-resolver"
import { registerInteractiveBashSession } from "./interactive-bash-session"
import { INTERACTIVE_BASH_SESSION_STATE_PREFIX, MAX_TMUX_SESSIONS_PER_SESSION } from "./interactive-bash-session-state"
import { registerInteractiveBashTool } from "./interactive-bash-tool"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>
type Errored = Extract<AfterEvent, { status: "error" }>
type SessionCtx = Pick<Plugin.Context, "location" | "tool" | "event" | "storage">
type ToolCtx = Pick<Plugin.Context, "location" | "tool">

const SESSION_ID = "ses_interactive_bash"
const originalCmuxSocketPath = process.env.CMUX_SOCKET_PATH
const originalTmux = process.env.TMUX

function config(
  overrides: {
    disabled_tools?: string[]
    disabled_hooks?: string[]
    tmux?: { enabled?: boolean }
    other?: Record<string, unknown>
  } = {},
): OhMyOpenCodeConfig {
  return unsafeTestValue<OhMyOpenCodeConfig>({
    ...(overrides.disabled_tools ? { disabled_tools: overrides.disabled_tools } : {}),
    ...(overrides.disabled_hooks ? { disabled_hooks: overrides.disabled_hooks } : {}),
    ...(overrides.tmux ? { tmux: overrides.tmux } : {}),
    ...overrides.other,
  })
}

function sessionConfig(overrides: Parameters<typeof config>[0] = {}): OhMyOpenCodeConfig {
  return config({ tmux: { enabled: true }, ...overrides })
}

function createEventHost() {
  type Subscriber = {
    types?: readonly string[]
    push: (event: unknown) => Promise<void>
    close: () => void
  }
  const subscribers = new Set<Subscriber>()
  const started = Promise.withResolvers<void>()
  let startedOnce = false
  return {
    event: unsafeTestValue<Plugin.Context["event"]>({
      subscribe(options: { types?: readonly string[]; signal?: AbortSignal } = {}) {
        const queue: Array<{ event: unknown; delivered: PromiseWithResolvers<void> }> = []
        let wake: (() => void) | undefined
        let closed = false
        const finish = () => {
          if (closed) return
          closed = true
          subscribers.delete(subscriber)
          wake?.()
          wake = undefined
        }
        const subscriber: Subscriber = {
          types: options.types,
          push(event) {
            if (closed) return Promise.resolve()
            const delivered = Promise.withResolvers<void>()
            queue.push({ event, delivered })
            wake?.()
            wake = undefined
            return delivered.promise
          },
          close: finish,
        }
        subscribers.add(subscriber)
        if (!startedOnce) {
          startedOnce = true
          started.resolve()
        }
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
    }),
    started: started.promise,
    async emit(event: { type: string; data?: unknown; location?: { directory?: string; workspaceID?: string } }) {
      await started.promise
      const deliveries = [...subscribers]
        .filter((subscriber) => !subscriber.types || subscriber.types.includes(event.type))
        .map((subscriber) => subscriber.push(event))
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
    subscriberCount() {
      return subscribers.size
    },
  }
}

function createStorage() {
  const data = new Map<string, unknown>()
  const calls = {
    get: [] as string[],
    set: [] as Array<{ key: string; value: unknown }>,
    remove: [] as string[],
  }
  const failures = { get: false, set: false, remove: false }
  const storage = {
    async get(key: string) {
      calls.get.push(key)
      if (failures.get) throw new Error("storage get failed")
      return data.has(key) ? structuredClone(data.get(key)) : undefined
    },
    async set(key: string, value: Schema.Json) {
      calls.set.push({ key, value: structuredClone(value) })
      if (failures.set) throw new Error("storage set failed")
      data.set(key, structuredClone(value))
    },
    async remove(key: string) {
      calls.remove.push(key)
      if (failures.remove) throw new Error("storage remove failed")
      data.delete(key)
    },
    async scan() {
      return {
        entries: [...data.entries()].map(([key, value]) => ({ key, value: structuredClone(value) as Schema.Json })),
      }
    },
  }
  return { storage: unsafeTestValue<Plugin.Context["storage"]>(storage), data, calls, failures }
}

let callCounter = 0

function completedAfter(input: unknown, output: string, overrides: Partial<Completed> = {}): Completed {
  return {
    tool: "interactive_bash",
    input,
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID: SESSION_ID as AfterEvent["sessionID"],
    messageID: "msg_interactive_bash" as AfterEvent["messageID"],
    id: CallID.make(`call_${++callCounter}`),
    status: "completed",
    result: { content: output },
    ...overrides,
  }
}

function erroredAfter(input: unknown, overrides: Partial<Errored> = {}): Errored {
  return {
    tool: "interactive_bash",
    input,
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID: SESSION_ID as AfterEvent["sessionID"],
    messageID: "msg_interactive_bash" as AfterEvent["messageID"],
    id: CallID.make(`call_${++callCounter}`),
    status: "error",
    error: new ToolError({ message: "tool failed" }),
    ...overrides,
  }
}

function resultText(event: AfterEvent): string {
  if (event.status !== "completed") throw new Error("expected completed event")
  const { content } = event.result
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
  }
  if (typeof event.result.output === "string") return event.result.output
  throw new Error("no result text")
}

function toolContext(workspaceID?: string): ToolCtx {
  return unsafeTestValue<ToolCtx>({
    location: { directory: "/workspace", ...(workspaceID ? { workspaceID } : {}) },
    tool: createToolHookTestHost().tool,
  })
}

async function executeRegisteredTool(host: ReturnType<typeof createToolHookTestHost>, input: unknown): Promise<Result> {
  const definition = host.snapshot().get("interactive_bash")
  if (!definition) throw new Error("interactive_bash was not registered")
  return definition.execute(
    unsafeTestValue<Parameters<typeof definition.execute>[0]>(input),
    unsafeTestValue<ToolContext>({
      sessionID: SESSION_ID,
      messageID: "msg_interactive_bash",
      agent: Agent.ID.make("build"),
      id: CallID.make("call_interactive_bash"),
      signal: new AbortController().signal,
      progress: async () => {},
    }),
  )
}

function spawnResult(options: {
  stdout?: string
  stderr?: string
  exitCode?: number
  kill?: () => void
  neverExit?: boolean
}) {
  const encoder = new TextEncoder()
  const stream = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (text) controller.enqueue(encoder.encode(text))
        controller.close()
      },
    })
  return {
    exitCode: options.neverExit ? null : (options.exitCode ?? 0),
    exited: options.neverExit ? new Promise<number>(() => {}) : Promise.resolve(options.exitCode ?? 0),
    stdout: stream(options.stdout ?? ""),
    stderr: stream(options.stderr ?? ""),
    kill: options.kill ?? (() => {}),
  }
}

describe("OpenCode 2 preview interactive_bash tool", () => {
  beforeEach(() => {
    resetTmuxPathCacheForTesting()
    delete process.env.CMUX_SOCKET_PATH
    delete process.env.TMUX
  })

  afterEach(() => {
    resetTmuxPathCacheForTesting()
    if (originalCmuxSocketPath === undefined) delete process.env.CMUX_SOCKET_PATH
    else process.env.CMUX_SOCKET_PATH = originalCmuxSocketPath
    if (originalTmux === undefined) delete process.env.TMUX
    else process.env.TMUX = originalTmux
  })

  test("#given valid config and tmux available #when registered #then exposes the V1 description and schema then disposes", async () => {
    // given
    const tools = createToolHookTestHost()
    const ctx = unsafeTestValue<ToolCtx>({ location: { directory: "/workspace" }, tool: tools.tool })
    const calls: number[] = []
    const cleanup = await registerInteractiveBashTool(ctx, config(), {
      resolveTmuxPath: async () => {
        calls.push(1)
        return "/fixture/tmux"
      },
    })

    // when
    const definition = tools.snapshot().get("interactive_bash")

    // then
    expect(cleanup).toBeDefined()
    expect(calls).toHaveLength(1)
    expect(definition?.description).toBe(INTERACTIVE_BASH_DESCRIPTION)
    expect(definition?.description).toBe(interactive_bash.description)
    expect(definition?.options).toEqual({ codemode: false })
    const schema = z.toJSONSchema(definition!.input as z.ZodType)
    expect(schema).toEqual(z.toJSONSchema(legacyTool.schema.object(interactive_bash.args) as z.ZodType))
    expect(schema).toMatchObject({
      type: "object",
      required: ["tmux_command"],
      properties: { tmux_command: { type: "string" } },
    })
    expect(interactive_bash.args.tmux_command.description).toBe("The tmux command to execute (without 'tmux' prefix)")
    await cleanup?.()
    await cleanup?.()
    expect(tools.snapshot().has("interactive_bash")).toBe(false)
  })

  test.each([
    { label: "missing config", value: undefined, available: true, resolverCalls: 0, registered: false },
    {
      label: "disabled tool",
      value: config({ disabled_tools: ["interactive_bash"] }),
      available: true,
      resolverCalls: 0,
      registered: false,
    },
    {
      label: "disabled tool differently cased",
      value: config({ disabled_tools: ["INTERACTIVE_BASH"] }),
      available: true,
      resolverCalls: 1,
      registered: true,
    },
    { label: "unavailable tmux", value: config(), available: false, resolverCalls: 1, registered: false },
  ])(
    "#given $label #when registered #then availability and disabled_tools gate registration",
    async ({ value, available, resolverCalls, registered }) => {
      // given
      const tools = createToolHookTestHost()
      const ctx = unsafeTestValue<ToolCtx>({ location: { directory: "/workspace" }, tool: tools.tool })
      let calls = 0
      const resolve = async () => {
        calls += 1
        return available ? "/fixture/tmux" : null
      }

      // when
      const cleanup = await registerInteractiveBashTool(ctx, value, { resolveTmuxPath: resolve })

      // then
      expect(Boolean(cleanup)).toBe(registered)
      expect(calls).toBe(resolverCalls)
      expect(tools.snapshot().has("interactive_bash")).toBe(registered)
      await cleanup?.()
      expect(tools.snapshot().has("interactive_bash")).toBe(false)
    },
  )

  test("#given non-local workspace #when registered #then tmux is never probed and nothing is added", async () => {
    // given
    const tools = createToolHookTestHost()
    const ctx = toolContext("wrk_remote")
    let probes = 0

    // when
    const cleanup = await registerInteractiveBashTool(ctx, config(), {
      resolveTmuxPath: async () => {
        probes += 1
        return "/fixture/tmux"
      },
    })

    // then
    expect(cleanup).toBeUndefined()
    expect(probes).toBe(0)
    expect(tools.registeredTransforms()).toBe(0)
  })

  test("#given a bounded probe #when tmux does not answer or throws #then registration fails closed without an unhandled wait", async () => {
    // given
    const tools = createToolHookTestHost()
    const ctx = unsafeTestValue<ToolCtx>({ location: { directory: "/workspace" }, tool: tools.tool })

    // when
    const timedOut = await registerInteractiveBashTool(ctx, config(), {
      resolveTmuxPath: () => new Promise(() => {}),
      probeTimeoutMs: 15,
    })
    const threw = await registerInteractiveBashTool(ctx, config(), {
      resolveTmuxPath: async () => {
        throw new Error("probe exploded")
      },
    })

    // then
    expect(timedOut).toBeUndefined()
    expect(threw).toBeUndefined()
    expect(tools.registeredTransforms()).toBe(0)
  })

  test("#given the host rejects the tool transform #when registered #then the error propagates with no residual tool", async () => {
    // given
    const failure = new Error("transform failed")
    const ctx = unsafeTestValue<ToolCtx>({
      location: { directory: "/workspace" },
      tool: {
        transform: async () => {
          throw failure
        },
      },
    })

    // when
    const registration = registerInteractiveBashTool(ctx, config(), { resolveTmuxPath: async () => "/fixture/tmux" })

    // then
    await expect(registration).rejects.toBe(failure)
  })

  test("#given blocked, prohibited, and empty commands #when executed through V2 #then outputs match V1 exactly", async () => {
    // given
    const tools = createToolHookTestHost()
    const ctx = unsafeTestValue<ToolCtx>({ location: { directory: "/workspace" }, tool: tools.tool })
    const cleanup = await registerInteractiveBashTool(ctx, config(), { resolveTmuxPath: async () => "/fixture/tmux" })
    onTestFinished(async () => cleanup?.())

    // when / then
    for (const command of ["capture-pane -p -t omo-dev", "-L omo-socket kill-server", "save-buffer omo-buf", ""]) {
      const actual = await executeRegisteredTool(tools, { tmux_command: command })
      const expected = await executeInteractiveBash({ tmux_command: command })
      expect(actual.content).toBe(expected)
    }
    const blocked = await executeRegisteredTool(tools, { tmux_command: "capture-pane -p -t omo-dev" })
    expect(blocked.content).toContain("Error: 'capture-pane' is blocked in interactive_bash.")
    expect(blocked.content).toContain("tmux capture-pane -p -t omo-dev")
    const prohibited = await executeRegisteredTool(tools, { tmux_command: "kill-server" })
    expect(prohibited.content).toContain("Error: 'kill-server' is prohibited in interactive_bash.")
    expect(prohibited.content).toContain("NEVER EVER run tmux kill-server from interactive_bash.")
    expect(await executeRegisteredTool(tools, { tmux_command: "" })).toEqual({ content: "Error: Empty tmux command" })
    expect(BLOCKED_TMUX_SUBCOMMANDS).toContain("capture-pane")
    expect(PROHIBITED_TMUX_SUBCOMMANDS).toEqual(["kill-server"])
    expect(DEFAULT_TIMEOUT_MS).toBe(60_000)
    expect(tokenizeCommand(`send-keys -t omo-dev "hello world" Enter`)).toEqual([
      "send-keys",
      "-t",
      "omo-dev",
      "hello world",
      "Enter",
    ])
  })

  test("#given a successful tmux process #when executed through V2 #then tokenization, stdout, stderr, exit codes, and spawn errors match V1", async () => {
    // given
    const tools = createToolHookTestHost()
    const ctx = unsafeTestValue<ToolCtx>({ location: { directory: "/workspace" }, tool: tools.tool })
    const cleanup = await registerInteractiveBashTool(ctx, config(), { resolveTmuxPath: async () => "/fixture/tmux" })
    onTestFinished(async () => cleanup?.())
    const calls: Array<{ command: string[]; options: unknown }> = []
    const spy = spyOn(spawnModule, "spawnWithWindowsHide").mockImplementation((command, options) => {
      calls.push({ command: [...command], options })
      const next = calls.length
      if (next === 1) return spawnResult({ stdout: "hello\n" })
      if (next === 2) return spawnResult({ stdout: "" })
      if (next === 3) return spawnResult({ stderr: "boom\n", exitCode: 7 })
      if (next === 4) return spawnResult({ exitCode: 9 })
      throw new Error("spawn exploded")
    })
    onTestFinished(() => spy.mockRestore())

    // when / then
    expect(await executeRegisteredTool(tools, { tmux_command: `send-keys -t omo-qa "hello world" Enter` })).toEqual({
      content: "hello\n",
    })
    expect(calls[0]?.command).toEqual(["tmux", "send-keys", "-t", "omo-qa", "hello world", "Enter"])
    expect(calls[0]?.options).toEqual({ stdout: "pipe", stderr: "pipe" })
    expect(await executeRegisteredTool(tools, { tmux_command: "list-sessions" })).toEqual({ content: "(no output)" })
    expect(await executeRegisteredTool(tools, { tmux_command: "list-sessions" })).toEqual({ content: "Error: boom" })
    expect(await executeRegisteredTool(tools, { tmux_command: "list-sessions" })).toEqual({
      content: "Error: Command failed with exit code 9",
    })
    expect(await executeRegisteredTool(tools, { tmux_command: "list-sessions" })).toEqual({
      content: "Error: spawn exploded",
    })
  })

  test("#given a hanging tmux process #when the default timeout elapses #then the V1 timeout error is returned and the process is killed", async () => {
    // given
    const tools = createToolHookTestHost()
    const ctx = unsafeTestValue<ToolCtx>({ location: { directory: "/workspace" }, tool: tools.tool })
    const cleanup = await registerInteractiveBashTool(ctx, config(), { resolveTmuxPath: async () => "/fixture/tmux" })
    onTestFinished(async () => cleanup?.())
    let killed = false
    const spy = spyOn(spawnModule, "spawnWithWindowsHide").mockImplementation(() =>
      spawnResult({
        neverExit: true,
        kill: () => {
          killed = true
        },
      }),
    )
    onTestFinished(() => spy.mockRestore())
    const originalSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]) => {
      if (milliseconds === DEFAULT_TIMEOUT_MS) {
        queueMicrotask(() => callback(...args))
        return originalSetTimeout(() => {}, 0)
      }
      return originalSetTimeout(callback, milliseconds, ...args)
    }) as typeof setTimeout
    onTestFinished(() => {
      globalThis.setTimeout = originalSetTimeout
    })

    // when
    const result = await executeRegisteredTool(tools, { tmux_command: "wait-for foo" })

    // then
    expect(result).toEqual({ content: `Error: Timeout after ${DEFAULT_TIMEOUT_MS}ms` })
    expect(killed).toBe(true)
  })

  test("#given cmux compatibility environment #when executed #then commands are routed through cmux __tmux-compat", async () => {
    // given
    process.env.CMUX_SOCKET_PATH = "/tmp/cmux.sock"
    delete process.env.TMUX
    const tools = createToolHookTestHost()
    const ctx = unsafeTestValue<ToolCtx>({ location: { directory: "/workspace" }, tool: tools.tool })
    const cleanup = await registerInteractiveBashTool(ctx, config(), { resolveTmuxPath: async () => "/fixture/tmux" })
    onTestFinished(async () => cleanup?.())
    const calls: string[][] = []
    const spy = spyOn(spawnModule, "spawnWithWindowsHide").mockImplementation((command) => {
      calls.push([...command])
      return spawnResult({ stdout: "ok" })
    })
    onTestFinished(() => spy.mockRestore())

    // when
    const result = await executeRegisteredTool(tools, { tmux_command: "list-sessions" })

    // then
    expect(result).toEqual({ content: "ok" })
    expect(calls).toEqual([["cmux", "__tmux-compat", "list-sessions"]])
  })
})

function createSessionFixture(
  options: {
    config?: OhMyOpenCodeConfig
    storage?: ReturnType<typeof createStorage>
    workspaceID?: string
    tool?: ReturnType<typeof createToolHookTestHost>["tool"]
    event?: ReturnType<typeof createEventHost>
  } = {},
) {
  const tools = createToolHookTestHost()
  const events = options.event ?? createEventHost()
  const store = options.storage ?? createStorage()
  const kills: string[] = []
  const ctx = unsafeTestValue<SessionCtx>({
    location: { directory: "/workspace", ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: options.tool ?? tools.tool,
    event: events.event,
    storage: store.storage,
  })
  const deps = {
    killTmuxSession: async (sessionName: string) => {
      kills.push(sessionName)
    },
  }
  return { tools, events, store, kills, ctx, deps, config: options.config ?? sessionConfig() }
}

async function dispatchTool(
  tools: ReturnType<typeof createToolHookTestHost>,
  command: string,
  output = "(no output)",
  overrides: Partial<Completed> = {},
): Promise<string> {
  const event = completedAfter({ tmux_command: command }, output, overrides)
  await tools.dispatch("execute.after", event)
  return resultText(event)
}

describe("OpenCode 2 preview interactive-bash-session hook", () => {
  test.each([
    { label: "missing config", config: undefined, active: false },
    { label: "hook disabled", config: sessionConfig({ disabled_hooks: ["interactive-bash-session"] }), active: false },
    {
      label: "hook differently cased",
      config: sessionConfig({ disabled_hooks: ["INTERACTIVE-BASH-SESSION"] }),
      active: true,
    },
    { label: "tmux integration off", config: sessionConfig({ tmux: { enabled: false } }), active: false },
    { label: "tmux integration missing", config: config({}), active: false },
    { label: "tmux integration enabled", config: sessionConfig(), active: true },
    {
      label: "disabled tool does not disable hook",
      config: sessionConfig({ disabled_tools: ["interactive_bash"] }),
      active: true,
    },
  ])("#given $label #when registered #then the hook gate matches V1 wiring", async ({ config: value, active }) => {
    // given
    const fixture = createSessionFixture({ config: value })

    // when
    const cleanup = await registerInteractiveBashSession(fixture.ctx, value, fixture.deps)

    // then
    expect(Boolean(cleanup)).toBe(active)
    expect(fixture.tools.registered("execute.after")).toBe(active ? 1 : 0)
    await cleanup?.()
    expect(fixture.tools.registered("execute.after")).toBe(0)
  })

  test("#given a non-local workspace #when registered #then the hook is inactive", async () => {
    // given
    const fixture = createSessionFixture({ workspaceID: "wrk_remote" })

    // when
    const cleanup = await registerInteractiveBashSession(fixture.ctx, fixture.config, fixture.deps)

    // then
    expect(cleanup).toBeUndefined()
    expect(fixture.tools.registered("execute.after")).toBe(0)
  })

  test("#given successful session operations #when tracked #then reminders and persisted state match V1", async () => {
    // given
    const fixture = createSessionFixture()
    const cleanup = await registerInteractiveBashSession(fixture.ctx, fixture.config, fixture.deps)
    onTestFinished(async () => cleanup?.())
    const key = `${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`

    // when / then
    const first = await dispatchTool(fixture.tools, "new-session -d -s omo-qa")
    expect(first).toBe(`(no output)${buildSessionReminderMessage(["omo-qa"])}`)
    expect(fixture.store.data.get(key)).toEqual({
      sessionID: SESSION_ID,
      tmuxSessions: ["omo-qa"],
      updatedAt: expect.any(Number),
    })

    const second = await dispatchTool(fixture.tools, "new-session -d -s omo-two:1")
    expect(second).toBe(`(no output)${buildSessionReminderMessage(["omo-qa", "omo-two"])}`)
    expect(parseTmuxCommand("new-session -d -s omo-two:1").sessionName).toBe("omo-two")

    expect(await dispatchTool(fixture.tools, "send-keys -t omo-qa 'echo hi' Enter")).toBe("(no output)")
    expect(fixture.store.data.get(key)).toMatchObject({ tmuxSessions: ["omo-qa", "omo-two"] })

    const killed = await dispatchTool(fixture.tools, "kill-session -t omo-qa:1.2")
    expect(killed).toBe(`(no output)${buildSessionReminderMessage(["omo-two"])}`)
    expect(fixture.store.data.get(key)).toMatchObject({ tmuxSessions: ["omo-two"] })

    const lastKill = await dispatchTool(fixture.tools, "kill-session -t omo-two")
    expect(lastKill).toBe("(no output)")
    expect(fixture.store.data.get(key)).toMatchObject({ tmuxSessions: [] })

    await dispatchTool(fixture.tools, "new-session -d -s omo-a")
    await dispatchTool(fixture.tools, "new-session -d -s omo-b")
    const killedServer = await dispatchTool(fixture.tools, "kill-server")
    expect(killedServer).toBe("(no output)")
    expect(fixture.store.data.get(key)).toMatchObject({ tmuxSessions: [] })
  })

  test("#given non-omo sessions #when tracked #then only omo-* names are stored but existing reminders still append", async () => {
    // given
    const fixture = createSessionFixture()
    const cleanup = await registerInteractiveBashSession(fixture.ctx, fixture.config, fixture.deps)
    onTestFinished(async () => cleanup?.())

    // when / then
    expect(await dispatchTool(fixture.tools, "new-session -d -s user-shell")).toBe("(no output)")
    expect(fixture.store.calls.set).toHaveLength(0)
    await dispatchTool(fixture.tools, "new-session -d -s omo-qa")
    const other = await dispatchTool(fixture.tools, "new-session -d -s other")
    expect(other).toBe(`(no output)${buildSessionReminderMessage(["omo-qa"])}`)
    expect(fixture.store.data.get(`${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`)).toMatchObject({
      tmuxSessions: ["omo-qa"],
    })
  })

  test("#given error outputs, errored calls, code mode, other tools, or malformed input #when observed #then tracking is skipped", async () => {
    // given
    const fixture = createSessionFixture()
    const cleanup = await registerInteractiveBashSession(fixture.ctx, fixture.config, fixture.deps)
    onTestFinished(async () => cleanup?.())
    await dispatchTool(fixture.tools, "new-session -d -s omo-keep")

    // when / then
    const errorOutput = "Error: 'capture-pane' is blocked in interactive_bash."
    expect(await dispatchTool(fixture.tools, "kill-server", errorOutput)).toBe(errorOutput)
    expect(await dispatchTool(fixture.tools, "new-session -d -s omo-error", errorOutput)).toBe(errorOutput)
    expect(fixture.store.data.get(`${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`)).toMatchObject({
      tmuxSessions: ["omo-keep"],
    })

    await fixture.tools.dispatch("execute.after", erroredAfter({ tmux_command: "kill-server" }))
    await dispatchTool(fixture.tools, "kill-server", "(no output)", { codemode: true })
    await dispatchTool(fixture.tools, "kill-server", "(no output)", { tool: "bash" })
    await fixture.tools.dispatch("execute.after", completedAfter({ tmux_command: 42 }, "(no output)"))
    await fixture.tools.dispatch("execute.after", completedAfter(null, "(no output)"))
    expect(fixture.store.data.get(`${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`)).toMatchObject({
      tmuxSessions: ["omo-keep"],
    })
  })

  test("#given a stored state #when a second hook instance starts #then it reloads persisted sessions and ignores corrupted entries", async () => {
    // given
    const store = createStorage()
    const first = createSessionFixture({ storage: store })
    const cleanupFirst = await registerInteractiveBashSession(first.ctx, first.config, first.deps)
    await dispatchTool(first.tools, "new-session -d -s omo-persisted")
    await cleanupFirst?.()

    const second = createSessionFixture({ storage: store })
    const cleanupSecond = await registerInteractiveBashSession(second.ctx, second.config, second.deps)
    onTestFinished(async () => cleanupSecond?.())

    // when
    const reminder = await dispatchTool(second.tools, "new-session -d -s omo-next")
    await cleanupSecond?.()

    // then
    expect(reminder).toBe(`(no output)${buildSessionReminderMessage(["omo-persisted", "omo-next"])}`)

    // given corrupted and non-omo persisted state
    store.data.set(`${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`, { sessionID: SESSION_ID, tmuxSessions: 7 })
    const third = createSessionFixture({ storage: store })
    const cleanupThird = await registerInteractiveBashSession(third.ctx, third.config, third.deps)
    onTestFinished(async () => cleanupThird?.())

    // when
    const fresh = await dispatchTool(third.tools, "new-session -d -s omo-clean")

    // then
    expect(fresh).toBe(`(no output)${buildSessionReminderMessage(["omo-clean"])}`)
    await cleanupThird?.()

    // given persisted non-omo names
    store.data.set(`${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`, {
      sessionID: SESSION_ID,
      tmuxSessions: ["user-shell", "omo-ok", "omo-ok", "omo-second"],
      updatedAt: 1,
    })
    const fourth = createSessionFixture({ storage: store })
    const cleanupFourth = await registerInteractiveBashSession(fourth.ctx, fourth.config, fourth.deps)
    onTestFinished(async () => cleanupFourth?.())

    // when
    await fourth.events.emit({
      type: "session.deleted",
      data: { sessionID: SESSION_ID },
      location: { directory: "/workspace" },
    })

    // then
    expect(fourth.kills.sort()).toEqual(["omo-ok", "omo-second"])
    expect(store.data.has(`${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`)).toBe(false)
  })

  test("#given concurrent completions before hydration #when both new-session hooks finish #then both names persist and are killed on deletion", async () => {
    // given
    const store = createStorage()
    const gate = Promise.withResolvers<void>()
    const loadStarted = Promise.withResolvers<void>()
    let gets = 0
    const storage = {
      ...store.storage,
      async get(key: string) {
        gets += 1
        if (gets === 1) {
          loadStarted.resolve()
          await gate.promise
        }
        return store.storage.get(key)
      },
    }
    const fixture = createSessionFixture({
      storage: { ...store, storage: unsafeTestValue<Plugin.Context["storage"]>(storage) },
    })
    const cleanup = await registerInteractiveBashSession(fixture.ctx, fixture.config, fixture.deps)
    onTestFinished(async () => cleanup?.())
    const key = `${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`

    // when
    const first = dispatchTool(fixture.tools, "new-session -d -s omo-first")
    await loadStarted.promise
    const second = dispatchTool(fixture.tools, "new-session -d -s omo-second")
    gate.resolve()
    const [firstOutput, secondOutput] = await Promise.all([first, second])
    const stored = fixture.store.data.get(key)
    await fixture.events.emit({
      type: "session.deleted",
      data: { sessionID: SESSION_ID },
      location: { directory: "/workspace" },
    })

    // then
    expect(gets).toBe(1)
    expect(firstOutput).toBe(`(no output)${buildSessionReminderMessage(["omo-first"])}`)
    expect(secondOutput).toBe(`(no output)${buildSessionReminderMessage(["omo-first", "omo-second"])}`)
    expect(stored).toMatchObject({ tmuxSessions: ["omo-first", "omo-second"] })
    expect(fixture.kills.sort()).toEqual(["omo-first", "omo-second"])
    expect(fixture.store.data.has(key)).toBe(false)
  })

  test("#given session deletion #when a late hook tries to track a tmux session #then tombstone prevents resurrection", async () => {
    // given
    const fixture = createSessionFixture()
    const cleanup = await registerInteractiveBashSession(fixture.ctx, fixture.config, fixture.deps)
    onTestFinished(async () => cleanup?.())

    // when
    await fixture.events.emit({
      type: "session.deleted",
      data: { sessionID: SESSION_ID },
      location: { directory: "/workspace" },
    })
    const output = await dispatchTool(fixture.tools, "new-session -d -s omo-late")

    // then
    expect(output).toBe("(no output)")
    expect(fixture.kills).toEqual([])
    expect(fixture.store.data.has(`${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`)).toBe(false)
  })

  test("#given session deletion while a hook is loading state #when the load resolves #then deletion kills the tracked session and clears state", async () => {
    // given
    const store = createStorage()
    const gate = Promise.withResolvers<void>()
    const loadStarted = Promise.withResolvers<void>()
    const storage = {
      ...store.storage,
      async get(key: string) {
        loadStarted.resolve()
        await gate.promise
        return store.storage.get(key)
      },
    }
    const fixture = createSessionFixture({
      storage: { ...store, storage: unsafeTestValue<Plugin.Context["storage"]>(storage) },
    })
    const cleanup = await registerInteractiveBashSession(fixture.ctx, fixture.config, fixture.deps)
    onTestFinished(async () => cleanup?.())
    const key = `${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`

    // when
    const pending = dispatchTool(fixture.tools, "new-session -d -s omo-race")
    await loadStarted.promise
    const deletion = fixture.events.emit({
      type: "session.deleted",
      data: { sessionID: SESSION_ID },
      location: { directory: "/workspace" },
    })
    gate.resolve()
    await Promise.all([pending, deletion])

    // then
    expect(fixture.kills).toEqual(["omo-race"])
    expect(fixture.store.data.has(key)).toBe(false)
  })

  test("#given storage failures and corrupted values #when commands run #then in-memory tracking and cleanup still work", async () => {
    // given
    const store = createStorage()
    store.failures.get = true
    store.failures.set = true
    store.failures.remove = true
    const fixture = createSessionFixture({ storage: store })
    const cleanup = await registerInteractiveBashSession(fixture.ctx, fixture.config, fixture.deps)
    onTestFinished(async () => cleanup?.())

    // when
    const output = await dispatchTool(fixture.tools, "new-session -d -s omo-memory")
    await fixture.events.emit({
      type: "session.deleted",
      data: { sessionID: SESSION_ID },
      location: { directory: "/workspace" },
    })

    // then
    expect(output).toBe(`(no output)${buildSessionReminderMessage(["omo-memory"])}`)
    expect(fixture.kills).toEqual(["omo-memory"])
  })

  test("#given session deletion #when event location or session ID is missing #then cleanup is ignored", async () => {
    // given
    const fixture = createSessionFixture()
    const cleanup = await registerInteractiveBashSession(fixture.ctx, fixture.config, fixture.deps)
    onTestFinished(async () => cleanup?.())
    await dispatchTool(fixture.tools, "new-session -d -s omo-target")

    // when
    await fixture.events.emit({
      type: "session.deleted",
      data: { sessionID: SESSION_ID },
      location: { directory: "/other" },
    })
    await fixture.events.emit({
      type: "session.deleted",
      data: { sessionID: SESSION_ID },
      location: { directory: "/workspace", workspaceID: "wrk_other" },
    })
    await fixture.events.emit({
      type: "session.deleted",
      data: {},
      location: { directory: "/workspace" },
    })

    // then
    expect(fixture.events.subscriberCount()).toBe(1)
    expect(fixture.kills).toEqual([])
    expect(fixture.store.data.get(`${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`)).toMatchObject({
      tmuxSessions: ["omo-target"],
    })
  })

  test("#given more than the per-session cap #when new sessions are tracked #then the oldest names are bounded", async () => {
    // given
    const fixture = createSessionFixture()
    const cleanup = await registerInteractiveBashSession(fixture.ctx, fixture.config, fixture.deps)
    onTestFinished(async () => cleanup?.())
    const total = MAX_TMUX_SESSIONS_PER_SESSION + 2

    // when
    for (let index = 1; index <= total; index += 1) {
      await dispatchTool(fixture.tools, `new-session -d -s omo-s-${index}`)
    }

    // then
    const stored = fixture.store.data.get(`${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`) as {
      tmuxSessions: string[]
    }
    expect(stored.tmuxSessions).toHaveLength(MAX_TMUX_SESSIONS_PER_SESSION)
    expect(stored.tmuxSessions).not.toContain("omo-s-1")
    expect(stored.tmuxSessions).not.toContain("omo-s-2")
    expect(stored.tmuxSessions).toContain(`omo-s-${total}`)
  })

  test("#given active tracking #when cleanup runs twice #then hooks stop once and are idempotent", async () => {
    // given
    const fixture = createSessionFixture()
    const cleanup = await registerInteractiveBashSession(fixture.ctx, fixture.config, fixture.deps)
    if (!cleanup) throw new Error("expected cleanup")
    await dispatchTool(fixture.tools, "new-session -d -s omo-untouched")

    // when
    await cleanup()
    await cleanup()
    const output = await dispatchTool(fixture.tools, "new-session -d -s omo-after")
    await fixture.events.emit({
      type: "session.deleted",
      data: { sessionID: SESSION_ID },
      location: { directory: "/workspace" },
    })

    // then
    expect(fixture.events.subscriberCount()).toBe(0)
    expect(output).toBe("(no output)")
    expect(fixture.kills).toEqual([])
    expect(fixture.tools.registered("execute.after")).toBe(0)
    expect(fixture.store.data.get(`${INTERACTIVE_BASH_SESSION_STATE_PREFIX}${SESSION_ID}`)).toMatchObject({
      tmuxSessions: ["omo-untouched"],
    })
  })

  test("#given setup fails after the tool hook registers #when registered #then the hook is rolled back", async () => {
    // given
    const tools = createToolHookTestHost()
    const failure = new Error("event subscribe failed")
    const ctx = unsafeTestValue<SessionCtx>({
      location: { directory: "/workspace" },
      tool: tools.tool,
      event: unsafeTestValue<Plugin.Context["event"]>({
        subscribe() {
          throw failure
        },
      }),
      storage: createStorage().storage,
    })

    // when
    const registration = registerInteractiveBashSession(ctx, sessionConfig(), { killTmuxSession: async () => {} })

    // then
    await expect(registration).rejects.toBe(failure)
    expect(tools.registered("execute.after")).toBe(0)
  })

  test("#given the tool hook registration fails #when registered #then the error propagates", async () => {
    // given
    const failure = new Error("hook registration failed")
    const ctx = unsafeTestValue<SessionCtx>({
      location: { directory: "/workspace" },
      tool: {
        hook: async () => {
          throw failure
        },
      },
      event: createEventHost().event,
      storage: createStorage().storage,
    })

    // when
    const registration = registerInteractiveBashSession(ctx, sessionConfig(), { killTmuxSession: async () => {} })

    // then
    await expect(registration).rejects.toBe(failure)
  })

  test("#given cleanup disposal rejects #when cleanup runs #then it aggregates the error and stays idempotent", async () => {
    // given
    const tools = createToolHookTestHost()
    const failure = new Error("dispose failed")
    const event = createEventHost()
    const ctx = unsafeTestValue<SessionCtx>({
      location: { directory: "/workspace" },
      tool: {
        ...tools.tool,
        async hook() {
          return {
            async dispose() {
              throw failure
            },
          }
        },
      },
      event: event.event,
      storage: createStorage().storage,
    })
    const cleanup = await registerInteractiveBashSession(ctx, sessionConfig(), { killTmuxSession: async () => {} })
    if (!cleanup) throw new Error("expected cleanup")

    // when / then
    await expect(cleanup()).rejects.toBeInstanceOf(AggregateError)
    await expect(cleanup()).resolves.toBeUndefined()
  })
})

async function serverFixture(
  options: {
    experimentalV2?: boolean
    config?: unknown
    rawConfig?: string
    workspaceID?: string
  } = {},
) {
  const parent = mkdtempSync(join(tmpdir(), "omo-v2-interactive-bash-"))
  const project = join(parent, "project")
  mkdirSync(join(project, ".omo"), { recursive: true })
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }))
  const configText = options.rawConfig ?? JSON.stringify({ "[opencode]": options.config ?? {} })
  writeFileSync(join(project, ".omo", "omo.json"), configText)
  const tools = createToolHookTestHost()
  const sessions = createSessionHookTestHost()
  const events = createEventHost()
  const store = createStorage()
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
    storage: store.storage,
  })
  const cleanup = await opencodeV2Server.setup(context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { cleanup, tools, events, store, project, configText }
}

describe("OpenCode 2 preview interactive bash server wiring", () => {
  test.each([
    { label: "preview off", experimentalV2: false, config: { tmux: { enabled: true } }, active: false },
    { label: "preview unset", experimentalV2: undefined, config: { tmux: { enabled: true } }, active: false },
    {
      label: "invalid config",
      experimentalV2: true,
      config: { tmux: { enabled: true }, disabled_hooks: "interactive-bash-session" },
      active: false,
    },
    {
      label: "disabled session hook",
      experimentalV2: true,
      config: { tmux: { enabled: true }, disabled_hooks: ["interactive-bash-session"] },
      active: false,
    },
    { label: "tmux integration off", experimentalV2: true, config: { tmux: { enabled: false } }, active: false },
    { label: "enabled", experimentalV2: true, config: { tmux: { enabled: true } }, active: true },
  ])(
    "#when $label #then the session hook is active only for a valid preview with tmux integration enabled",
    async ({ active, ...options }) => {
      // given
      const host = await serverFixture(options)

      // when
      const output = await dispatchTool(host.tools, "new-session -d -s omo-server", "(no output)", {
        sessionID: "ses_server" as AfterEvent["sessionID"],
      })

      // then
      expect(output).toBe(active ? `(no output)${buildSessionReminderMessage(["omo-server"])}` : "(no output)")
      await host.cleanup?.()
      const afterCleanup = await dispatchTool(host.tools, "new-session -d -s omo-after-cleanup", "(no output)", {
        sessionID: "ses_server" as AfterEvent["sessionID"],
      })
      expect(afterCleanup).toBe("(no output)")
      expect(host.tools.registered("execute.after")).toBe(0)
    },
  )

  test("#given a non-local workspace #when the server preview loads #then interactive bash stays inactive", async () => {
    // given
    const host = await serverFixture({ workspaceID: "wrk_remote", config: { tmux: { enabled: true } } })

    // when
    const output = await dispatchTool(host.tools, "new-session -d -s omo-workspace", "(no output)", {
      sessionID: "ses_server" as AfterEvent["sessionID"],
    })

    // then
    expect(output).toBe("(no output)")
    expect(host.tools.snapshot().has("interactive_bash")).toBe(false)
  })
})
