import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, Error as ToolError, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { REMINDER_MESSAGE } from "../hooks/task-reminder/hook"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { registerTaskReminder } from "./task-reminder"
import { createToolHookTestHost } from "./tool-hook-test-host"

type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>

const defaultSession = "session-fixture"
const filePart = Object.freeze({ type: "file", uri: "file:///fixture.png", mime: "image/png" } as const)
const TASK_TOOL_NAMES = ["task", "task_create", "task_list", "task_get", "task_update", "task_delete"] as const

type CompletedOptions = {
  agent?: string | null
  sessionID?: string
  content?: Result["content"]
  result?: Result
  codemode?: boolean
  id?: string
}

function completed(tool: string, options: CompletedOptions = {}): Completed {
  const { agent, sessionID, content, result, codemode, id } = options
  const event: Record<string, unknown> = {
    tool,
    codemode: codemode ?? false,
    sessionID: sessionID ?? defaultSession,
    messageID: "message-fixture",
    id: CallID.make(id ?? "call-fixture"),
    input: {},
    status: "completed",
    result: result ?? { content: content ?? "native output" },
  }
  if (agent !== null) event.agent = Agent.ID.make(agent ?? "Sisyphus")
  return event as unknown as Completed
}

function errored(tool: string, sessionID = defaultSession): AfterEvent {
  return {
    tool,
    codemode: false,
    agent: Agent.ID.make("Sisyphus"),
    sessionID: sessionID as AfterEvent["sessionID"],
    messageID: "message-fixture" as AfterEvent["messageID"],
    id: CallID.make("call-fixture"),
    input: {},
    status: "error",
    error: new ToolError({ message: "fixture failure" }),
  }
}

async function setup(
  config: OhMyOpenCodeConfig | undefined | null = {},
  options: { workspaceID?: string; directory?: string } = {},
) {
  const directory = options.directory ?? join(tmpdir(), "omo-v2-task-reminder-direct")
  const tools = createToolHookTestHost()
  const events = createEventBusTestHost({ directory })
  const context = {
    tool: tools.tool,
    event: { subscribe: events.subscribe },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
  } as unknown as Pick<Plugin.Context, "tool" | "event" | "location">
  const cleanup = await registerTaskReminder(context, config === null ? undefined : config)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { directory, tools, events, cleanup }
}

const originalIsolationEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
  OMO_PROFILE: process.env.OMO_PROFILE,
  OCX_PROFILE: process.env.OCX_PROFILE,
} as const

function isolateHome(directory: string): () => void {
  const home = join(directory, "home")
  mkdirSync(home, { recursive: true })
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.OPENCODE_CONFIG_DIR
  delete process.env.OMO_PROFILE
  delete process.env.OCX_PROFILE
  return () => {
    for (const name of Object.keys(originalIsolationEnv) as Array<keyof typeof originalIsolationEnv>) {
      const value = originalIsolationEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function serverFixture(options: { config?: unknown; experimentalV2?: boolean; workspaceID?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-task-reminder-server-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? { "[opencode]": {} }))
  const restoreHome = isolateHome(root)
  onTestFinished(() => {
    restoreHome()
    rmSync(root, { recursive: true, force: true })
  })
  const tools = createToolHookTestHost()
  const events = createEventBusTestHost({ directory })
  const context = {
    app: { version: "2.5.1" },
    options:
      options.experimentalV2 === undefined ? { experimentalV2: true } : { experimentalV2: options.experimentalV2 },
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
    skill: {
      async list() {
        return { data: [] }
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
  return { directory, tools, events, context }
}

async function mounted(options: Parameters<typeof serverFixture>[0] = {}) {
  const host = serverFixture(options)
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

async function fire(
  tools: ReturnType<typeof createToolHookTestHost>,
  count: number,
  sessionID = defaultSession,
  prefix = "call",
) {
  const results: unknown[] = []
  for (let index = 1; index <= count; index += 1) {
    const event = completed("bash", { sessionID, content: `${prefix}-${index}`, id: `${sessionID}-${prefix}-${index}` })
    await tools.dispatch("execute.after", event)
    results.push(event.result.content)
  }
  return results
}

describe("OpenCode 2 preview task reminder", () => {
  test("#given a session #when nine non-task tools complete #then no reminder is appended", async () => {
    const { tools } = await setup()
    const results = await fire(tools, 9)
    expect(results.every((value) => !String(value).includes("task tools haven't been used"))).toBe(true)
  })

  test("#given a session #when the tenth non-task tool completes #then the exact V1 reminder is appended and the count resets", async () => {
    const { tools } = await setup()
    const firstTen = await fire(tools, 10)
    expect(firstTen[8]).toBe("call-9")
    expect(firstTen[9]).toBe(`call-10${REMINDER_MESSAGE}`)

    const nextNine = await fire(tools, 9, defaultSession, "next")
    expect(nextNine.every((value) => !String(value).includes("task tools haven't been used"))).toBe(true)
    const twentieth = await fire(tools, 1, defaultSession, "twentieth")
    expect(twentieth[0]).toBe(`twentieth-1${REMINDER_MESSAGE}`)
  })

  test.each(TASK_TOOL_NAMES)(
    "#given a session with five non-task calls #when %s completes #then the counter resets",
    async (taskTool) => {
      const { tools } = await setup()
      await fire(tools, 5)
      const task = completed(taskTool, { id: `task-${taskTool}` })
      await tools.dispatch("execute.after", task)
      const after = await fire(tools, 9, defaultSession, "after")
      expect(after.every((value) => !String(value).includes("task tools haven't been used"))).toBe(true)
      const tenth = await fire(tools, 1, defaultSession, "tenth")
      expect(tenth[0]).toBe(`tenth-1${REMINDER_MESSAGE}`)
    },
  )

  test("#given a session with nine calls #when a mixed-case task tool completes #then the counter resets", async () => {
    const { tools } = await setup()
    await fire(tools, 9)
    await tools.dispatch("execute.after", completed("TASK_UPDATE", { id: "task-case" }))
    const after = await fire(tools, 9, defaultSession, "after-case")
    expect(after.every((value) => !String(value).includes("task tools haven't been used"))).toBe(true)
  })

  test("#given mixed-case non-task tools #when ten complete #then counting is case-insensitive", async () => {
    const { tools } = await setup()
    const results: unknown[] = []
    for (let index = 1; index <= 10; index += 1) {
      const event = completed(index % 2 === 0 ? "BASH" : "Read", {
        sessionID: "case-session",
        content: `case-${index}`,
        id: `case-${index}`,
      })
      await tools.dispatch("execute.after", event)
      results.push(event.result.content)
    }
    expect(results[9]).toBe(`case-10${REMINDER_MESSAGE}`)
  })

  test("#given two sessions #when only one reaches ten calls #then their counters stay separate", async () => {
    const { tools } = await setup()
    const first = await fire(tools, 10, "session-a", "a")
    const second = await fire(tools, 5, "session-b", "b")
    expect(first[9]).toBe(`a-10${REMINDER_MESSAGE}`)
    expect(second.every((value) => !String(value).includes("task tools haven't been used"))).toBe(true)
  })

  test("#given a session with nine calls #when session.deleted arrives #then only that session resets", async () => {
    const { tools, events } = await setup()
    await fire(tools, 9, "session-a", "a")
    await fire(tools, 9, "session-b", "b")
    await events.emitAndWait({ type: "session.deleted", data: { sessionID: "session-a" } })
    const afterA = await fire(tools, 9, "session-a", "after-a")
    const afterB = await fire(tools, 1, "session-b", "after-b")
    expect(afterA.every((value) => !String(value).includes("task tools haven't been used"))).toBe(true)
    expect(afterB[0]).toBe(`after-b-1${REMINDER_MESSAGE}`)

    await events.emitAndWait({
      type: "session.deleted",
      location: { directory: join(tmpdir(), "other-location"), workspaceID: undefined },
      data: { sessionID: "session-a" },
    })
    const mismatched = await fire(tools, 1, "session-a", "mismatch")
    expect(mismatched[0]).toBe(`mismatch-1${REMINDER_MESSAGE}`)
  })

  test("#given V2 result content forms #when the tenth call appends #then metadata, media, and structured output survive", async () => {
    const { tools } = await setup()

    const metadata = Object.freeze({ source: "fixture" })
    const output = Object.freeze({ checksum: 42 })
    const stringEvent = completed("grep", {
      sessionID: "session-string",
      result: { content: "native", metadata, output },
    })
    for (let index = 1; index <= 10; index += 1) {
      const event =
        index === 10 ? stringEvent : completed("grep", { sessionID: "session-string", content: `s-${index}` })
      await tools.dispatch("execute.after", event)
    }

    const firstText = Object.freeze({ type: "text", text: "first" } as const)
    const lastText = Object.freeze({ type: "text", text: "last" } as const)
    const partsEvent = completed("grep", {
      sessionID: "session-parts",
      result: { content: Object.freeze([filePart, firstText, lastText]), metadata },
    })
    for (let index = 1; index <= 10; index += 1) {
      const event = index === 10 ? partsEvent : completed("grep", { sessionID: "session-parts", content: `p-${index}` })
      await tools.dispatch("execute.after", event)
    }

    const trailingFileEvent = completed("grep", {
      sessionID: "session-trailing-file",
      result: { content: [firstText, filePart] },
    })
    const emptyEvent = completed("grep", { sessionID: "session-empty", content: [] })
    const outputEvent = completed("grep", { sessionID: "session-output", result: { output: "raw output" } })
    const nestedOutput = Object.freeze({ output: "nested raw", extra: 7 })
    const nestedEvent = completed("grep", {
      sessionID: "session-nested-output",
      result: { output: nestedOutput },
    })
    for (const event of [trailingFileEvent, emptyEvent, outputEvent, nestedEvent]) {
      const sessionID = String((event as unknown as { sessionID: string }).sessionID)
      for (let index = 1; index <= 9; index += 1) {
        await tools.dispatch("execute.after", completed("grep", { sessionID, content: `w-${index}` }))
      }
      await tools.dispatch("execute.after", event)
    }

    expect(stringEvent.result).toMatchObject({ content: `native${REMINDER_MESSAGE}` })
    expect(stringEvent.result.metadata).toBe(metadata)
    expect(stringEvent.result.output).toBe(output)
    expect(partsEvent.result.content).toEqual([filePart, firstText, { type: "text", text: `last${REMINDER_MESSAGE}` }])
    expect(partsEvent.result.metadata).toBe(metadata)
    expect(trailingFileEvent.result.content).toEqual([firstText, filePart, { type: "text", text: REMINDER_MESSAGE }])
    expect(emptyEvent.result.content).toEqual([{ type: "text", text: REMINDER_MESSAGE }])
    expect(outputEvent.result).toEqual({ output: `raw output${REMINDER_MESSAGE}` })
    expect(nestedEvent.result).toEqual({
      output: { output: `nested raw${REMINDER_MESSAGE}`, extra: 7 },
    })
  })

  test("#given errored, code mode, and unrecognized results #when calls complete #then results stay untouched and do not consume the threshold", async () => {
    const { tools } = await setup()
    for (let index = 1; index <= 9; index += 1) {
      await tools.dispatch("execute.after", completed("bash", { sessionID: "error-session", content: `ok-${index}` }))
    }
    for (let index = 1; index <= 10; index += 1) {
      const error = errored("bash", "error-session")
      await tools.dispatch("execute.after", error)
      expect(error.status).toBe("error")
      expect("result" in error).toBe(false)
      const codemode = completed("bash", { sessionID: "error-session", content: `code-${index}`, codemode: true })
      await tools.dispatch("execute.after", codemode)
      expect(codemode.result.content).toBe(`code-${index}`)
    }
    const unknownResult = completed("bash", {
      sessionID: "error-session",
      result: { content: 42 } as unknown as Result,
    })
    await tools.dispatch("execute.after", unknownResult)
    const tenth = completed("bash", { sessionID: "error-session", content: "tenth" })
    await tools.dispatch("execute.after", tenth)
    expect(tenth.result.content).toBe(`tenth${REMINDER_MESSAGE}`)
  })

  test("#given direct registration gates #when config is missing, disabled, or non-local #then no hook registers", async () => {
    const disabled = await setup({ disabled_hooks: ["task-reminder"] })
    expect(disabled.cleanup).toBeUndefined()
    expect(disabled.tools.registered("execute.after")).toBe(0)

    const differentlyCased = await setup({ disabled_hooks: ["TASK-REMINDER"] })
    expect(differentlyCased.cleanup).toBeDefined()
    expect(differentlyCased.tools.registered("execute.after")).toBe(1)

    const workspace = await setup({}, { workspaceID: "wrk_fixture" })
    expect(workspace.cleanup).toBeUndefined()
    expect(workspace.tools.registered("execute.after")).toBe(0)

    const missing = await setup(null)
    expect(missing.cleanup).toBeUndefined()
  })

  test("#given server-entry #when preview, disabled hook, invalid config, or workspace gates apply #then the reminder follows the gate", async () => {
    const cases = [
      { label: "preview on", options: {}, active: true },
      { label: "preview off", options: { experimentalV2: false }, active: false },
      {
        label: "hook disabled",
        options: { config: { "[opencode]": { disabled_hooks: ["task-reminder"] } } },
        active: false,
      },
      {
        label: "invalid config",
        options: { config: { "[opencode]": { disabled_hooks: "task-reminder" } } },
        active: false,
      },
      { label: "non-local workspace", options: { workspaceID: "wrk_fixture" }, active: false },
    ] as const
    for (const spec of cases) {
      const host = await mounted(spec.options)
      const results = await fire(host.tools, 10, `session-${spec.label}`)
      expect(results[9], spec.label).toBe(spec.active ? `call-10${REMINDER_MESSAGE}` : "call-10")
      await host.cleanup()
    }
  })

  test("#given the server registration #when cleanup runs #then the hook is removed and session deletion resets state", async () => {
    const host = await mounted()
    const first = await fire(host.tools, 10, "server-session", "first")
    await host.events.emitAndWait({ type: "session.deleted", data: { sessionID: "server-session" } })
    const afterDelete = await fire(host.tools, 9, "server-session", "delete")
    expect(first[9]).toBe(`first-10${REMINDER_MESSAGE}`)
    expect(afterDelete.every((value) => !String(value).includes("task tools haven't been used"))).toBe(true)

    await host.cleanup()
    const afterCleanup = completed("bash", { sessionID: "server-session", content: "after cleanup" })
    await host.tools.dispatch("execute.after", afterCleanup)
    expect(afterCleanup.result.content).toBe("after cleanup")
    expect(host.events.subscriberCount()).toBe(0)
  })

  test("#given a direct registration #when cleanup runs twice or a tool completes late #then cleanup is idempotent and late results stay untouched", async () => {
    const { tools, events, cleanup } = await setup()
    const first = await fire(tools, 10, "late-session", "late")
    expect(first[9]).toBe(`late-10${REMINDER_MESSAGE}`)

    await cleanup?.()
    await cleanup?.()
    const late = completed("bash", { sessionID: "late-session", content: "late-after" })
    await tools.dispatch("execute.after", late)
    expect(late.result.content).toBe("late-after")
    expect(tools.registered("execute.after")).toBe(0)
    expect(events.subscriberCount()).toBe(0)
  })

  test("#given tool hook registration fails #when registering #then the failure propagates without leaving subscriptions", async () => {
    const events = createEventBusTestHost()
    const failure = new Error("fixture hook failure")
    const tools = createToolHookTestHost()
    const context = {
      tool: {
        ...tools.tool,
        async hook() {
          throw failure
        },
      },
      event: { subscribe: events.subscribe },
      location: { directory: tmpdir() },
    } as unknown as Pick<Plugin.Context, "tool" | "event" | "location">

    const registration = registerTaskReminder(context, {})
    await expect(registration).rejects.toBe(failure)
    expect(events.subscriberCount()).toBe(0)
  })

  test("#given a disposal failure #when cleanup runs #then it aggregates errors, still closes the observer, and stays idempotent", async () => {
    const events = createEventBusTestHost()
    let disposeCalls = 0
    const failure = new Error("fixture dispose failure")
    const tools = createToolHookTestHost()
    const context = {
      tool: {
        ...tools.tool,
        async hook(name: "execute.after", handler: (event: AfterEvent) => void) {
          const registration = await tools.tool.hook(name, handler)
          return {
            async dispose() {
              disposeCalls += 1
              await registration.dispose()
              throw failure
            },
          }
        },
      },
      event: { subscribe: events.subscribe },
      location: { directory: tmpdir() },
    } as unknown as Pick<Plugin.Context, "tool" | "event" | "location">
    const cleanup = await registerTaskReminder(context, {})

    const firstCleanup = cleanup?.()
    const secondCleanup = cleanup?.()
    await expect(firstCleanup).rejects.toBeInstanceOf(AggregateError)
    await expect(firstCleanup).rejects.toMatchObject({ errors: [failure] })
    await expect(secondCleanup).resolves.toBeUndefined()
    expect(disposeCalls).toBe(1)
    expect(events.subscriberCount()).toBe(0)
    expect(tools.registered("execute.after")).toBe(0)
  })

  test("#given more than 256 tracked sessions #when an evicted session returns #then its counter is fresh", async () => {
    const { tools } = await setup()
    await fire(tools, 9, "session-evicted", "evicted")
    for (let index = 0; index < 256; index += 1) {
      await tools.dispatch(
        "execute.after",
        completed("bash", { sessionID: `session-other-${index}`, content: "other" }),
      )
    }
    const afterEviction = await fire(tools, 9, "session-evicted", "after-eviction")
    expect(afterEviction.every((value) => !String(value).includes("task tools haven't been used"))).toBe(true)
  })
})
