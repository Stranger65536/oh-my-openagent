import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { Agent, Model } from "@opencode/plugin"
import { CallID, Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool"
import type { SessionIdle, SessionPrompt } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { CONTINUATION_PROMPT } from "../hooks/todo-continuation-enforcer/constants"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type StoredAssistant = Extract<Stored, { type: "assistant" }>
type StoredUser = Extract<Stored, { type: "user" }>
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]

const defaultConfig = { "[opencode]": {} }
const sessionA = "ses_a" as SessionPrompt["sessionID"]
const sessionB = "ses_b" as SessionPrompt["sessionID"]
const sessionC = "ses_c" as SessionPrompt["sessionID"]

type EmittedEvent = {
  id?: string
  type: string
  location?: { directory: string; workspaceID?: string }
  data: { sessionID: string; [key: string]: unknown }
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
          event: { id: `evt_${event.type}`, location: { directory, workspaceID: undefined }, ...event },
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

function completedAssistant(overrides: Partial<StoredAssistant> = {}): Stored {
  return unsafeTestValue<Stored>({
    id: "msg_a2",
    type: "assistant",
    agent: Agent.ID.make("build"),
    model: Model.Ref.parse("openai/gpt-5.4"),
    time: { created: 10, completed: 20 },
    finish: "stop",
    content: [{ type: "text", text: "Working on it." }],
    ...overrides,
  })
}

function userMessage(text: string, created = 1, id = `msg_u_${created}`): Stored {
  return unsafeTestValue<StoredUser>({ id, type: "user", text, time: { created } })
}

function todoAssistant(
  id: string,
  todos: unknown[],
  options: {
    agent?: string
    status?: string
    finish?: string
    rawInput?: unknown
  } = {},
): Stored {
  return unsafeTestValue<StoredAssistant>({
    id,
    type: "assistant",
    agent: Agent.ID.make(options.agent ?? "build"),
    model: Model.Ref.parse("openai/gpt-5.4"),
    time: { created: 10, completed: 20 },
    finish: options.finish ?? "tool-calls",
    content: [
      {
        id: `${id}:todo`,
        type: "tool",
        name: "todowrite",
        state: {
          status: options.status ?? "completed",
          input: options.rawInput ?? { todos },
          content: [{ type: "text", text: "Todos updated" }],
        },
      },
    ],
  })
}

function todoTurn(todos: unknown[]): Stored[] {
  return [userMessage("Ship it", 1), todoAssistant("msg_a1", todos), completedAssistant()]
}

let toolEventSequence = 0

function todoToolEvent(
  sessionID: SessionPrompt["sessionID"],
  todos: unknown[],
  options: { messageID?: string; status?: "completed" | "error"; input?: unknown } = {},
): ToolHooks["execute.after"] {
  const base = {
    tool: "todowrite",
    input: options.input ?? { todos },
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID,
    messageID: (options.messageID ?? "msg_todo_event") as ToolHooks["execute.after"]["messageID"],
    id: CallID.make(`call_todo_event_${++toolEventSequence}`),
  }
  if (options.status === "error") {
    return unsafeTestValue<ToolHooks["execute.after"]>({
      ...base,
      status: "error",
      error: new ToolError({ message: "Invalid arguments for tool todowrite" }),
    })
  }
  return unsafeTestValue<ToolHooks["execute.after"]>({
    ...base,
    status: "completed",
    result: {
      output: { todos },
      content: [{ type: "text", text: "Todos updated" }],
      metadata: { todos, truncated: false },
    },
  })
}

function compactionContext(): Stored[] {
  return [
    unsafeTestValue<Stored>({
      id: "msg_compaction",
      type: "compaction",
      status: "completed",
      summary: "Summary without todo history",
      time: { created: 5, completed: 6 },
    }),
  ]
}

function fixture(
  options: {
    config?: unknown | null
    experimentalV2?: boolean
    workspaceID?: string
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-todo-continue-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  if (options.config !== null) {
    writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? defaultConfig))
  }
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))

  const stored = new Map<string, Stored[]>()
  const contextErrors = new Map<string, Error>()
  const contextGates = new Map<string, PromiseWithResolvers<void>>()
  const contextStarted = new Map<string, PromiseWithResolvers<void>>()
  const sessionOverrides = new Map<string, { parentID?: string; revert?: { messageID: string } } | Error>()
  const syntheticCalls: SyntheticInput[] = []
  let syntheticError: Error | undefined
  let syntheticGate: PromiseWithResolvers<void> | undefined
  let syntheticStarted: PromiseWithResolvers<void> | undefined

  const hooks = createSessionHookTestHost(async ({ sessionID }) => {
    const id = String(sessionID)
    contextStarted.get(id)?.resolve()
    await contextGates.get(id)?.promise
    const failure = contextErrors.get(id)
    if (failure) throw failure
    return stored.get(id) ?? []
  })
  const tools = createToolHookTestHost()
  const events = createEventHost(directory)
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.experimentalV2 ?? true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: {
      ...hooks.session,
      async get({ sessionID }: { sessionID: string }) {
        const override = sessionOverrides.get(sessionID)
        if (override instanceof Error) throw override
        return unsafeTestValue<SessionInfo>({
          id: sessionID,
          time: { created: 1, updated: 1 },
          cost: 0,
          tokens: {},
          location: { directory },
          ...override,
        })
      },
      async synthetic(input: SyntheticInput) {
        syntheticCalls.push(input)
        syntheticStarted?.resolve()
        if (syntheticGate) await syntheticGate.promise
        if (syntheticError) throw syntheticError
        return unsafeTestValue({
          id: "msg_synthetic",
          sessionID: input.sessionID,
          time: { created: 0 },
          type: "synthetic",
          payload: { text: input.text },
          delivery: input.delivery ?? "steer",
        })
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
    hooks,
    events,
    tools,
    stored,
    syntheticCalls,
    contextErrors,
    sessionOverrides,
    setSyntheticGate(gate?: PromiseWithResolvers<void>) {
      syntheticGate = gate
      if (!gate) return
      syntheticStarted = Promise.withResolvers<void>()
      return syntheticStarted.promise
    },
    setSyntheticError(error?: Error) {
      syntheticError = error
    },
    setContextGate(sessionID: string) {
      const gate = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      contextGates.set(sessionID, gate)
      contextStarted.set(sessionID, started)
      return { gate, started: started.promise }
    },
    setSessionError(sessionID: string, error: Error) {
      sessionOverrides.set(sessionID, error)
    },
    setSession(sessionID: string, override: { parentID?: string; revert?: { messageID: string } }) {
      sessionOverrides.set(sessionID, override)
    },
    dispatchPrompt(sessionID: SessionPrompt["sessionID"], text: string, messageID = "msg_1") {
      const event: SessionPrompt = {
        sessionID,
        messageID: messageID as SessionPrompt["messageID"],
        prompt: { text },
        delivery: "queue",
      }
      return hooks.dispatch("prompt", event)
    },
    dispatchIdle(sessionID: SessionPrompt["sessionID"], background: SessionIdle["background"] = []) {
      return hooks.dispatch("experimental.idle", { sessionID, background })
    },
  }
}

async function mounted(options: Parameters<typeof fixture>[0] = {}) {
  const host = fixture(options)
  let cleanup = await opencodeV2Server.setup(host.context)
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

const pendingTodos = [
  { content: "Alpha pending task", status: "pending" },
  { content: "Beta in-progress task", status: "in_progress" },
  { content: "Gamma completed task", status: "completed" },
  { content: "Delta cancelled task", status: "cancelled" },
]

describe("OpenCode 2 preview native todo continuation", () => {
  test("#given preview off, invalid config, disabled hook or non-local workspace #when idle fires #then no continuation is admitted", async () => {
    const cases = [
      { label: "preview off", experimentalV2: false, config: defaultConfig },
      { label: "invalid config", config: { "[opencode]": { disabled_hooks: "todo-continuation-enforcer" } } },
      { label: "todo hook disabled", config: { "[opencode]": { disabled_hooks: ["todo-continuation-enforcer"] } } },
      { label: "non-local workspace", config: defaultConfig, workspaceID: "wrk_fixture" },
    ] as const
    for (const spec of cases) {
      const host = await mounted({
        experimentalV2: "experimentalV2" in spec ? spec.experimentalV2 : undefined,
        config: spec.config,
        ...("workspaceID" in spec ? { workspaceID: spec.workspaceID } : {}),
      })
      host.stored.set(sessionA, todoTurn(pendingTodos))
      await host.dispatchIdle(sessionA)
      expect(host.syntheticCalls, spec.label).toHaveLength(0)
      await host.cleanup()
    }

    const noConfigFile = await mounted({ config: null })
    noConfigFile.stored.set(sessionA, todoTurn(pendingTodos))
    await noConfigFile.dispatchIdle(sessionA)
    expect(noConfigFile.syntheticCalls).toHaveLength(1)
    await noConfigFile.cleanup()
  })

  test("#given incomplete pending and in-progress todos #when idle fires #then one queued continuation prompt is admitted without extra wake", async () => {
    const host = await mounted()
    host.stored.set(sessionA, todoTurn(pendingTodos))
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA)

    expect(host.syntheticCalls).toHaveLength(1)
    const call = host.syntheticCalls[0]
    expect(call).toMatchObject({
      sessionID: sessionA,
      delivery: "queue",
      resume: false,
      metadata: { source: "omo-todo", totalCount: 4, incompleteCount: 2 },
    })
    expect(call?.description).toBeUndefined()
    expect(call?.text).toContain(CONTINUATION_PROMPT)
    expect(call?.text).toContain("[Status: 2/4 completed, 2 remaining]")
    expect(call?.text).toContain(
      "Remaining tasks:\n- [pending] Alpha pending task\n- [in_progress] Beta in-progress task",
    )
    expect(call?.text).not.toContain("Gamma completed task")
    expect(call?.text).not.toContain("Delta cancelled task")
  })

  test("#given multiple todowrite calls #when idle fires #then only the latest completed todowrite decides continuation", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())

    host.stored.set(sessionA, [
      userMessage("First", 1),
      todoAssistant("msg_old", [{ content: "Old pending", status: "pending" }]),
      todoAssistant("msg_new", [{ content: "New done", status: "completed" }]),
      completedAssistant(),
    ])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.stored.set(sessionB, [
      userMessage("First", 1),
      todoAssistant("msg_old", [{ content: "Old done", status: "completed" }]),
      todoAssistant("msg_new", [{ content: "New pending", status: "pending" }]),
      todoAssistant("msg_stream", [{ content: "Streaming pending", status: "pending" }], { status: "streaming" }),
      completedAssistant(),
    ])
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.text).toContain("- [pending] New pending")
  })

  test("#given completed, cancelled, empty, absent or malformed todos #when idle fires #then continuation stops", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())
    const cases: Array<{ sessionID: typeof sessionA; messages: Stored[] }> = [
      {
        sessionID: "ses_completed" as SessionPrompt["sessionID"],
        messages: todoTurn([
          { content: "Done", status: "completed" },
          { content: "Cancelled", status: "cancelled" },
        ]),
      },
      { sessionID: "ses_empty" as SessionPrompt["sessionID"], messages: todoTurn([]) },
      { sessionID: "ses_absent" as SessionPrompt["sessionID"], messages: [userMessage("Hello"), completedAssistant()] },
      {
        sessionID: "ses_malformed" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Hello", 1),
          todoAssistant("msg_bad", [{ content: "  ", status: "pending" }]),
          completedAssistant(),
        ],
      },
      {
        sessionID: "ses_bad_input" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Hello", 1),
          todoAssistant("msg_bad", [], { rawInput: { todos: "not-an-array" } }),
          completedAssistant(),
        ],
      },
    ]
    for (const spec of cases) {
      host.stored.set(spec.sessionID, spec.messages)
      await host.dispatchIdle(spec.sessionID)
    }
    expect(host.syntheticCalls).toHaveLength(0)
  })

  test("#given a staged revert boundary #when idle fires #then reverted todos are ignored and missing boundaries fail closed", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())

    host.stored.set(sessionA, [
      userMessage("Start", 1),
      todoAssistant("msg_old", [{ content: "Before revert", status: "pending" }]),
      userMessage("Reverted prompt", 2, "msg_revert"),
      todoAssistant("msg_new", [{ content: "After revert complete", status: "completed" }]),
      completedAssistant(),
    ])
    host.setSession(sessionA, { revert: { messageID: "msg_revert" } })
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.text).toContain("- [pending] Before revert")

    host.setSession(sessionB, { revert: { messageID: "msg_missing" } })
    host.stored.set(sessionB, todoTurn([{ content: "Pending but unreachable", status: "pending" }]))
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.sessionID).toBe(sessionA)
  })

  test("#given reverted stop, error, unresolved question or skip-agent turns after the boundary #when idle fires #then visible pending todos still continue", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())
    const cases: Array<{ sessionID: SessionPrompt["sessionID"]; messages: Stored[]; boundary: string }> = [
      {
        sessionID: "ses_reverted_stop" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Start", 1),
          todoAssistant("msg_stop_todo", [{ content: "Visible before stop", status: "pending" }]),
          userMessage("/stop-continuation", 2, "msg_stop_boundary"),
          completedAssistant(),
        ],
        boundary: "msg_stop_boundary",
      },
      {
        sessionID: "ses_reverted_error" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Start", 1),
          todoAssistant("msg_error_todo", [{ content: "Visible before error", status: "pending" }]),
          completedAssistant({
            id: "msg_error_boundary",
            finish: "error",
            error: { type: "api_error", message: "reverted failure" },
          }),
        ],
        boundary: "msg_error_boundary",
      },
      {
        sessionID: "ses_reverted_question" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Start", 1),
          todoAssistant("msg_question_todo", [{ content: "Visible before question", status: "pending" }]),
          completedAssistant({
            id: "msg_question_boundary",
            finish: "tool-calls",
            content: [
              {
                type: "tool",
                id: "call_q",
                name: "question",
                state: { status: "running", input: {}, metadata: {} },
                time: { created: 1 },
              },
            ],
          }),
        ],
        boundary: "msg_question_boundary",
      },
      {
        sessionID: "ses_reverted_skip_agent" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Start", 1),
          todoAssistant("msg_skip_todo", [{ content: "Visible before skip agent", status: "pending" }]),
          completedAssistant({ id: "msg_skip_boundary", agent: Agent.ID.make("prometheus") }),
        ],
        boundary: "msg_skip_boundary",
      },
    ]

    for (const spec of cases) {
      host.stored.set(spec.sessionID, spec.messages)
      host.setSession(spec.sessionID, { revert: { messageID: spec.boundary } })
      await host.dispatchIdle(spec.sessionID)
    }

    expect(host.syntheticCalls).toHaveLength(cases.length)
    expect(host.syntheticCalls.map((call) => call.sessionID)).toEqual(cases.map((spec) => spec.sessionID))
  })

  test("#given unsafe or oversized todo content #when idle fires #then the continuation prompt stays escaped and bounded", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())
    const many = Array.from({ length: 60 }, (_, index) => ({
      content: index === 0 ? `A \t\u0000 ${"x".repeat(450)}` : `todo-${index}`,
      status: index % 2 === 0 ? "pending" : "in_progress",
      priority: index === 0 ? "high" : "LOW!!",
    }))
    host.stored.set(sessionA, todoTurn(many))

    await host.dispatchIdle(sessionA)

    expect(host.syntheticCalls).toHaveLength(1)
    const text = host.syntheticCalls[0]?.text ?? ""
    expect(text).toContain("[Status: 0/60 completed, 60 remaining]")
    expect(text).toContain("- [pending] A \\u0009\\u0000 ")
    expect(text).not.toContain("\u0000")
    expect(text).not.toContain("x".repeat(401))
    expect(text).not.toContain("(priority: high)")
    expect(text).toContain("- (10 more todos omitted)")
    expect(text.length).toBeLessThan(9_000)
  })

  test("#given an idle hook re-entered before admission settles #then only one continuation is admitted per boundary", async () => {
    const host = await mounted()
    host.stored.set(sessionA, todoTurn(pendingTodos))
    const gate = Promise.withResolvers<void>()
    const started = host.setSyntheticGate(gate)
    if (!started) throw new Error("Missing synthetic gate start signal")
    onTestFinished(() => host.cleanup())

    const first = host.dispatchIdle(sessionA)
    await started
    expect(host.syntheticCalls).toHaveLength(1)
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)
    gate.resolve()
    await first
    expect(host.syntheticCalls).toHaveLength(1)

    host.setSyntheticGate(undefined)
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(2)
  })

  test("#given a literal stop prompt #when it arrives #then only that session is blocked and prose mentions do not block", async () => {
    const host = await mounted()
    host.stored.set(sessionA, todoTurn(pendingTodos))
    host.stored.set(sessionB, todoTurn(pendingTodos))
    onTestFinished(() => host.cleanup())

    await host.dispatchPrompt(sessionA, "  /STOP-CONTINUATION trailing args")
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.sessionID).toBe(sessionB)

    const prose = await mounted()
    prose.stored.set(sessionA, todoTurn(pendingTodos))
    await prose.dispatchPrompt(sessionA, "Explain ```/stop-continuation``` without running it.")
    await prose.dispatchIdle(sessionA)
    expect(prose.syntheticCalls).toHaveLength(1)
    await prose.cleanup()
  })

  test("#given stored stop messages #when idle fires #then stops before the latest todo allow continuation and later or internal stops block", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())

    host.stored.set(sessionA, [
      userMessage("/stop-continuation", 1, "msg_stop_old"),
      completedAssistant({ id: "msg_a0" }),
      userMessage("Ship the new plan", 2),
      todoAssistant("msg_a1", [{ content: "New pending", status: "pending" }]),
      completedAssistant(),
    ])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)

    host.stored.set(sessionB, [
      userMessage("Ship it", 1),
      todoAssistant("msg_b1", [{ content: "Blocked pending", status: "pending" }]),
      userMessage("/stop-continuation", 2, "msg_stop_after"),
      completedAssistant(),
    ])
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)

    const internal = await mounted()
    internal.stored.set(sessionA, [
      userMessage("Ship it", 1),
      todoAssistant("msg_a1", [{ content: "Internal pending", status: "pending" }]),
      userMessage("<!-- OMO_INTERNAL_INITIATOR --> /stop-continuation", 2, "msg_internal_stop"),
      completedAssistant(),
    ])
    await internal.dispatchIdle(sessionA)
    expect(internal.syntheticCalls).toHaveLength(1)
    await internal.cleanup()
  })

  test("#given a stop prompt then an auto-slash project command expanding to an ulw-execute template #when idle fires #then stop state clears", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())
    mkdirSync(join(host.directory, ".opencode", "commands"), { recursive: true })
    writeFileSync(
      join(host.directory, ".opencode", "commands", "run-plan.md"),
      `---\ndescription: QA work template\n---\n<command-instruction>\nYou are starting an Atlas work session.\n</command-instruction>\n\n<session-context>\nSession ID: $SESSION_ID\nTimestamp: $TIMESTAMP\n</session-context>\n\n<user-request>\n$ARGUMENTS\n</user-request>\n`,
    )
    host.stored.set(sessionA, todoTurn(pendingTodos))

    await host.dispatchPrompt(sessionA, "/stop-continuation")
    await host.dispatchPrompt(sessionA, "/run-plan work", "msg_wrapper")
    await host.dispatchIdle(sessionA)

    expect(host.syntheticCalls).toHaveLength(1)
  })

  test("#given a stop prompt then an ulw-execute work prompt #when idle fires #then stop state clears while a later stop still blocks", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())
    const workPrompt =
      "<command-instruction>\nYou are starting an Atlas work session.\n</command-instruction>\n\n<session-context></session-context>"
    host.stored.set(sessionA, todoTurn(pendingTodos))
    await host.dispatchPrompt(sessionA, "/stop-continuation")
    await host.dispatchPrompt(sessionA, "/ulw-execute plan", "msg_ulw_raw")
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)

    host.stored.set(sessionB, [
      userMessage("Start", 1),
      todoAssistant("msg_b1", [{ content: "Pending after stop", status: "pending" }]),
      userMessage("/stop-continuation", 2, "msg_stop"),
      completedAssistant(),
      userMessage(workPrompt, 3, "msg_work"),
      completedAssistant(),
    ])
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(2)

    host.stored.set(sessionB, [
      userMessage("Start", 1),
      todoAssistant("msg_b2", [{ content: "Pending after work then stop", status: "pending" }]),
      completedAssistant(),
      userMessage(workPrompt, 2, "msg_work_2"),
      userMessage("/stop-continuation", 3, "msg_stop_after"),
      completedAssistant(),
    ])
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(2)
  })

  test("#given a stop prompt while transcript guards are pending #then the stale idle boundary does not admit a continuation", async () => {
    const host = await mounted()
    host.stored.set(sessionA, todoTurn(pendingTodos))
    host.stored.set(sessionB, todoTurn(pendingTodos))
    const { gate, started } = host.setContextGate(sessionA)
    onTestFinished(() => host.cleanup())

    const pending = host.dispatchIdle(sessionA)
    await started
    await host.dispatchPrompt(sessionA, "/stop-continuation")
    gate.resolve()
    await pending

    expect(host.syntheticCalls).toHaveLength(0)
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.sessionID).toBe(sessionB)
  })

  test("#given own background work versus descendant-owned background work #then own work defers continuation and descendant work is informational", async () => {
    const host = await mounted()
    host.stored.set(sessionA, todoTurn(pendingTodos))
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA, [
      { kind: "subagent", sessionID: sessionA, childSessionID: sessionB, agent: "explore", description: "fixture" },
    ])
    expect(host.syntheticCalls).toHaveLength(0)

    await host.dispatchIdle(sessionA, [{ kind: "shell", sessionID: sessionA, shellID: "sh_1", command: "sleep 1" }])
    expect(host.syntheticCalls).toHaveLength(0)

    await host.dispatchIdle(sessionA, [{ kind: "shell", sessionID: sessionB, shellID: "sh_child", command: "sleep 1" }])
    expect(host.syntheticCalls).toHaveLength(1)
  })

  test("#when session identity is missing, mismatched, a child or transcript fetch fails #then continuation fails closed", async () => {
    const host = await mounted()
    host.stored.set(sessionA, todoTurn(pendingTodos))
    host.stored.set(sessionB, todoTurn(pendingTodos))
    onTestFinished(() => host.cleanup())

    host.setSessionError(sessionA, new Error("session deleted"))
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.setSession(sessionB, { parentID: sessionA })
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(0)

    const mismatch = await mounted()
    mismatch.stored.set(sessionA, todoTurn(pendingTodos))
    const originalGet = mismatch.context.session.get
    mismatch.context.session.get = (async () => {
      const info = await originalGet({ sessionID: sessionA })
      return { ...info, id: sessionB }
    }) as Plugin.Context["session"]["get"]
    await mismatch.dispatchIdle(sessionA)
    expect(mismatch.syntheticCalls).toHaveLength(0)
    await mismatch.cleanup()

    host.setSession(sessionB, {})
    host.contextErrors.set(sessionB, new Error("db down"))
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(0)
  })

  test("#when the last assistant turn is aborted, errored or unresolved #then continuation is skipped and completed tools proceed", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())

    const base = [userMessage("Ship it", 1), todoAssistant("msg_a1", [{ content: "Pending", status: "pending" }])]
    host.stored.set(sessionA, [...base, completedAssistant({ error: { type: "aborted", message: "aborted" } })])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.stored.set(sessionA, [
      ...base,
      completedAssistant({ error: { type: "api_error", message: "provider failed" } }),
    ])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.stored.set(sessionA, [...base, completedAssistant({ finish: "error" })])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.stored.set(sessionA, [
      ...base,
      completedAssistant({
        finish: "tool-calls",
        content: [
          {
            type: "tool",
            id: "call_q",
            name: "question",
            state: { status: "running", input: {}, metadata: {} },
            time: { created: 1 },
          },
        ],
      }),
    ])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.stored.set(sessionA, [
      ...base,
      completedAssistant({
        finish: "tool-calls",
        content: [
          {
            type: "tool",
            id: "call_r",
            name: "read",
            state: { status: "running", input: {}, metadata: {} },
            time: { created: 1 },
          },
        ],
      }),
    ])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.stored.set(sessionA, [
      ...base,
      completedAssistant({
        finish: "tool-calls",
        content: [
          {
            type: "tool",
            id: "call_r",
            name: "read",
            state: { status: "completed", input: {}, content: [{ type: "text", text: "fixture" }] },
            time: { created: 1, completed: 2 },
          },
          {
            type: "tool",
            id: "call_q",
            name: "question",
            state: { status: "completed", input: {}, content: [{ type: "text", text: "answered" }] },
            time: { created: 3, completed: 4 },
          },
        ],
      }),
    ])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)
  })

  test("#given a default skip agent #when idle fires #then todo continuation is skipped", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())
    host.stored.set(sessionA, [
      userMessage("Plan it", 1),
      todoAssistant("msg_a1", [{ content: "Pending", status: "pending" }], { agent: "prometheus" }),
      completedAssistant({ agent: Agent.ID.make("prometheus") }),
    ])

    await host.dispatchIdle(sessionA)

    expect(host.syntheticCalls).toHaveLength(0)
  })

  test("#when a session is deleted #then its state is cleared without touching another session", async () => {
    const host = await mounted()
    host.stored.set(sessionA, todoTurn(pendingTodos))
    host.stored.set(sessionB, todoTurn(pendingTodos))
    onTestFinished(() => host.cleanup())

    await host.dispatchPrompt(sessionA, "/stop-continuation")
    await host.events.emitAndWait({ type: "session.deleted", data: { sessionID: sessionA } })
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.sessionID).toBe(sessionB)

    host.stored.set(sessionA, todoTurn(pendingTodos))
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)
  })

  test("#when synthetic admission fails #then the idle hook does not reject and the next boundary retries", async () => {
    const host = await mounted()
    host.stored.set(sessionA, todoTurn(pendingTodos))
    host.setSyntheticError(new Error("inbox unavailable"))
    onTestFinished(() => host.cleanup())

    await expect(host.dispatchIdle(sessionA)).resolves.toBeUndefined()
    expect(host.syntheticCalls).toHaveLength(1)

    host.setSyntheticError(undefined)
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(2)
  })

  test("#given a stored todo snapshot after compaction #when idle fires #then continuation restores it while active context and surviving snapshots take precedence", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())

    await host.tools.dispatch(
      "execute.after",
      todoToolEvent(
        sessionA,
        [
          { content: "Restored pending task", status: "pending" },
          { content: "Restored active task", status: "in_progress" },
        ],
        { messageID: "msg_origin" },
      ),
    )
    host.stored.set(sessionA, compactionContext())
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.text).toContain("[Status: 0/2 completed, 2 remaining]")
    expect(host.syntheticCalls[0]?.text).toContain("- [pending] Restored pending task")
    expect(host.syntheticCalls[0]?.text).toContain("- [in_progress] Restored active task")

    await host.tools.dispatch(
      "execute.after",
      todoToolEvent(sessionB, [{ content: "Stale snapshot task", status: "pending" }], { messageID: "msg_stale" }),
    )
    host.stored.set(sessionB, todoTurn([{ content: "Active done task", status: "completed" }]))
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)

    const activeHost = await mounted()
    onTestFinished(() => activeHost.cleanup())
    await activeHost.tools.dispatch(
      "execute.after",
      todoToolEvent(sessionA, [{ content: "Stale snapshot task", status: "pending" }], { messageID: "msg_stale" }),
    )
    activeHost.stored.set(sessionA, todoTurn([{ content: "Fresh active pending task", status: "pending" }]))
    await activeHost.dispatchIdle(sessionA)
    expect(activeHost.syntheticCalls).toHaveLength(1)
    expect(activeHost.syntheticCalls[0]?.text).toContain("- [pending] Fresh active pending task")
    expect(activeHost.syntheticCalls[0]?.text).not.toContain("Stale snapshot task")
    await activeHost.cleanup()

    await host.tools.dispatch(
      "execute.after",
      todoToolEvent(sessionC, [{ content: "Surviving snapshot task", status: "pending" }], {
        messageID: "msg_survive",
      }),
    )
    await host.tools.dispatch(
      "execute.after",
      todoToolEvent(sessionC, [{ content: "Error task", status: "completed" }], { status: "error" }),
    )
    await host.tools.dispatch("execute.after", todoToolEvent(sessionC, [], { input: { todos: "not-an-array" } }))
    host.stored.set(sessionC, compactionContext())
    await host.dispatchIdle(sessionC)
    expect(host.syntheticCalls).toHaveLength(2)
    expect(host.syntheticCalls[1]?.text).toContain("- [pending] Surviving snapshot task")
  })

  test("#given a restored snapshot #when stop-continuation is active or a staged revert reverted it #then no continuation is admitted", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())

    await host.tools.dispatch(
      "execute.after",
      todoToolEvent(sessionA, [{ content: "Blocked restored task", status: "pending" }], { messageID: "msg_origin" }),
    )
    host.stored.set(sessionA, compactionContext())
    await host.dispatchPrompt(sessionA, "/stop-continuation")
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    await host.tools.dispatch(
      "execute.after",
      todoToolEvent(sessionB, [{ content: "Reverted snapshot task", status: "pending" }], {
        messageID: "msg_after_revert",
      }),
    )
    host.stored.set(sessionB, [
      userMessage("Start", 1),
      userMessage("Reverted prompt", 2, "msg_revert"),
      todoAssistant("msg_after_revert", [{ content: "After revert todo", status: "completed" }]),
      completedAssistant(),
    ])
    host.setSession(sessionB, { revert: { messageID: "msg_revert" } })
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(0)

    await host.tools.dispatch(
      "execute.after",
      todoToolEvent(sessionC, [{ content: "Visible before revert snapshot", status: "pending" }], {
        messageID: "msg_origin_before",
      }),
    )
    host.stored.set(sessionC, [
      userMessage("Start", 1),
      completedAssistant({ id: "msg_origin_before" }),
      userMessage("Reverted prompt", 2, "msg_revert"),
      todoAssistant("msg_after", [{ content: "After revert", status: "completed" }]),
    ])
    host.setSession(sessionC, { revert: { messageID: "msg_revert" } })
    await host.dispatchIdle(sessionC)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.text).toContain("- [pending] Visible before revert snapshot")
  })

  test("#when the preview cleans up #then its idle, prompt and event registrations are disposed", async () => {
    const host = await mounted()
    host.stored.set(sessionA, todoTurn(pendingTodos))
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)

    await host.cleanup()
    expect(host.events.subscriberCount()).toBe(0)
    await host.dispatchIdle(sessionA)
    await host.dispatchPrompt(sessionA, "/stop-continuation")
    expect(host.syntheticCalls).toHaveLength(1)
  })
})
