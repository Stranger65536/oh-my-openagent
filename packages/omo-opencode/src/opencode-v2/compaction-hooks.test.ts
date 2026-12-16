import { expect, onTestFinished, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, type Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionIdle, SessionPrompt } from "@opencode/plugin/promise/session"
import { _flushForTesting, _resetLoggerForTesting, _setLoggerForTesting } from "../shared/logger"
import { createMcpTestHost } from "./mcp-test-host"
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
}

function fixture(config: unknown = {}, experimentalV2 = true, events: FixtureEvent[] = [], options: FixtureOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-compaction-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }))

  const contextCalls: string[] = []
  const getCalls: string[] = []
  const syntheticCalls: SyntheticInput[] = []
  const hooks = createSessionHookTestHost(async ({ sessionID }) => {
    contextCalls.push(sessionID)
    if (options.contextError) throw options.contextError
    return (options.transcript ?? []) as Stored[]
  })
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
        if (options.getError) throw options.getError
        const value = typeof options.sessionInfo === "function" ? options.sessionInfo(sessionID) : options.sessionInfo
        return (value ?? { id: sessionID }) as SessionInfo
      },
      async synthetic(input: SyntheticInput) {
        syntheticCalls.push(input)
        if (options.synthetic) return options.synthetic(input)
        throw new Error("Unexpected plugin synthetic admission")
      },
      prompt() { throw new Error("Unexpected plugin prompt admission") },
      compact() { throw new Error("Unexpected plugin compaction admission") },
    },
    tool: createToolHookTestHost().tool,
    mcp: createMcpTestHost().mcp,
    agent: { async transform() { return { async dispose() {} } } },
    model: {
      async list() { return { data: [] } },
      async default() { return { data: undefined } },
    },
    event: {
      async *subscribe({ types, signal }: { types: string[]; signal: AbortSignal }) {
        if (!types.includes("session.compaction.ended")) return
        signal.addEventListener("abort", () => {
          stopped = true
          start.resolve()
          aborted.resolve()
          waiting?.()
          waiting = undefined
        }, { once: true })
        if (options.live) {
          while (!signal.aborted) {
            if (queue.length === 0) await new Promise<void>((resolve) => { waiting = resolve })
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
    syntheticCalls,
    contextCalls,
    getCalls,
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
        return readFileSync(logFile, "utf8").split("\n")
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
      { role: "assistant", content: [{ type: "compaction", provider: "openai", id: "cmp_fixture", encrypted: "opaque-fixture" }] },
    ],
    tools: {},
    options: { maxTokens: 100 },
  }
}

test("adds one compaction-only system directive and preserves the original draft payload", async () => {
  const { context, hooks } = fixture()
  const dispose = await opencodeV2Server.setup(context)
  try {
    const compaction = draft()
    const expected = structuredClone(compaction)
    await hooks.dispatch("compaction", compaction)
    await hooks.dispatch("compaction", compaction)
    expect(compaction.system.filter(({ text }) => text.startsWith(marker))).toHaveLength(1)
    expect(compaction.system[0]).toEqual(expected.system[0])
    expect(compaction.messages).toEqual(expected.messages)
    expect(compaction.options).toEqual(expected.options)
    expect(compaction.result).toBeUndefined()

    const primary = draft()
    await hooks.dispatch("context", primary)
    expect(primary).toEqual(expected)

    const resolved = { ...draft(), result: { summary: "Earlier plugin's result" } }
    await hooks.dispatch("compaction", resolved)
    expect(resolved).toEqual({ ...expected, result: { summary: "Earlier plugin's result" } })
  } finally {
    await dispose?.()
  }
})

test.each([
  ["preview off", {}, false],
  ["invalid config", { disabled_hooks: "invalid" }, true],
  ["hook disabled", { disabled_hooks: ["compaction-context-injector"] }, true],
] as const)("preserves the draft with %s", async (_name, config, experimentalV2) => {
  const { context, hooks, syntheticCalls } = fixture(config, experimentalV2)
  const dispose = await opencodeV2Server.setup(context)
  try {
    const compaction = draft()
    await hooks.dispatch("compaction", compaction)
    expect(compaction).toEqual(draft())
    await hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
    expect(syntheticCalls).toEqual([])
  } finally {
    await dispose?.()
  }
})

test("attributes compaction outcomes and following steps to the originating session and execution", async () => {
  const { context, observations } = fixture({}, true, [
    { type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } },
    { type: "session.compaction.started", data: { sessionID: sessionB, reason: "manual" } },
    { type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto", text: "omit summary text" } },
    { type: "session.compaction.failed", data: { sessionID: sessionB, reason: "manual", error: { type: "compaction.failed", message: "omit details" } } },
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
      { sessionID: sessionB, startEventID: "evt_1", reason: "manual", outcome: "failed", continuationSteps: 0, boundary: "session.compaction.failed", errorType: "compaction.failed" },
      { sessionID: sessionA, startEventID: "evt_0", reason: "auto", outcome: "completed", continuationSteps: 1, boundary: "session.execution.succeeded" },
      { sessionID: sessionB, startEventID: "evt_7", reason: "auto", outcome: "completed", continuationSteps: 0, boundary: "session.inbox.delivered" },
      { sessionID: sessionA, startEventID: "evt_12", reason: "manual", outcome: "interrupted", continuationSteps: 0, boundary: "session.execution.interrupted" },
      { sessionID: sessionA, startEventID: "evt_16", reason: "manual", outcome: "completed", continuationSteps: 0, boundary: "session.compaction.ended" },
      { sessionID: sessionB, startEventID: "evt_18", reason: "manual", outcome: "interrupted", continuationSteps: 0, boundary: "session.compaction.failed", errorType: "aborted" },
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
    [{
      type: "session.inbox.enqueued",
      data: {
        sessionID: sessionA,
        inboxID: "inbox_1",
        item: { type: "user", payload: { text: "follow-up" }, delivery: "steer" },
      },
    }],
  ],
  ["delivered input", [{ type: "session.inbox.delivered", data: { sessionID: sessionA, inboxID: "inbox_1" } }]],
  ["an interruption", [{ type: "session.execution.interrupted", data: { sessionID: sessionA, reason: "user" } }]],
  [
    "an execution failure",
    [{
      type: "session.execution.failed",
      data: { sessionID: sessionA, error: { type: "compaction.failed", message: "fixture failure" } },
    }],
  ],
  ["session deletion", [{ type: "session.deleted", data: { sessionID: sessionA } }]],
  ["a new manual compaction", [{ type: "session.compaction.started", data: { sessionID: sessionA, reason: "manual" } }]],
  [
    "a compaction failure",
    [{
      type: "session.compaction.failed",
      data: { sessionID: sessionA, reason: "auto", error: { type: "aborted" } },
    }],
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
    synthetic: () => { throw new Error("fixture synthetic rejection") },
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
