import { describe, expect, onTestFinished, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { Agent, Model } from "@opencode/plugin"
import type { SessionIdle, SessionPrompt } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { createGoalController } from "../hooks/goal/controller"
import { buildContinuationPrompt } from "../hooks/goal/prompt"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type StoredAssistant = Extract<Stored, { type: "assistant" }>
type StoredUser = Extract<Stored, { type: "user" }>
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]

const defaultConfig = { "[opencode]": { goal: { enabled: true } } }
const sessionA = "ses_a" as SessionPrompt["sessionID"]
const sessionB = "ses_b" as SessionPrompt["sessionID"]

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
    id: "msg_a1",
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

function completedTurn(text = "Ship it"): Stored[] {
  return [userMessage(text, 1), completedAssistant()]
}

function fixture(options: {
  config?: unknown
  experimentalV2?: boolean
  workspaceID?: string
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-goal-continue-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? defaultConfig))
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
      prompt() { throw new Error("Unexpected plugin prompt admission") },
      compact() { throw new Error("Unexpected plugin compaction admission") },
      command() { throw new Error("Unexpected plugin command admission") },
    },
    mcp: createMcpTestHost().mcp,
    agent: { async transform() { return { async dispose() {} } } },
    model: {
      async list() { return { data: [] } },
      async default() { return { data: undefined } },
    },
    event: { subscribe: events.subscribe },
  } as unknown as Plugin.Context

  const controller = createGoalController({ projectDir: directory })
  return {
    directory,
    context,
    hooks,
    events,
    controller,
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
    setSyntheticError(error?: Error) { syntheticError = error },
    setContextGate(sessionID: string) {
      const gate = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      contextGates.set(sessionID, gate)
      contextStarted.set(sessionID, started)
      return { gate, started: started.promise }
    },
    setSessionError(sessionID: string, error: Error) { sessionOverrides.set(sessionID, error) },
    setSession(sessionID: string, override: { parentID?: string; revert?: { messageID: string } }) { sessionOverrides.set(sessionID, override) },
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

function goalExists(directory: string, sessionID: string): boolean {
  return existsSync(join(directory, ".omo", "goal", `${encodeURIComponent(sessionID)}.json`))
}

function readMirror(directory: string, sessionID: string) {
  return JSON.parse(readFileSync(join(directory, ".omo", "ulw-loop", sessionID, "goals.json"), "utf8"))
}

describe("OpenCode 2 preview goal continuation", () => {
  test("#given preview off or gated config #when idle fires #then no continuation is admitted and goal state is untouched", async () => {
    const cases = [
      { label: "preview off", experimentalV2: false, config: defaultConfig, active: false },
      { label: "goal disabled", config: { "[opencode]": { goal: { enabled: false } } }, active: false },
      { label: "goal absent", config: { "[opencode]": {} }, active: false },
      { label: "invalid config", config: { "[opencode]": { goal: { enabled: true }, disabled_tools: "get_goal" } }, active: false },
      {
        label: "goal hook disabled",
        config: { "[opencode]": { goal: { enabled: true }, disabled_hooks: ["goal"] } },
        active: false,
      },
      { label: "non-local workspace", workspaceID: "wrk_fixture", config: defaultConfig, active: false },
    ] as const
    for (const spec of cases) {
      const host = await mounted({
        experimentalV2: "experimentalV2" in spec ? spec.experimentalV2 : undefined,
        config: spec.config,
        ...("workspaceID" in spec ? { workspaceID: spec.workspaceID } : {}),
      })
      host.stored.set(sessionA, completedTurn())
      const goal = host.controller.setGoal(sessionA, "Ship the preview")
      const before = readFileSync(join(host.directory, ".omo", "goal", `${sessionA}.json`), "utf8")
      await host.dispatchIdle(sessionA)
      expect(host.syntheticCalls, spec.label).toHaveLength(spec.active ? 1 : 0)
      expect(host.controller.getGoal(sessionA), spec.label).toEqual(goal)
      expect(readFileSync(join(host.directory, ".omo", "goal", `${sessionA}.json`), "utf8"), spec.label).toBe(before)
      await host.cleanup()
    }
  })

  test("#given goal.enabled #when idle fires #then one continuation is admitted", async () => {
    const host = await mounted()
    host.stored.set(sessionA, completedTurn())
    host.controller.setGoal(sessionA, "Ship the enabled preview")
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)
    await host.cleanup()
  })

  test("#given an active goal #when the session reaches an idle boundary #then one continuation prompt is admitted through the public synthetic inbox", async () => {
    const host = await mounted()
    host.stored.set(sessionA, completedTurn())
    const goal = host.controller.setGoal(sessionA, "Ship the V2 preview")
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA)

    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]).toMatchObject({
      sessionID: sessionA,
      text: buildContinuationPrompt(goal),
      delivery: "queue",
      resume: false,
      metadata: { source: "omo-goal", goalID: goal.id },
    })
    expect(host.syntheticCalls[0].description).toBeUndefined()
    expect(host.controller.getGoal(sessionA)?.status).toBe("active")
  })

  test("#given an active goal #when the idle hook is re-entered before admission settles #then only one continuation is admitted per boundary", async () => {
    const host = await mounted()
    host.stored.set(sessionA, completedTurn())
    host.controller.setGoal(sessionA, "Ship one per boundary")
    const gate = Promise.withResolvers<void>()
    const started = host.setSyntheticGate(gate)
    if (!started) throw new Error("Missing synthetic gate start signal")
    onTestFinished(() => host.cleanup())

    const first = host.dispatchIdle(sessionA)
    await started
    expect(host.syntheticCalls).toHaveLength(1)
    const second = host.dispatchIdle(sessionA)
    await second
    expect(host.syntheticCalls).toHaveLength(1)
    gate.resolve()
    await first
    expect(host.syntheticCalls).toHaveLength(1)

    host.setSyntheticGate(undefined)
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(2)
  })

  test("#when the goal is paused, complete, absent or bound to another session #then no continuation is admitted", async () => {
    const host = await mounted()
    host.stored.set(sessionA, completedTurn())
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.controller.setGoal(sessionA, "Paused goal")
    host.controller.pauseGoal(sessionA)
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.controller.setGoal(sessionA, "Completed goal")
    host.controller.markComplete(sessionA)
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    writeFileSync(
      join(host.directory, ".omo", "goal", `${sessionA}.json`),
      JSON.stringify({
        version: 1,
        goal: {
          id: "goal_foreign",
          sessionID: sessionB,
          objective: "Foreign goal",
          status: "active",
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      }),
    )
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)
  })

  test("#given the goal changes while transcript guards are pending #then the stale idle boundary does not admit a continuation", async () => {
    const host = await mounted()
    host.stored.set(sessionA, completedTurn())
    host.controller.setGoal(sessionA, "Ship with recheck")
    const { gate, started } = host.setContextGate(sessionA)
    onTestFinished(() => host.cleanup())

    const pending = host.dispatchIdle(sessionA)
    await started
    host.controller.pauseGoal(sessionA)
    gate.resolve()
    await pending

    expect(host.syntheticCalls).toHaveLength(0)
  })

  test("#given own background work versus descendant-owned background work #then own work defers continuation and descendant work is informational", async () => {
    const host = await mounted()
    host.stored.set(sessionA, completedTurn())
    host.controller.setGoal(sessionA, "Ship around background work")
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA, [
      { kind: "subagent", sessionID: sessionA, childSessionID: sessionB, agent: "explore", description: "fixture" },
    ])
    expect(host.syntheticCalls).toHaveLength(0)

    await host.dispatchIdle(sessionA, [
      { kind: "shell", sessionID: sessionA, shellID: "sh_1", command: "sleep 1" },
    ])
    expect(host.syntheticCalls).toHaveLength(0)

    await host.dispatchIdle(sessionA, [
      { kind: "shell", sessionID: sessionB, shellID: "sh_child", command: "sleep 1" },
    ])
    expect(host.syntheticCalls).toHaveLength(1)
  })

  test("#when session identity is missing or a child session #then continuation fails closed", async () => {
    const host = await mounted()
    host.stored.set(sessionA, completedTurn())
    host.stored.set(sessionB, completedTurn())
    host.controller.setGoal(sessionA, "Ship session A")
    host.controller.setGoal(sessionB, "Ship session B")
    onTestFinished(() => host.cleanup())

    host.setSessionError(sessionA, new Error("session deleted"))
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.setSession(sessionB, { parentID: sessionA })
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(0)
  })

  test("#when transcript fetch fails or the last assistant turn is aborted, errored or unresolved #then continuation is skipped and the goal stays active", async () => {
    const host = await mounted()
    const goal = host.controller.setGoal(sessionA, "Ship guarded")
    onTestFinished(() => host.cleanup())

    host.contextErrors.set(sessionA, new Error("db down"))
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)
    host.contextErrors.delete(sessionA)

    host.stored.set(sessionA, [
      userMessage("Ship it", 1),
      completedAssistant({ error: { type: "aborted", message: "aborted" } }),
    ])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.stored.set(sessionA, [
      userMessage("Ship it", 1),
      completedAssistant({ error: { type: "api_error", message: "provider failed" } }),
    ])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.stored.set(sessionA, [
      userMessage("Ship it", 1),
      completedAssistant({
        finish: "tool-calls",
        content: [{ type: "tool", id: "call_q", name: "question", state: { status: "running", input: {}, metadata: {} }, time: { created: 1 } }],
      }),
    ])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    host.stored.set(sessionA, [
      userMessage("Ship it", 1),
      completedAssistant({
        finish: "tool-calls",
        content: [{ type: "tool", id: "call_r", name: "read", state: { status: "running", input: {}, metadata: {} }, time: { created: 1 } }],
      }),
    ])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)
    expect(host.controller.getGoal(sessionA)?.id).toBe(goal.id)
    expect(host.controller.getGoal(sessionA)?.status).toBe("active")
  })

  test("#given completed tool calls #when the session goes idle #then the continuation is admitted", async () => {
    const host = await mounted()
    host.stored.set(sessionA, [
      userMessage("Ship it", 1),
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
    host.controller.setGoal(sessionA, "Ship after tools")
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)
  })

  test("#given a literal /stop-continuation prompt #when it arrives #then only that session goal is cleared and later idle does not continue", async () => {
    const host = await mounted()
    host.stored.set(sessionA, completedTurn())
    host.stored.set(sessionB, completedTurn())
    host.controller.setGoal(sessionA, "Ship A")
    host.controller.setGoal(sessionB, "Ship B")
    onTestFinished(() => host.cleanup())

    await host.dispatchPrompt(sessionA, "/stop-continuation")
    expect(host.controller.getGoal(sessionA)).toBeNull()
    expect(goalExists(host.directory, sessionA)).toBe(false)
    expect(readMirror(host.directory, sessionA)).toMatchObject({ version: 1, goals: [] })
    expect(host.controller.getGoal(sessionB)?.objective).toBe("Ship B")

    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0].sessionID).toBe(sessionB)

    host.controller.setGoal(sessionA, "Ship A again")
    await host.dispatchPrompt(sessionA, "  /STOP-CONTINUATION trailing args")
    expect(host.controller.getGoal(sessionA)).toBeNull()
  })

  test("#given prose or code that mentions /stop-continuation #when the prompt arrives #then the goal stays active and continuation is admitted", async () => {
    const host = await mounted()
    host.stored.set(sessionB, completedTurn())
    host.controller.setGoal(sessionB, "Ship B")
    onTestFinished(() => host.cleanup())

    await host.dispatchPrompt(sessionB, "Explain ```/stop-continuation``` without running it.")
    expect(host.controller.getGoal(sessionB)?.objective).toBe("Ship B")
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)
  })

  test("#given an unhandled stored stop message after the goal #when idle fires #then the goal is cleared and continuation is skipped", async () => {
    const host = await mounted()
    const goal = host.controller.setGoal(sessionA, "Ship stale goal")
    host.stored.set(sessionA, [
      userMessage("Ship it", 1),
      completedAssistant(),
      userMessage("/stop-continuation", goal.updatedAt * 1000 + 1_000, "msg_stop"),
      completedAssistant({ id: "msg_a2" }),
    ])
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)
    expect(host.controller.getGoal(sessionA)).toBeNull()
  })

  test("#given a trailing literal stop with a small fixture timestamp #when idle fires #then the stop still blocks continuation", async () => {
    const host = await mounted()
    host.controller.setGoal(sessionA, "Ship with fixture timestamp")
    host.stored.set(sessionA, [
      userMessage("Ship it", 1),
      completedAssistant({ id: "msg_a1" }),
      userMessage("/stop-continuation", 2, "msg_stop_small"),
      completedAssistant({ id: "msg_a2" }),
    ])
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)
    expect(host.controller.getGoal(sessionA)).toBeNull()
  })

  test("#given a goal created after a stored stop message or after a handled stop prompt #then continuation is allowed", async () => {
    const host = await mounted()
    let goal = host.controller.setGoal(sessionA, "New goal after old stop")
    host.stored.set(sessionA, [
      userMessage("/stop-continuation", (goal.updatedAt - 10) * 1000, "msg_old_stop"),
      userMessage("Ship the new goal", 1),
      completedAssistant(),
    ])
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)

    await host.dispatchPrompt(sessionA, "/stop-continuation", "msg_handled_stop")
    expect(host.controller.getGoal(sessionA)).toBeNull()
    goal = host.controller.setGoal(sessionA, "Goal after handled stop")
    host.stored.set(sessionA, [
      userMessage("/stop-continuation", Date.now(), "msg_handled_stop"),
      completedAssistant(),
    ])
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(2)
    expect(host.controller.getGoal(sessionA)?.id).toBe(goal.id)
  })

  test("#given reverted stop, error, aborted, unresolved or skip-agent turns after a staged revert boundary #when idle fires #then the visible completed turn admits continuation and the goal stays active", async () => {
    const host = await mounted()
    onTestFinished(() => host.cleanup())
    const cases: Array<{ sessionID: SessionPrompt["sessionID"]; messages: Stored[]; boundary: string }> = [
      {
        sessionID: "ses_reverted_stop" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Start", 1),
          completedAssistant({ id: "msg_stop_a1" }),
          userMessage("/stop-continuation", 2, "msg_stop_boundary"),
          completedAssistant({ id: "msg_stop_a2" }),
        ],
        boundary: "msg_stop_boundary",
      },
      {
        sessionID: "ses_reverted_error" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Start", 1),
          completedAssistant({ id: "msg_error_a1" }),
          completedAssistant({
            id: "msg_error_boundary",
            error: { type: "api_error", message: "reverted failure" },
          }),
        ],
        boundary: "msg_error_boundary",
      },
      {
        sessionID: "ses_reverted_aborted" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Start", 1),
          completedAssistant({ id: "msg_abort_a1" }),
          completedAssistant({
            id: "msg_abort_boundary",
            error: { type: "aborted", message: "reverted abort" },
          }),
        ],
        boundary: "msg_abort_boundary",
      },
      {
        sessionID: "ses_reverted_finish_error" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Start", 1),
          completedAssistant({ id: "msg_finish_a1" }),
          completedAssistant({ id: "msg_finish_boundary", finish: "error" }),
        ],
        boundary: "msg_finish_boundary",
      },
      {
        sessionID: "ses_reverted_question" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Start", 1),
          completedAssistant({ id: "msg_question_a1" }),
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
        sessionID: "ses_reverted_running_tool" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Start", 1),
          completedAssistant({ id: "msg_running_a1" }),
          completedAssistant({
            id: "msg_running_boundary",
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
        ],
        boundary: "msg_running_boundary",
      },
      {
        sessionID: "ses_reverted_skip_agent" as SessionPrompt["sessionID"],
        messages: [
          userMessage("Start", 1),
          completedAssistant({ id: "msg_skip_a1" }),
          completedAssistant({ id: "msg_skip_boundary", agent: Agent.ID.make("prometheus") }),
        ],
        boundary: "msg_skip_boundary",
      },
    ]

    const goals = new Map<string, { id: string; objective: string }>()
    for (const spec of cases) {
      const goal = host.controller.setGoal(spec.sessionID, `Ship ${spec.sessionID}`)
      goals.set(spec.sessionID, goal)
      host.stored.set(spec.sessionID, spec.messages)
      host.setSession(spec.sessionID, { revert: { messageID: spec.boundary } })
    }
    for (const spec of cases) {
      await host.dispatchIdle(spec.sessionID)
    }

    expect(host.syntheticCalls).toHaveLength(cases.length)
    expect(host.syntheticCalls.map((call) => call.sessionID)).toEqual(cases.map((spec) => spec.sessionID))
    for (const spec of cases) {
      const goal = goals.get(spec.sessionID)
      expect(host.controller.getGoal(spec.sessionID)?.id, spec.sessionID).toBe(goal?.id)
      expect(host.controller.getGoal(spec.sessionID)?.objective, spec.sessionID).toBe(goal?.objective)
      expect(host.controller.getGoal(spec.sessionID)?.status, spec.sessionID).toBe("active")
    }
  })

  test("#given a visible stored stop before the staged revert boundary #when idle fires #then the goal is cleared and no continuation is admitted", async () => {
    const host = await mounted()
    const goal = host.controller.setGoal(sessionA, "Ship visible stop")
    host.stored.set(sessionA, [
      userMessage("Ship it", 1),
      completedAssistant({ id: "msg_a1" }),
      userMessage("/stop-continuation", goal.updatedAt * 1000 + 1_000, "msg_stop_visible"),
      completedAssistant({ id: "msg_revert_boundary" }),
    ])
    host.setSession(sessionA, { revert: { messageID: "msg_revert_boundary" } })
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA)

    expect(host.syntheticCalls).toHaveLength(0)
    expect(host.controller.getGoal(sessionA)).toBeNull()
  })

  test("#given a staged revert boundary missing from the transcript #when idle fires #then continuation fails closed and the goal stays active", async () => {
    const host = await mounted()
    const goal = host.controller.setGoal(sessionA, "Ship missing boundary")
    host.stored.set(sessionA, completedTurn())
    host.setSession(sessionA, { revert: { messageID: "msg_missing" } })
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA)

    expect(host.syntheticCalls).toHaveLength(0)
    expect(host.controller.getGoal(sessionA)).toEqual(goal)
    expect(goalExists(host.directory, sessionA)).toBe(true)
  })

  test("#given staged revert sessions #when idle and cleanup run #then revert handling is session-isolated and stops after cleanup", async () => {
    const host = await mounted()
    const goalA = host.controller.setGoal(sessionA, "Ship A with reverted stop")
    const goalB = host.controller.setGoal(sessionB, "Ship B with missing boundary")
    host.stored.set(sessionA, [
      userMessage("Ship A", 1),
      completedAssistant({ id: "msg_a1" }),
      userMessage("/stop-continuation", 2, "msg_a_stop"),
      completedAssistant({ id: "msg_a2" }),
    ])
    host.setSession(sessionA, { revert: { messageID: "msg_a_stop" } })
    host.stored.set(sessionB, completedTurn())
    host.setSession(sessionB, { revert: { messageID: "msg_missing_b" } })
    onTestFinished(() => host.cleanup())

    await host.dispatchIdle(sessionA)
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.sessionID).toBe(sessionA)
    expect(host.controller.getGoal(sessionA)?.id).toBe(goalA.id)
    expect(host.controller.getGoal(sessionB)?.id).toBe(goalB.id)
    expect(host.controller.getGoal(sessionB)?.status).toBe("active")

    await host.cleanup()
    expect(host.events.subscriberCount()).toBe(0)
    await host.dispatchIdle(sessionA)
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.controller.getGoal(sessionA)?.status).toBe("active")
    expect(host.controller.getGoal(sessionB)?.status).toBe("active")
  })

  test("#when a session is deleted #then its goal and state are cleared without touching another session", async () => {
    const host = await mounted()
    host.stored.set(sessionA, completedTurn())
    host.stored.set(sessionB, completedTurn())
    host.controller.setGoal(sessionA, "Ship A")
    host.controller.setGoal(sessionB, "Ship B")
    onTestFinished(() => host.cleanup())

    await host.events.emitAndWait({ type: "session.deleted", data: { sessionID: sessionA } })
    expect(host.controller.getGoal(sessionA)).toBeNull()
    expect(readMirror(host.directory, sessionA)).toMatchObject({ version: 1, goals: [] })
    expect(host.controller.getGoal(sessionB)?.objective).toBe("Ship B")

    host.controller.setGoal(sessionA, "Recreated after delete")
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)
    await host.dispatchIdle(sessionB)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0].sessionID).toBe(sessionB)
  })

  test("#when synthetic admission fails #then the idle hook does not reject and the goal stays active for the next boundary", async () => {
    const host = await mounted()
    host.stored.set(sessionA, completedTurn())
    host.controller.setGoal(sessionA, "Retry on next boundary")
    host.setSyntheticError(new Error("inbox unavailable"))
    onTestFinished(() => host.cleanup())

    await expect(host.dispatchIdle(sessionA)).resolves.toBeUndefined()
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.controller.getGoal(sessionA)?.status).toBe("active")

    host.setSyntheticError(undefined)
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(2)
  })

  test("#when the preview cleans up #then its idle and prompt hooks are disposed and the event watcher is closed", async () => {
    const host = await mounted()
    host.stored.set(sessionA, completedTurn())
    host.controller.setGoal(sessionA, "Ship cleanup")
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)

    await host.cleanup()
    expect(host.events.subscriberCount()).toBe(0)
    await host.dispatchIdle(sessionA)
    await host.dispatchPrompt(sessionA, "/stop-continuation")
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.controller.getGoal(sessionA)?.status).toBe("active")
  })
})
