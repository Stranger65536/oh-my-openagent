import { describe, expect, onTestFinished, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { Agent, Model } from "@opencode/plugin"
import type { SessionIdle, SessionPrompt } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { createBoulderState, getBoulderFilePath, readBoulderState, writeBoulderState } from "../features/boulder-state"
import { createGoalController } from "../hooks/goal/controller"
import { createContinuationStopState } from "./continuation-stop-state"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { registerStopContinuation } from "./stop-continuation"
import { isolateAgentDiscoveryEnv } from "./test-agent-env"
import { createToolHookTestHost } from "./tool-hook-test-host"

type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type StoredAssistant = Extract<Stored, { type: "assistant" }>
type StoredUser = Extract<Stored, { type: "user" }>
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]

const defaultConfig = { "[opencode]": { goal: { enabled: true } } }
const sessionA = "ses_stop_a" as SessionPrompt["sessionID"]
const sessionB = "ses_stop_b" as SessionPrompt["sessionID"]
const pendingTodos = [{ content: "Alpha pending task", status: "pending" }]

function userMessage(text: string, created = 1, id = `msg_u_${created}`): Stored {
  return unsafeTestValue<StoredUser>({ id, type: "user", text, time: { created } })
}

function todoAssistant(id: string, todos: unknown[]): Stored {
  return unsafeTestValue<StoredAssistant>({
    id,
    type: "assistant",
    agent: Agent.ID.make("build"),
    model: Model.Ref.parse("openai/gpt-5.4"),
    time: { created: 10, completed: 20 },
    finish: "tool-calls",
    content: [
      {
        id: `${id}:todo`,
        type: "tool",
        name: "todowrite",
        state: {
          status: "completed",
          input: { todos },
          content: [{ type: "text", text: "Todos updated" }],
        },
      },
    ],
  })
}

function completedAssistant(overrides: Partial<StoredAssistant> = {}): Stored {
  return unsafeTestValue<StoredAssistant>({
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

function todoTurn(): Stored[] {
  return [userMessage("Ship it", 1), todoAssistant("msg_a1", pendingTodos), completedAssistant()]
}

function fixture(
  options: {
    config?: unknown | null
    experimentalV2?: boolean
    workspaceID?: string
  } = {},
) {
  const env = isolateAgentDiscoveryEnv()
  const root = mkdtempSync(join(tmpdir(), "omo-v2-stop-continuation-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  if (options.config !== null) {
    writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? defaultConfig))
  }
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true })
    env.cleanup()
  })

  const stored = new Map<string, Stored[]>()
  const syntheticCalls: SyntheticInput[] = []
  const hooks = createSessionHookTestHost(async ({ sessionID }) => stored.get(String(sessionID)) ?? [])
  const tools = createToolHookTestHost()
  const events = createEventBusTestHost({ directory })
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.experimentalV2 ?? true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: {
      ...hooks.session,
      async get({ sessionID }: { sessionID: string }) {
        return unsafeTestValue<SessionInfo>({
          id: sessionID,
          time: { created: 1, updated: 1 },
          cost: 0,
          tokens: {},
          location: { directory },
        })
      },
      async synthetic(input: SyntheticInput) {
        syntheticCalls.push(input)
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
    event: events.event,
  } as unknown as Plugin.Context

  const controller = createGoalController({ projectDir: directory })
  return {
    directory,
    context,
    hooks,
    events,
    stored,
    syntheticCalls,
    controller,
    seedBoulder(sessionID: string = sessionA) {
      writeBoulderState(directory, createBoulderState(join(directory, "plan.md"), sessionID, "atlas"))
    },
    goalExists(sessionID: string = sessionA) {
      return existsSync(join(directory, ".omo", "goal", `${encodeURIComponent(sessionID)}.json`))
    },
    readMirror(sessionID: string = sessionA) {
      return JSON.parse(readFileSync(join(directory, ".omo", "ulw-loop", sessionID, "goals.json"), "utf8"))
    },
    dispatchPrompt(sessionID: SessionPrompt["sessionID"], text: string, messageID = "msg_1") {
      const event: SessionPrompt = {
        sessionID,
        messageID: messageID as SessionPrompt["messageID"],
        prompt: { text },
        delivery: "queue",
      }
      return { event, run: hooks.dispatch("prompt", event) }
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

describe("OpenCode 2 preview raw /stop-continuation", () => {
  test("#given active goal, boulder and pending todos #when raw /stop-continuation arrives #then side effects stop continuation and the next prompt stays normal", async () => {
    // given
    const host = await mounted()
    host.stored.set(sessionA, todoTurn())
    host.seedBoulder()
    host.controller.setGoal(sessionA, "Ship before stop")
    expect(readBoulderState(host.directory)).not.toBeNull()

    // when
    const stop = host.dispatchPrompt(sessionA, "/stop-continuation")
    await stop.run

    // then
    expect(stop.event.prompt.text).toBe("/stop-continuation")
    expect(readBoulderState(host.directory)).toBeNull()
    expect(existsSync(getBoulderFilePath(host.directory))).toBe(false)
    expect(host.controller.getGoal(sessionA)).toBeNull()
    expect(host.goalExists(sessionA)).toBe(false)
    expect(host.readMirror(sessionA)).toMatchObject({ version: 1, goals: [] })

    await host.dispatchIdle(sessionA)
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    const next = host.dispatchPrompt(sessionA, "Continue with the next request", "msg_2")
    await next.run
    expect(next.event.prompt.text).toBe("Continue with the next request")
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)

    await host.dispatchPrompt(sessionA, "/ulw-execute plan", "msg_3").run
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)
  })

  test("#given preview off, invalid config or non-local workspace #when raw /stop-continuation arrives #then V2 side effects do not run", async () => {
    const cases = [
      { label: "preview off", experimentalV2: false, config: defaultConfig },
      {
        label: "invalid config",
        config: { "[opencode]": { goal: { enabled: true }, disabled_tools: "get_goal" } },
      },
      { label: "non-local workspace", config: defaultConfig, workspaceID: "wrk_fixture" },
    ] as const
    for (const spec of cases) {
      // given
      const host = await mounted({
        experimentalV2: "experimentalV2" in spec ? spec.experimentalV2 : undefined,
        config: spec.config,
        ...("workspaceID" in spec ? { workspaceID: spec.workspaceID } : {}),
      })
      host.seedBoulder()
      host.controller.setGoal(sessionA, "Ship gated")

      // when
      const stop = host.dispatchPrompt(sessionA, "/stop-continuation")
      await stop.run

      // then
      expect(readBoulderState(host.directory), spec.label).not.toBeNull()
      expect(host.controller.getGoal(sessionA)?.status, spec.label).toBe("active")
      expect(host.goalExists(sessionA), spec.label).toBe(true)
      expect(stop.event.prompt.text, spec.label).toBe("/stop-continuation")
      await host.cleanup()
    }
  })

  test("#given no omo config file #when raw /stop-continuation arrives #then boulder and todo continuation still stop", async () => {
    // given
    const host = await mounted({ config: null })
    host.stored.set(sessionA, todoTurn())
    host.seedBoulder()

    // when
    const stop = host.dispatchPrompt(sessionA, "/stop-continuation")
    await stop.run

    // then
    expect(stop.event.prompt.text).toBe("/stop-continuation")
    expect(readBoulderState(host.directory)).toBeNull()
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)
  })

  test("#given goal is absent #when raw /stop-continuation arrives #then boulder and todo continuation still stop", async () => {
    // given
    const host = await mounted({ config: { "[opencode]": {} } })
    host.stored.set(sessionA, todoTurn())
    host.seedBoulder()

    // when
    const stop = host.dispatchPrompt(sessionA, "/stop-continuation")
    await stop.run

    // then
    expect(stop.event.prompt.text).toBe("/stop-continuation")
    expect(readBoulderState(host.directory)).toBeNull()
    expect(host.goalExists(sessionA)).toBe(false)
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(0)
  })

  test("#given goal enabled #when /stop-continuation arrives with prose or internal text #then only the literal stop runs side effects", async () => {
    // given
    const host = await mounted()
    host.seedBoulder()
    host.controller.setGoal(sessionA, "Ship literal")

    // when
    const prose = host.dispatchPrompt(sessionA, "Explain ```/stop-continuation``` without running it.", "msg_prose")
    await prose.run
    const internal = host.dispatchPrompt(sessionA, "<!-- OMO_INTERNAL_INITIATOR --> /stop-continuation", "msg_int")
    await internal.run

    // then
    expect(readBoulderState(host.directory)).not.toBeNull()
    expect(host.controller.getGoal(sessionA)?.status).toBe("active")
    expect(prose.event.prompt.text).toBe("Explain ```/stop-continuation``` without running it.")
    expect(internal.event.prompt.text).toBe("<!-- OMO_INTERNAL_INITIATOR --> /stop-continuation")
  })

  test("#given session A stopped #when session B is idle #then stop state is isolated per session", async () => {
    // given
    const host = await mounted()
    host.stored.set(sessionA, todoTurn())
    host.stored.set(sessionB, todoTurn())

    // when
    await host.dispatchPrompt(sessionA, "/stop-continuation").run
    await host.dispatchIdle(sessionB)

    // then
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.sessionID).toBe(sessionB)
    await host.dispatchIdle(sessionA)
    expect(host.syntheticCalls).toHaveLength(1)
  })

  test("#given cleanup #when it runs twice #then the prompt hook is removed and is idempotent", async () => {
    // given
    const host = await mounted()
    host.seedBoulder()

    // when
    await host.cleanup()
    await host.cleanup()
    await host.dispatchPrompt(sessionA, "/stop-continuation").run

    // then
    expect(readBoulderState(host.directory)).not.toBeNull()
  })

  test("#given registration fails #when registerStopContinuation runs #then it rejects", async () => {
    // given
    const host = fixture()
    const context = unsafeTestValue<Pick<Plugin.Context, "location" | "session">>({
      location: host.context.location,
      session: {
        async hook() {
          throw new Error("hook registration failed")
        },
      },
    })

    // when / then
    await expect(
      registerStopContinuation(context, { goal: { enabled: true } } as OhMyOpenCodeConfig, {
        continuationStopState: createContinuationStopState(),
      }),
    ).rejects.toThrow("hook registration failed")
  })
})
