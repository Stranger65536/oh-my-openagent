import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, Error as ToolError, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { REMINDER_MESSAGE } from "../hooks/agent-usage-reminder/constants"
import { registerAgentUsageReminder } from "./agent-usage-reminder"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>

const defaultSession = "session-fixture"
const filePart = Object.freeze({ type: "file", uri: "file:///fixture.png", mime: "image/png" } as const)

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

function errored(tool: string, sessionID = defaultSession, agent = "Sisyphus"): AfterEvent {
  return {
    tool,
    codemode: false,
    agent: Agent.ID.make(agent),
    sessionID: sessionID as AfterEvent["sessionID"],
    messageID: "message-fixture" as AfterEvent["messageID"],
    id: CallID.make("call-fixture"),
    input: {},
    status: "error",
    error: new ToolError({ message: "fixture failure" }),
  }
}

type EmittedEvent = {
  id?: string
  type: string
  location?: { directory: string; workspaceID?: string }
  data: unknown
}

function createEventHost() {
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
        subscriber.queue.push({ event: { id: `evt_${event.type}`, ...event }, delivered })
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

async function setup(
  config: OhMyOpenCodeConfig | undefined = {},
  options: { workspaceID?: string; directory?: string } = {},
) {
  const directory = options.directory ?? join(tmpdir(), "omo-v2-agent-usage-direct")
  const tools = createToolHookTestHost()
  const events = createEventHost()
  const context = {
    tool: tools.tool,
    event: { subscribe: events.subscribe },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
  } as unknown as Pick<Plugin.Context, "tool" | "event" | "location">
  const cleanup = await registerAgentUsageReminder(context, config)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { directory, tools, events, cleanup }
}

function serverFixture(options: { config?: unknown; experimentalV2?: boolean; workspaceID?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-agent-usage-server-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? { "[opencode]": {} }))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const tools = createToolHookTestHost()
  const events = createEventHost()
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

describe("OpenCode 2 preview agent usage reminder", () => {
  test("#given an orchestrator session #when target tools complete #then the first three results get the reminder and the fourth does not", async () => {
    // given
    const { tools } = await setup()

    // when
    const results: unknown[] = []
    for (let index = 1; index <= 5; index += 1) {
      const event = completed("grep", { content: `result-${index}` })
      await tools.dispatch("execute.after", event)
      results.push(event.result.content)
    }

    // then
    expect(results[0]).toBe(`result-1${REMINDER_MESSAGE}`)
    expect(results[1]).toBe(`result-2${REMINDER_MESSAGE}`)
    expect(results[2]).toBe(`result-3${REMINDER_MESSAGE}`)
    expect(results[3]).toBe("result-4")
    expect(results[4]).toBe("result-5")
  })

  test("#given an orchestrator session #when task or call_omo_agent completes #then reminders stop", async () => {
    // given
    const { tools } = await setup()

    // when
    const firstGrep = completed("grep", { content: "first" })
    await tools.dispatch("execute.after", firstGrep)
    const task = completed("task", { content: "task output" })
    await tools.dispatch("execute.after", task)
    const afterTask = completed("grep", { content: "after task" })
    await tools.dispatch("execute.after", afterTask)

    const otherSession = "session-call-omo-agent"
    const callAgent = completed("call_omo_agent", { sessionID: otherSession, content: "agent output" })
    await tools.dispatch("execute.after", callAgent)
    const afterCallAgent = completed("grep", { sessionID: otherSession, content: "after agent" })
    await tools.dispatch("execute.after", afterCallAgent)

    // then
    expect(firstGrep.result.content).toBe(`first${REMINDER_MESSAGE}`)
    expect(task.result.content).toBe("task output")
    expect(afterTask.result.content).toBe("after task")
    expect(callAgent.result.content).toBe("agent output")
    expect(afterCallAgent.result.content).toBe("after agent")
  })

  test("#given non-orchestrator, missing, or unknown agents #when a target tool completes #then only missing agents receive reminders", async () => {
    // given
    const { tools } = await setup()

    // when
    const nonOrchestrator = completed("grep", { agent: "explore", content: "explore output" })
    await tools.dispatch("execute.after", nonOrchestrator)
    const buildAgent = completed("grep", { agent: "build", content: "build output" })
    await tools.dispatch("execute.after", buildAgent)
    const unknownAgent = completed("grep", { agent: "custom-agent", content: "unknown output" })
    await tools.dispatch("execute.after", unknownAgent)
    const missingAgent = completed("grep", { agent: null, content: "missing output" })
    await tools.dispatch("execute.after", missingAgent)

    // then
    expect(nonOrchestrator.result.content).toBe("explore output")
    expect(buildAgent.result.content).toBe("build output")
    expect(unknownAgent.result.content).toBe("unknown output")
    expect(missingAgent.result.content).toBe(`missing output${REMINDER_MESSAGE}`)
  })

  test.each([
    "sisyphus",
    "SISYPHUS",
    "Sisyphus - ultraworker",
    "sisyphus-junior",
    "Sisyphus-Junior",
    "atlas",
    "Atlas - Plan Executor",
    "hephaestus",
    "Hephaestus - Deep Agent",
    "prometheus",
    "Prometheus - Plan Builder",
  ])(
    "#given orchestrator agent %s #when an uppercase target tool completes #then the reminder is appended",
    async (agent) => {
      // given
      const { tools } = await setup()
      const event = completed("GREP", { agent, content: "native" })

      // when
      await tools.dispatch("execute.after", event)

      // then
      expect(event.result.content).toBe(`native${REMINDER_MESSAGE}`)
    },
  )

  test.each([
    "grep",
    "glob",
    "safe_grep",
    "safe_glob",
    "webfetch",
    "context7_resolve-library-id",
    "context7_query-docs",
    "websearch_web_search_exa",
    "grep_app_searchgithub",
  ])("#given target tool %s #when it completes for an orchestrator #then the reminder is appended", async (tool) => {
    // given
    const { tools } = await setup()
    const event = completed(tool, { content: "native" })

    // when
    await tools.dispatch("execute.after", event)

    // then
    expect(event.result.content).toBe(`native${REMINDER_MESSAGE}`)
  })

  test("#given non-target tools, code mode, and errored calls #when they complete #then results stay untouched and do not consume reminders", async () => {
    // given
    const { tools } = await setup()

    // when
    const read = completed("read", { content: "read output" })
    await tools.dispatch("execute.after", read)
    const codemode = completed("grep", { content: "codemode output", codemode: true })
    await tools.dispatch("execute.after", codemode)
    const error = errored("grep")
    await tools.dispatch("execute.after", error)
    const taskError = errored("task")
    await tools.dispatch("execute.after", taskError)
    const targetResults: unknown[] = []
    for (let index = 1; index <= 3; index += 1) {
      const target = completed("glob", { content: `glob output ${index}` })
      await tools.dispatch("execute.after", target)
      targetResults.push(target.result.content)
    }

    // then
    expect(read.result.content).toBe("read output")
    expect(codemode.result.content).toBe("codemode output")
    expect(error.status).toBe("error")
    expect("result" in error).toBe(false)
    expect(error.error.message).toBe("fixture failure")
    expect(taskError.status).toBe("error")
    expect(targetResults).toEqual([
      `glob output 1${REMINDER_MESSAGE}`,
      `glob output 2${REMINDER_MESSAGE}`,
      `glob output 3${REMINDER_MESSAGE}`,
    ])
  })

  test("#given compaction events #when a capped or delegated session runs another target tool #then state is not reset", async () => {
    // given
    const { tools, events } = await setup()

    // when - reach the cap
    for (let index = 1; index <= 3; index += 1) {
      await tools.dispatch("execute.after", completed("grep", { sessionID: "session-capped" }))
    }
    const afterCap = completed("grep", { sessionID: "session-capped", content: "after cap" })
    await tools.dispatch("execute.after", afterCap)

    await events.emitAndWait({ type: "session.compaction.ended", data: { sessionID: "session-capped" } })
    await events.emitAndWait({ type: "session.compacted", data: { sessionID: "session-capped" } })
    const afterCompaction = completed("grep", { sessionID: "session-capped", content: "after compaction" })
    await tools.dispatch("execute.after", afterCompaction)

    // when - delegate then compact
    const delegatedSession = "session-delegated"
    await tools.dispatch("execute.after", completed("task", { sessionID: delegatedSession }))
    await events.emitAndWait({ type: "session.compaction.ended", data: { sessionID: delegatedSession } })
    const afterDelegatedCompaction = completed("grep", {
      sessionID: delegatedSession,
      content: "after delegated compaction",
    })
    await tools.dispatch("execute.after", afterDelegatedCompaction)

    // then
    expect(afterCap.result.content).toBe("after cap")
    expect(afterCompaction.result.content).toBe("after compaction")
    expect(afterDelegatedCompaction.result.content).toBe("after delegated compaction")
  })

  test("#given reminder and delegated state #when session.deleted arrives #then only that session resets", async () => {
    // given
    const { tools, events } = await setup()
    for (let index = 1; index <= 3; index += 1) {
      await tools.dispatch("execute.after", completed("grep", { sessionID: "session-a" }))
    }
    for (let index = 1; index <= 3; index += 1) {
      await tools.dispatch("execute.after", completed("grep", { sessionID: "session-b" }))
    }
    await tools.dispatch("execute.after", completed("task", { sessionID: "session-c", id: "call-c" }))

    // when
    await events.emitAndWait({ type: "session.deleted", data: { sessionID: "session-a" } })
    const reset = completed("grep", { sessionID: "session-a", content: "after delete" })
    await tools.dispatch("execute.after", reset)
    const untouchedCap = completed("grep", { sessionID: "session-b", content: "still capped" })
    await tools.dispatch("execute.after", untouchedCap)
    const untouchedDelegated = completed("grep", { sessionID: "session-c", content: "still delegated" })
    await tools.dispatch("execute.after", untouchedDelegated)

    // when - another location is ignored
    await tools.dispatch("execute.after", completed("grep", { sessionID: "session-a", content: "reset 2" }))
    await tools.dispatch("execute.after", completed("grep", { sessionID: "session-a", content: "reset 3" }))
    await events.emitAndWait({
      type: "session.deleted",
      location: { directory: join(tmpdir(), "other-location"), workspaceID: undefined },
      data: { sessionID: "session-a" },
    })
    const afterMismatchedDelete = completed("grep", { sessionID: "session-a", content: "after mismatched" })
    await tools.dispatch("execute.after", afterMismatchedDelete)

    // then
    expect(reset.result.content).toBe(`after delete${REMINDER_MESSAGE}`)
    expect(untouchedCap.result.content).toBe("still capped")
    expect(untouchedDelegated.result.content).toBe("still delegated")
    expect(afterMismatchedDelete.result.content).toBe("after mismatched")
  })

  test("#given V2 result content forms #when a reminder is appended #then text is updated and metadata, media, and structured output survive", async () => {
    // given
    const { tools } = await setup()

    // when - string content with metadata and structured output
    const metadata = Object.freeze({ source: "fixture" })
    const output = Object.freeze({ checksum: 42 })
    const stringEvent = completed("grep", {
      sessionID: "session-string",
      result: { content: "native", metadata, output },
    })
    await tools.dispatch("execute.after", stringEvent)

    // when - text part array
    const firstText = Object.freeze({ type: "text", text: "first" } as const)
    const lastText = Object.freeze({ type: "text", text: "last" } as const)
    const partsEvent = completed("grep", {
      sessionID: "session-parts",
      result: { content: Object.freeze([filePart, firstText, lastText]), metadata },
    })
    await tools.dispatch("execute.after", partsEvent)

    // when - file part comes last
    const trailingFileEvent = completed("grep", {
      sessionID: "session-trailing-file",
      result: { content: [firstText, filePart] },
    })
    await tools.dispatch("execute.after", trailingFileEvent)

    // when - empty and missing content arrays
    const emptyEvent = completed("grep", { sessionID: "session-empty", content: [] })
    await tools.dispatch("execute.after", emptyEvent)

    // when - legacy output fallback
    const outputEvent = completed("grep", {
      sessionID: "session-output",
      result: { output: "raw output" },
    })
    await tools.dispatch("execute.after", outputEvent)
    const nestedOutput = Object.freeze({ output: "nested raw", extra: 7 })
    const nestedEvent = completed("grep", {
      sessionID: "session-nested-output",
      result: { output: nestedOutput },
    })
    await tools.dispatch("execute.after", nestedEvent)

    // then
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

  test("#given preview-off, disabled, invalid, and workspace gates #when a target tool completes #then reminders follow the gate", async () => {
    // given
    const cases = [
      { label: "preview on", options: {}, active: true },
      { label: "preview off", options: { experimentalV2: false }, active: false },
      {
        label: "hook disabled",
        options: { config: { "[opencode]": { disabled_hooks: ["agent-usage-reminder"] } } },
        active: false,
      },
      {
        label: "differently cased hook name",
        options: { config: { "[opencode]": { disabled_hooks: ["AGENT-USAGE-REMINDER"] } } },
        active: true,
      },
      {
        label: "invalid config",
        options: { config: { "[opencode]": { disabled_hooks: "agent-usage-reminder" } } },
        active: false,
      },
      { label: "non-local workspace", options: { workspaceID: "wrk_fixture" }, active: false },
    ] as const
    for (const spec of cases) {
      // when
      const host = await mounted(spec.options)
      const event = completed("grep", { content: "native" })
      await host.tools.dispatch("execute.after", event)

      // then
      expect(event.result.content, spec.label).toBe(spec.active ? `native${REMINDER_MESSAGE}` : "native")
      await host.cleanup()
    }
  })

  test("#given the server registration #when cleanup runs #then the hook is removed and session deletion resets state", async () => {
    // given
    const host = await mounted()
    const first = completed("grep", { content: "first" })
    await host.tools.dispatch("execute.after", first)
    await host.events.emitAndWait({ type: "session.deleted", data: { sessionID: defaultSession } })
    const second = completed("grep", { content: "second" })
    await host.tools.dispatch("execute.after", second)

    // when
    await host.cleanup()
    const afterCleanup = completed("grep", { content: "after cleanup" })
    await host.tools.dispatch("execute.after", afterCleanup)

    // then
    expect(first.result.content).toBe(`first${REMINDER_MESSAGE}`)
    expect(second.result.content).toBe(`second${REMINDER_MESSAGE}`)
    expect(afterCleanup.result.content).toBe("after cleanup")
    expect(host.events.subscriberCount()).toBe(0)
  })

  test("#given a direct registration #when cleanup runs twice or a target tool arrives late #then cleanup is idempotent and late results stay untouched", async () => {
    // given
    const { tools, events, cleanup } = await setup()
    const first = completed("grep", { content: "first" })
    await tools.dispatch("execute.after", first)

    // when
    await cleanup?.()
    await cleanup?.()
    const late = completed("grep", { content: "late" })
    await tools.dispatch("execute.after", late)

    // then
    expect(first.result.content).toBe(`first${REMINDER_MESSAGE}`)
    expect(late.result.content).toBe("late")
    expect(tools.registered("execute.after")).toBe(0)
    expect(events.subscriberCount()).toBe(0)
  })

  test("#given tool hook registration fails #when registering #then the failure propagates without leaving subscriptions", async () => {
    // given
    const events = createEventHost()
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

    // when
    const registration = registerAgentUsageReminder(context, {})

    // then
    await expect(registration).rejects.toBe(failure)
    expect(events.subscriberCount()).toBe(0)
  })

  test("#given a disposal failure #when cleanup runs #then it aggregates errors, still closes the observer, and stays idempotent", async () => {
    // given
    const events = createEventHost()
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
    const cleanup = await registerAgentUsageReminder(context, {})

    // when
    const firstCleanup = cleanup?.()
    const secondCleanup = cleanup?.()

    // then
    await expect(firstCleanup).rejects.toBeInstanceOf(AggregateError)
    await expect(firstCleanup).rejects.toMatchObject({ errors: [failure] })
    await expect(secondCleanup).resolves.toBeUndefined()
    expect(disposeCalls).toBe(1)
    expect(events.subscriberCount()).toBe(0)
    expect(tools.registered("execute.after")).toBe(0)
  })

  test("#given more than 256 tracked sessions #when an evicted session returns #then its reminder state is fresh", async () => {
    // given
    const { tools } = await setup()
    for (let index = 1; index <= 3; index += 1) {
      await tools.dispatch("execute.after", completed("grep", { sessionID: "session-evicted" }))
    }
    const capped = completed("grep", { sessionID: "session-evicted", content: "capped" })
    await tools.dispatch("execute.after", capped)

    // when
    for (let index = 0; index < 256; index += 1) {
      await tools.dispatch("execute.after", completed("grep", { sessionID: `session-other-${index}` }))
    }
    const afterEviction = completed("grep", { sessionID: "session-evicted", content: "after eviction" })
    await tools.dispatch("execute.after", afterEviction)

    // then
    expect(capped.result.content).toBe("capped")
    expect(afterEviction.result.content).toBe(`after eviction${REMINDER_MESSAGE}`)
  })
})
