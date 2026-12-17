import { expect, onTestFinished, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, type Plugin } from "@opencode/plugin"
import { CallID, type ToolHooks } from "@opencode/plugin/promise/tool"
import type { SessionCompaction, SessionIdle, SessionPrompt } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { COMPACTION_CONTEXT_PROMPT } from "../hooks/compaction-context-injector/compaction-context-prompt"
import { _flushForTesting, _resetLoggerForTesting, _setLoggerForTesting } from "../shared/logger"
import { createMcpTestHost } from "./mcp-test-host"
import { registerCompactionHooks } from "./compaction-hooks"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

const marker = "[SYSTEM DIRECTIVE: OH-MY-OPENCODE - COMPACTION CONTEXT]"
const observation = "[opencode-v2] compaction observation "
const model = Model.Ref.parse("openai/gpt-5.4")
const sessionA = "ses_a" as SessionCompaction["sessionID"]
const sessionB = "ses_b" as SessionCompaction["sessionID"]

type FixtureEvent = {
  type: string
  data: { sessionID: typeof sessionA; [key: string]: unknown }
}
type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]
type SyntheticResult = Awaited<ReturnType<Plugin.Context["session"]["synthetic"]>>
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type FixtureOptions = {
  live?: boolean
  transcript?: unknown[]
  sessionInfo?: unknown | ((sessionID: string) => unknown)
  contextError?: Error
  getError?: Error
  synthetic?: (input: SyntheticInput) => SyntheticResult | Promise<SyntheticResult>
  switchAgentError?: Error
  switchModelError?: Error
  getGate?: Promise<void>
}

function fixture(
  config: unknown = {},
  experimentalV2 = true,
  events: FixtureEvent[] = [],
  options: FixtureOptions = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-compaction-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }))

  const contextCalls: string[] = []
  const getCalls: string[] = []
  const getStarted = Promise.withResolvers<void>()
  const syntheticCalls: SyntheticInput[] = []
  const switchAgentCalls: Array<{ sessionID: string; agent: string }> = []
  const switchModelCalls: Array<{ sessionID: string; model: { id: string; providerID: string; variant?: string } }> = []
  const hooks = createSessionHookTestHost(async ({ sessionID }) => {
    contextCalls.push(sessionID)
    if (options.contextError) throw options.contextError
    return (options.transcript ?? []) as Stored[]
  })
  const tools = createToolHookTestHost()
  const queue: FixtureEvent[] = []
  let waiting: (() => void) | undefined
  let processed: (() => void) | undefined
  let liveEventSeq = 0
  const emitted = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  let stopped = false
  const start = Promise.withResolvers<void>()
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2 },
    location: { directory, workspaceID: undefined },
    session: {
      ...hooks.session,
      async get({ sessionID }: { sessionID: string }) {
        getCalls.push(sessionID)
        if (options.getGate && getCalls.length === 1) {
          getStarted.resolve()
          await options.getGate
        }
        if (options.getError) throw options.getError
        const value = typeof options.sessionInfo === "function" ? options.sessionInfo(sessionID) : options.sessionInfo
        return (value ?? {
          id: sessionID,
          agent: "build",
          model: { providerID: "openai", id: "gpt-5.4" },
        }) as SessionInfo
      },
      async synthetic(input: SyntheticInput) {
        syntheticCalls.push(input)
        if (options.synthetic) return options.synthetic(input)
        throw new Error("Unexpected plugin synthetic admission")
      },
      async switchAgent(input: { sessionID: string; agent: string }) {
        switchAgentCalls.push(input)
        if (options.switchAgentError) throw options.switchAgentError
      },
      async switchModel(input: { sessionID: string; model: { id: string; providerID: string; variant?: string } }) {
        switchModelCalls.push(input)
        if (options.switchModelError) throw options.switchModelError
      },
      prompt() {
        throw new Error("Unexpected plugin prompt admission")
      },
      compact() {
        throw new Error("Unexpected plugin compaction admission")
      },
    },
    tool: tools.tool,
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
    event: {
      async *subscribe({ types, signal }: { types: string[]; signal: AbortSignal }) {
        if (!types.includes("session.compaction.ended")) return
        signal.addEventListener(
          "abort",
          () => {
            stopped = true
            start.resolve()
            aborted.resolve()
            waiting?.()
            waiting = undefined
          },
          { once: true },
        )
        if (options.live) {
          while (!signal.aborted) {
            if (queue.length === 0)
              await new Promise<void>((resolve) => {
                waiting = resolve
              })
            if (signal.aborted) return
            const event = queue.shift()
            if (!event) return
            if (types.includes(event.type)) {
              yield { ...event, id: `evt_${liveEventSeq++}`, location: { directory } }
            }
            const done = processed
            processed = undefined
            done?.()
          }
          return
        }
        await start.promise
        if (signal.aborted) return
        for (const [index, event] of events.entries()) {
          if (types.includes(event.type)) {
            yield { ...event, id: `evt_${index}`, location: { directory } }
          }
        }
        emitted.resolve()
        await aborted.promise
      },
    },
  } as Plugin.Context

  const logFile = join(directory, "compaction.log")
  return {
    context,
    hooks,
    tools,
    syntheticCalls,
    switchAgentCalls,
    switchModelCalls,
    contextCalls,
    getCalls,
    getStarted: getStarted.promise,
    stopped: () => stopped,
    emit(event: FixtureEvent) {
      if (!options.live) throw new Error("emit requires a live fixture")
      return new Promise<void>((resolve) => {
        processed = resolve
        queue.push(event)
        waiting?.()
        waiting = undefined
      })
    },
    async observations(afterEvents?: () => Promise<void> | void) {
      _setLoggerForTesting({ filePath: logFile })
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        start.resolve()
        // The assertion needs the complete delivered batch, not a delay for the log buffer.
        const deadline = new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Compaction observation did not consume the event batch")), 2000)
        })
        await Promise.race([emitted.promise, deadline])
        await afterEvents?.()
        _flushForTesting()
        if (!existsSync(logFile)) return []
        return readFileSync(logFile, "utf8")
          .split("\n")
          .filter((line) => line.includes(observation))
          .map((line) => JSON.parse(line.split(observation)[1]))
      } finally {
        clearTimeout(timeout)
        _resetLoggerForTesting()
      }
    },
  }
}

function draft(): SessionCompaction {
  return {
    sessionID: sessionA,
    agent: Agent.ID.make("build"),
    model,
    system: [{ type: "text", text: "Stock instructions" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Human text\nunchanged" }] },
      {
        role: "assistant",
        content: [{ type: "compaction", provider: "openai", id: "cmp_fixture", encrypted: "opaque-fixture" }],
      },
    ],
    tools: {},
    options: { maxTokens: 100 },
  }
}

test("injects the full V1 compaction context prompt once and keeps the draft payload intact", async () => {
  const { context, hooks, switchAgentCalls, switchModelCalls } = fixture()
  const dispose = await opencodeV2Server.setup(context)
  try {
    const compaction = draft()
    const expected = structuredClone(compaction)
    await hooks.dispatch("compaction", compaction)
    await hooks.dispatch("compaction", compaction)
    const parts = compaction.system.filter(({ text }) => text.startsWith(marker))
    expect(parts).toHaveLength(1)
    const guidance = parts[0]?.text ?? ""
    expect(guidance).toBe(COMPACTION_CONTEXT_PROMPT)
    expect(compaction.system[0]).toEqual(expected.system[0])
    expect(compaction.messages).toEqual(expected.messages)
    expect(compaction.options).toEqual(expected.options)
    expect(compaction.result).toBeUndefined()
    expect(switchAgentCalls).toEqual([])
    expect(switchModelCalls).toEqual([])

    const primary = draft()
    const expectedPrimary = structuredClone(primary)
    await hooks.dispatch("context", primary)
    expect(primary).toEqual(expectedPrimary)

    const resolved = { ...draft(), result: { summary: "Earlier plugin's result" } }
    const expectedResolved = structuredClone(resolved)
    await hooks.dispatch("compaction", resolved)
    expect(resolved).toEqual(expectedResolved)
  } finally {
    await dispose?.()
  }
})

test.each([
  ["marker-prefixed guidance", `${marker}\nExisting plugin guidance`],
  ["the full V1 prompt", COMPACTION_CONTEXT_PROMPT],
])("does not add duplicate guidance when the compaction already has %s", async (_name, text) => {
  const { context, hooks } = fixture()
  const dispose = await opencodeV2Server.setup(context)
  try {
    const compaction = draft()
    compaction.system.push({ type: "text", text })
    const expected = structuredClone(compaction)
    await hooks.dispatch("compaction", compaction)
    expect(compaction).toEqual(expected)
  } finally {
    await dispose?.()
  }
})

test.each([
  ["preview off", {}, false],
  ["invalid config", { disabled_hooks: "invalid" }, true],
  ["hook disabled", { disabled_hooks: ["compaction-context-injector"] }, true],
] as const)("preserves the draft with %s", async (_name, config, experimentalV2) => {
  const { context, hooks, syntheticCalls, switchAgentCalls, switchModelCalls } = fixture(config, experimentalV2)
  const dispose = await opencodeV2Server.setup(context)
  try {
    const compaction = draft()
    await hooks.dispatch("compaction", compaction)
    expect(compaction).toEqual(draft())
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toEqual([])
    expect(switchAgentCalls).toEqual([])
    expect(switchModelCalls).toEqual([])
  } finally {
    await dispose?.()
  }
})

test("attributes compaction outcomes and following steps to the originating session and execution", async () => {
  const { context, observations } = fixture({}, true, [
    { type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } },
    { type: "session.compaction.started", data: { sessionID: sessionB, reason: "manual" } },
    { type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto", text: "omit summary text" } },
    {
      type: "session.compaction.failed",
      data: { sessionID: sessionB, reason: "manual", error: { type: "compaction.failed", message: "omit details" } },
    },
    { type: "session.step.started", data: { sessionID: sessionB } },
    { type: "session.step.started", data: { sessionID: sessionA } },
    { type: "session.execution.succeeded", data: { sessionID: sessionA } },
    { type: "session.compaction.started", data: { sessionID: sessionB, reason: "auto" } },
    { type: "session.compaction.ended", data: { sessionID: sessionB, reason: "auto" } },
    { type: "session.inbox.delivered", data: { sessionID: sessionB } },
    { type: "session.step.started", data: { sessionID: sessionB } },
    { type: "session.execution.succeeded", data: { sessionID: sessionB } },
    { type: "session.compaction.started", data: { sessionID: sessionA, reason: "manual" } },
    { type: "session.execution.interrupted", data: { sessionID: sessionA, reason: "user" } },
    { type: "session.step.started", data: { sessionID: sessionA } },
    { type: "session.execution.succeeded", data: { sessionID: sessionA } },
    { type: "session.compaction.started", data: { sessionID: sessionA, reason: "manual" } },
    { type: "session.compaction.ended", data: { sessionID: sessionA, reason: "manual" } },
    { type: "session.compaction.started", data: { sessionID: sessionB, reason: "manual" } },
    { type: "session.compaction.failed", data: { sessionID: sessionB, reason: "manual", error: { type: "aborted" } } },
    { type: "session.execution.interrupted", data: { sessionID: sessionB, reason: "user" } },
  ])
  const dispose = await opencodeV2Server.setup(context)
  try {
    expect(await observations()).toEqual([
      {
        sessionID: sessionB,
        startEventID: "evt_1",
        reason: "manual",
        outcome: "failed",
        continuationSteps: 0,
        boundary: "session.compaction.failed",
        errorType: "compaction.failed",
      },
      {
        sessionID: sessionA,
        startEventID: "evt_0",
        reason: "auto",
        outcome: "completed",
        continuationSteps: 1,
        boundary: "session.execution.succeeded",
      },
      {
        sessionID: sessionB,
        startEventID: "evt_7",
        reason: "auto",
        outcome: "completed",
        continuationSteps: 0,
        boundary: "session.inbox.delivered",
      },
      {
        sessionID: sessionA,
        startEventID: "evt_12",
        reason: "manual",
        outcome: "interrupted",
        continuationSteps: 0,
        boundary: "session.execution.interrupted",
      },
      {
        sessionID: sessionA,
        startEventID: "evt_16",
        reason: "manual",
        outcome: "completed",
        continuationSteps: 0,
        boundary: "session.compaction.ended",
      },
      {
        sessionID: sessionB,
        startEventID: "evt_18",
        reason: "manual",
        outcome: "interrupted",
        continuationSteps: 0,
        boundary: "session.compaction.failed",
        errorType: "aborted",
      },
    ])
  } finally {
    await dispose?.()
  }
})

test("disposes the compaction transform and aborts its observation subscription", async () => {
  const { context, hooks, stopped } = fixture()
  const dispose = await opencodeV2Server.setup(context)
  await dispose?.()
  expect(stopped()).toBe(true)
  const compaction = draft()
  await hooks.dispatch("compaction", compaction)
  expect(compaction).toEqual(draft())
})

test("shutdown reports confirmed automatic compaction with a partial continuation count", async () => {
  const { context, observations } = fixture({}, true, [
    { type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } },
    { type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } },
    { type: "session.compaction.started", data: { sessionID: sessionB, reason: "auto" } },
  ])
  const dispose = await opencodeV2Server.setup(context)
  try {
    expect(await observations(dispose ?? undefined)).toEqual([
      {
        sessionID: sessionA,
        startEventID: "evt_0",
        reason: "auto",
        outcome: "completed",
        continuationSteps: 0,
        continuationStepsPartial: true,
        boundary: "observer-shutdown",
      },
    ])
  } finally {
    await dispose?.()
  }
})

function todoPart(todos: unknown, status = "completed") {
  return {
    id: "part_todo",
    type: "tool",
    name: "todowrite",
    time: { created: 1 },
    state: { status, input: { todos }, output: "Updated todos", metadata: {}, time: { created: 1 } },
  }
}

function assistantMessage(id: string, content: unknown[]) {
  return { id, type: "assistant", agent: Agent.ID.make("build"), model, time: { created: 1 }, content }
}

async function dispatchPrompt(hooks: ReturnType<typeof createSessionHookTestHost>, text: string) {
  const event = {
    sessionID: sessionA,
    messageID: "msg_prompt" as SessionPrompt["messageID"],
    prompt: { text },
    delivery: "queue",
  } as SessionPrompt
  await hooks.dispatch("prompt", event)
}

test("preserves the latest completed native todo list in compaction guidance", async () => {
  const transcript = [
    assistantMessage("msg_old", [todoPart([{ content: "Old todo", status: "pending" }])]),
    assistantMessage("msg_latest", [
      todoPart([{ content: "Superseded todo", status: "pending" }]),
      todoPart([
        { content: "Active todo", status: "in_progress", priority: "high" },
        { content: "Done todo", status: "completed" },
        { content: "Cancelled todo", status: "cancelled" },
      ]),
    ]),
  ]
  const { context, hooks, syntheticCalls, contextCalls, getCalls } = fixture({}, true, [], {
    transcript,
    sessionInfo: { id: sessionA },
  })
  const dispose = await opencodeV2Server.setup(context)
  try {
    const compaction = draft()
    const expected = structuredClone(compaction)
    await hooks.dispatch("compaction", compaction)
    const parts = compaction.system.filter(({ text }) => text.startsWith(marker))
    expect(parts).toHaveLength(1)
    const guidance = parts.map(({ text }) => text).join("\n")
    expect(guidance.startsWith(COMPACTION_CONTEXT_PROMPT)).toBe(true)
    expect(guidance).toContain("- [in_progress] (priority: high) Active todo")
    expect(guidance).toContain("- [completed] Done todo")
    expect(guidance).toContain("- [cancelled] Cancelled todo")
    expect(guidance).not.toContain("Superseded todo")
    expect(guidance).not.toContain("Old todo")
    expect(compaction.messages).toEqual(expected.messages)
    expect(compaction.options).toEqual(expected.options)
    expect(contextCalls).toContain(sessionA)
    expect(contextCalls.every((sessionID) => sessionID === sessionA)).toBe(true)
    expect(getCalls).toEqual([sessionA])
    expect(syntheticCalls).toEqual([])
  } finally {
    await dispose?.()
  }
})

function todoAfterEvent(
  sessionID: typeof sessionA,
  todos: unknown[],
  messageID = "msg_todo_event",
): ToolHooks["execute.after"] {
  return unsafeTestValue<ToolHooks["execute.after"]>({
    tool: "todowrite",
    input: { todos },
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID,
    messageID,
    id: CallID.make("call_todo_event"),
    status: "completed",
    result: {
      output: { todos },
      content: [{ type: "text", text: "Todos updated" }],
      metadata: { todos, truncated: false },
    },
  })
}

test("preserves stored todo snapshot in compaction guidance after todo history is compacted away", async () => {
  const transcript = [
    {
      id: "msg_compaction",
      type: "compaction",
      status: "completed",
      summary: "Summary without todo history",
      time: { created: 1 },
    },
  ]
  const { context, hooks, tools } = fixture({}, true, [], { transcript, sessionInfo: { id: sessionA } })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await tools.dispatch(
      "execute.after",
      todoAfterEvent(
        sessionA,
        [
          { content: "Snapshot active todo", status: "in_progress", priority: "high" },
          { content: "Snapshot done todo", status: "completed" },
        ],
        "msg_origin",
      ),
    )
    const compaction = draft()
    await hooks.dispatch("compaction", compaction)
    const guidance = compaction.system
      .filter(({ text }) => text.startsWith(marker))
      .map(({ text }) => text)
      .join("\n")
    expect(guidance).toContain("- [in_progress] (priority: high) Snapshot active todo")
    expect(guidance).toContain("- [completed] Snapshot done todo")
  } finally {
    await dispose?.()
  }
})

test("prefers post-compaction active todowrite over stored snapshot in compaction guidance", async () => {
  const transcript = [assistantMessage("msg_new", [todoPart([{ content: "New active todo", status: "pending" }])])]
  const { context, hooks, tools } = fixture({}, true, [], { transcript, sessionInfo: { id: sessionA } })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await tools.dispatch(
      "execute.after",
      todoAfterEvent(sessionA, [{ content: "Stale snapshot todo", status: "pending" }], "msg_stale"),
    )
    const compaction = draft()
    await hooks.dispatch("compaction", compaction)
    const guidance = compaction.system
      .filter(({ text }) => text.startsWith(marker))
      .map(({ text }) => text)
      .join("\n")
    expect(guidance).toContain("- [pending] New active todo")
    expect(guidance).not.toContain("Stale snapshot todo")
  } finally {
    await dispose?.()
  }
})

const todoGuardCases: Array<[string, unknown, FixtureOptions, string | undefined, string[]]> = [
  [
    "staged revert",
    {},
    {
      transcript: [
        assistantMessage("msg_kept", [todoPart([{ content: "Kept todo", status: "pending" }])]),
        assistantMessage("msg_reverted", [todoPart([{ content: "Reverted todo", status: "pending" }])]),
      ],
      sessionInfo: { revert: { messageID: "msg_reverted" } },
    },
    "Kept todo",
    ["Reverted todo"],
  ],
  [
    "malformed todo status",
    {},
    {
      transcript: [assistantMessage("msg_bad", [todoPart([{ content: "Malformed todo", status: "unknown" }])])],
    },
    undefined,
    ["Malformed todo"],
  ],
  [
    "missing context",
    {},
    {
      transcript: [assistantMessage("msg_hidden", [todoPart([{ content: "Hidden todo", status: "pending" }])])],
      contextError: new Error("fixture context read failed"),
    },
    undefined,
    ["Hidden todo"],
  ],
  [
    "missing session info",
    {},
    {
      transcript: [assistantMessage("msg_hidden", [todoPart([{ content: "Hidden todo", status: "pending" }])])],
      getError: new Error("fixture session read failed"),
    },
    undefined,
    ["Hidden todo"],
  ],
  [
    "missing revert boundary",
    {},
    {
      transcript: [assistantMessage("msg_pending", [todoPart([{ content: "Unanchored todo", status: "pending" }])])],
      sessionInfo: { revert: { messageID: "msg_missing" } },
    },
    undefined,
    ["Unanchored todo"],
  ],
  [
    "disabled todo preserver",
    { disabled_hooks: ["compaction-todo-preserver"] },
    {
      transcript: [assistantMessage("msg_disabled", [todoPart([{ content: "Disabled todo", status: "pending" }])])],
    },
    undefined,
    ["Disabled todo"],
  ],
]

test.each(todoGuardCases)("guards todo preservation for %s", async (_name, config, options, present, absent) => {
  const { context, hooks } = fixture(config, true, [], options)
  const dispose = await opencodeV2Server.setup(context)
  try {
    const compaction = draft()
    await hooks.dispatch("compaction", compaction)
    const parts = compaction.system.filter(({ text }) => text.startsWith(marker))
    expect(parts).toHaveLength(1)
    const guidance = parts.map(({ text }) => text).join("\n")
    if (present) expect(guidance).toContain(present)
    for (const value of absent) expect(guidance).not.toContain(value)
  } finally {
    await dispose?.()
  }
})

test("admits one continuation at idle after an automatic compaction and suppresses duplicate wakes", async () => {
  const { context, hooks, emit, syntheticCalls } = fixture({}, true, [], { live: true })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toHaveLength(1)
    const input = syntheticCalls[0]
    expect(input.sessionID).toBe(sessionA)
    expect(input.text.length).toBeGreaterThan(0)
    expect(JSON.stringify(input.metadata)).toContain(sessionA)
    expect(JSON.stringify(input.metadata)).toContain("evt_0")
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toHaveLength(1)
  } finally {
    await dispose?.()
  }
})

test("manual compaction never schedules a continuation", async () => {
  const { context, hooks, emit, syntheticCalls } = fixture({}, true, [], { live: true })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "manual" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "manual" } })
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toEqual([])
  } finally {
    await dispose?.()
  }
})

test("does not arm a continuation for the compaction agent", async () => {
  const { context, hooks, emit, syntheticCalls } = fixture({}, true, [], { live: true })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await hooks.dispatch("compaction", { ...draft(), agent: Agent.ID.make("compaction") })
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toEqual([])
  } finally {
    await dispose?.()
  }
})

const continuationGuards: Array<[string, FixtureEvent[]]> = [
  ["a host continuation step", [{ type: "session.step.started", data: { sessionID: sessionA } }]],
  [
    "queued user input",
    [
      {
        type: "session.inbox.enqueued",
        data: {
          sessionID: sessionA,
          inboxID: "inbox_1",
          item: { type: "user", payload: { text: "follow-up" }, delivery: "steer" },
        },
      },
    ],
  ],
  ["delivered input", [{ type: "session.inbox.delivered", data: { sessionID: sessionA, inboxID: "inbox_1" } }]],
  ["an interruption", [{ type: "session.execution.interrupted", data: { sessionID: sessionA, reason: "user" } }]],
  [
    "an execution failure",
    [
      {
        type: "session.execution.failed",
        data: { sessionID: sessionA, error: { type: "compaction.failed", message: "fixture failure" } },
      },
    ],
  ],
  ["session deletion", [{ type: "session.deleted", data: { sessionID: sessionA } }]],
  [
    "a new manual compaction",
    [{ type: "session.compaction.started", data: { sessionID: sessionA, reason: "manual" } }],
  ],
  [
    "a compaction failure",
    [
      {
        type: "session.compaction.failed",
        data: { sessionID: sessionA, reason: "auto", error: { type: "aborted" } },
      },
    ],
  ],
]

test.each(continuationGuards)("suppresses the wake after %s", async (_name, guards) => {
  const { context, hooks, emit, syntheticCalls } = fixture({}, true, [], { live: true })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    for (const guard of guards) await emit(guard)
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toEqual([])
  } finally {
    await dispose?.()
  }
})

test("cancels the pending permit on admitted prompts including stop-continuation", async () => {
  const { context, hooks, emit, syntheticCalls } = fixture({}, true, [], { live: true })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    await dispatchPrompt(hooks, "/stop-continuation")
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toEqual([])

    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    await dispatchPrompt(hooks, "Take over this turn")
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toEqual([])
  } finally {
    await dispose?.()
  }
})

test("does not wake while background work runs and consumes one wake at the next idle", async () => {
  const { context, hooks, emit, syntheticCalls } = fixture({}, true, [], { live: true })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    await hooks.dispatch("experimental.idle", {
      sessionID: sessionA,
      background: [{ kind: "shell", sessionID: sessionA, shellID: "sh_1", command: "fixture" }],
    })
    expect(syntheticCalls).toEqual([])
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toHaveLength(1)
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toHaveLength(1)
  } finally {
    await dispose?.()
  }
})

test("ignores descendant-owned background work when consuming the idle permit", async () => {
  const { context, hooks, emit, syntheticCalls } = fixture({}, true, [], { live: true })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    await hooks.dispatch("experimental.idle", {
      sessionID: sessionA,
      background: [{ kind: "shell", sessionID: "ses_child" as typeof sessionA, shellID: "sh_2", command: "fixture" }],
    })
    expect(syntheticCalls).toHaveLength(1)
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toHaveLength(1)
  } finally {
    await dispose?.()
  }
})

test("does not retry after a rejected synthetic admission", async () => {
  const { context, hooks, emit, syntheticCalls } = fixture({}, true, [], {
    live: true,
    synthetic: () => {
      throw new Error("fixture synthetic rejection")
    },
  })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toHaveLength(1)
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toHaveLength(1)
  } finally {
    await dispose?.()
  }
})

test("disposes continuation hooks and clears pending permits", async () => {
  const { context, hooks, emit, syntheticCalls, stopped } = fixture({}, true, [], { live: true })
  const dispose = await opencodeV2Server.setup(context)
  await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
  await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
  await dispose?.()
  expect(stopped()).toBe(true)
  await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
  expect(syntheticCalls).toEqual([])
})

test("restores a lost session selection after compaction without adding a continuation prompt", async () => {
  const { context, hooks, emit, syntheticCalls, switchAgentCalls, switchModelCalls } = fixture({}, true, [], {
    live: true,
    sessionInfo: { id: sessionA },
  })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await hooks.dispatch("compaction", draft())
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    expect(switchAgentCalls).toEqual([{ sessionID: sessionA, agent: "build" }])
    expect(switchModelCalls).toEqual([{ sessionID: sessionA, model: { providerID: "openai", id: "gpt-5.4" } }])
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toHaveLength(1)
  } finally {
    await dispose?.()
  }
})

test("arms the idle continuation before a slow selection restore completes", async () => {
  const gate = Promise.withResolvers<void>()
  const { context, hooks, emit, getStarted, syntheticCalls, switchAgentCalls, switchModelCalls } = fixture(
    {},
    true,
    [],
    {
      live: true,
      sessionInfo: { id: sessionA },
      getGate: gate.promise,
    },
  )
  const dispose = await registerCompactionHooks(context, {})
  try {
    await hooks.dispatch("compaction", draft())
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    const ended = emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    await getStarted
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toHaveLength(1)
    gate.resolve()
    await ended
    expect(switchAgentCalls).toEqual([{ sessionID: sessionA, agent: "build" }])
    expect(switchModelCalls).toEqual([{ sessionID: sessionA, model: { providerID: "openai", id: "gpt-5.4" } }])
  } finally {
    gate.resolve()
    await dispose?.()
  }
})

test("consumes the pending continuation on a prompt arriving during a slow selection restore", async () => {
  const gate = Promise.withResolvers<void>()
  const { context, hooks, emit, getStarted, syntheticCalls } = fixture({}, true, [], {
    live: true,
    sessionInfo: { id: sessionA },
    getGate: gate.promise,
  })
  const dispose = await registerCompactionHooks(context, {})
  try {
    await hooks.dispatch("compaction", draft())
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    const ended = emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    await getStarted
    await dispatchPrompt(hooks, "Take over this turn")
    gate.resolve()
    await ended
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toEqual([])
  } finally {
    gate.resolve()
    await dispose?.()
  }
})

test("keeps host-preserved compaction selection without session switches", async () => {
  const { context, hooks, emit, switchAgentCalls, switchModelCalls } = fixture({}, true, [], { live: true })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await hooks.dispatch("compaction", draft())
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "manual" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "manual" } })
    expect(switchAgentCalls).toEqual([])
    expect(switchModelCalls).toEqual([])
  } finally {
    await dispose?.()
  }
})

test("does not checkpoint the compaction agent", async () => {
  const { context, hooks, emit, switchAgentCalls, switchModelCalls } = fixture({}, true, [], {
    live: true,
    sessionInfo: { id: sessionA },
  })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await hooks.dispatch("compaction", { ...draft(), agent: Agent.ID.make("compaction") })
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    expect(switchAgentCalls).toEqual([])
    expect(switchModelCalls).toEqual([])
  } finally {
    await dispose?.()
  }
})

test.each([
  [
    "the compaction agent owns the session",
    { id: sessionA, agent: "compaction", model: { providerID: "openai", id: "gpt-5.4" } },
    true,
    false,
  ],
  ["the session model is missing", { id: sessionA, agent: "build" }, false, true],
] as const)(
  "restores only the missing selection part when %s",
  async (_name, sessionInfo, expectAgent, expectModel) => {
    const { context, hooks, emit, switchAgentCalls, switchModelCalls } = fixture({}, true, [], {
      live: true,
      sessionInfo,
    })
    const dispose = await opencodeV2Server.setup(context)
    try {
      await hooks.dispatch("compaction", draft())
      await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "manual" } })
      await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "manual" } })
      expect(switchAgentCalls).toHaveLength(expectAgent ? 1 : 0)
      expect(switchModelCalls).toHaveLength(expectModel ? 1 : 0)
    } finally {
      await dispose?.()
    }
  },
)

test("does not overwrite a different valid session selection after compaction", async () => {
  const { context, hooks, emit, switchAgentCalls, switchModelCalls } = fixture({}, true, [], {
    live: true,
    sessionInfo: { id: sessionA, agent: "plan", model: { providerID: "openai", id: "gpt-4o" } },
  })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await hooks.dispatch("compaction", draft())
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "manual" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "manual" } })
    expect(switchAgentCalls).toEqual([])
    expect(switchModelCalls).toEqual([])
  } finally {
    await dispose?.()
  }
})

test("clears the checkpoint after failed compaction and session deletion", async () => {
  for (const cleanup of ["failed", "deleted"] as const) {
    const { context, hooks, emit, switchAgentCalls, switchModelCalls } = fixture({}, true, [], {
      live: true,
      sessionInfo: { id: sessionA },
    })
    const dispose = await opencodeV2Server.setup(context)
    try {
      await hooks.dispatch("compaction", draft())
      if (cleanup === "failed") {
        await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
        await emit({
          type: "session.compaction.failed",
          data: { sessionID: sessionA, reason: "auto", error: { type: "aborted" } },
        })
      } else {
        await emit({ type: "session.deleted", data: { sessionID: sessionA } })
      }
      await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
      expect(switchAgentCalls).toEqual([])
      expect(switchModelCalls).toEqual([])
    } finally {
      await dispose?.()
    }
  }
})

test("rolls back hook registrations on setup failure and aggregates cleanup errors idempotently", async () => {
  const disposed: string[] = []
  const makeContext = (options: { failAt?: string; failDispose?: string[] }) =>
    ({
      location: { directory: tmpdir(), workspaceID: undefined },
      session: {
        async get() {
          return { id: sessionA }
        },
        async switchAgent() {},
        async switchModel() {},
        async context() {
          return []
        },
        async synthetic() {
          throw new Error("Unexpected plugin synthetic admission")
        },
        async hook(name: string) {
          if (name === options.failAt) throw new Error(`fixture ${name} hook failed`)
          return {
            async dispose() {
              disposed.push(name)
              if (options.failDispose?.includes(name)) throw new Error(`fixture ${name} dispose failed`)
            },
          }
        },
      },
      event: {
        async *subscribe({ signal }: { signal: AbortSignal }) {
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
        },
      },
    }) as unknown as Plugin.Context

  await expect(registerCompactionHooks(makeContext({ failAt: "prompt" }), {})).rejects.toThrow(
    "fixture prompt hook failed",
  )
  expect(disposed).toEqual(["compaction"])

  disposed.length = 0
  const cleanup = await registerCompactionHooks(makeContext({ failDispose: ["compaction", "experimental.idle"] }), {})
  if (!cleanup) throw new Error("Expected compaction cleanup")
  const cleanupError = await Promise.resolve(cleanup()).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(cleanupError).toBeInstanceOf(AggregateError)
  expect((cleanupError as AggregateError).errors.map((error: Error) => error.message)).toEqual([
    "fixture compaction dispose failed",
    "fixture experimental.idle dispose failed",
  ])
  await cleanup()
})

test("attempts both selection restores and keeps continuation behavior when switches fail", async () => {
  const { context, hooks, emit, syntheticCalls, switchAgentCalls, switchModelCalls } = fixture({}, true, [], {
    live: true,
    sessionInfo: { id: sessionA },
    switchAgentError: new Error("fixture agent switch failed"),
    switchModelError: new Error("fixture model switch failed"),
  })
  const dispose = await opencodeV2Server.setup(context)
  try {
    await hooks.dispatch("compaction", draft())
    await emit({ type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } })
    await emit({ type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } })
    expect(switchAgentCalls).toHaveLength(1)
    expect(switchModelCalls).toHaveLength(1)
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toHaveLength(1)
  } finally {
    await dispose?.()
  }
})
