import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionPrompt } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { AUTO_SLASH_COMMAND_TAG_OPEN } from "../hooks/auto-slash-command/constants"
import { createGoalController } from "../hooks/goal/controller"
import type { LoadedSkill } from "../features/opencode-skill-loader"
import * as skillContext from "../plugin/skill-context"
import { createEventBusTestHost } from "./event-bus-test-host"
import { registerGoalCommand } from "./goal-command"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type StoredUser = Extract<Stored, { type: "user" }>
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>

const sessionA = "ses_goal_cmd_a" as SessionPrompt["sessionID"]
const sessionB = "ses_goal_cmd_b" as SessionPrompt["sessionID"]
const defaultConfig = { "[opencode]": { goal: { enabled: true } } }
const defaultGoalConfig = {
  "[opencode]": { goal: { enabled: true }, default_mode: { goal: true } },
}
let messageSequence = 0

function nextMessageID(): SessionPrompt["messageID"] {
  return `msg_goal_cmd_${++messageSequence}` as SessionPrompt["messageID"]
}

function promptEvent(
  text: string,
  options: { sessionID?: SessionPrompt["sessionID"]; messageID?: SessionPrompt["messageID"] } = {},
): SessionPrompt {
  return {
    sessionID: options.sessionID ?? sessionA,
    messageID: options.messageID ?? nextMessageID(),
    prompt: { text },
    delivery: "queue",
  } as SessionPrompt
}

function userMessage(text: string, created = 1, id = `msg_user_${created}`): Stored {
  return unsafeTestValue<StoredUser>({ id, type: "user", text, time: { created } })
}

function mockEmptySkills() {
  const spy = spyOn(skillContext, "createSkillContext").mockResolvedValue(
    unsafeTestValue({
      mergedSkills: [] as LoadedSkill[],
      availableSkills: [],
      browserProvider: "playwright",
      disabledSkills: new Set(),
    }),
  )
  onTestFinished(() => spy.mockRestore())
  return spy
}

function fixture(
  options: {
    config?: unknown
    experimentalV2?: boolean
    workspaceID?: string
    stored?: Map<string, Stored[]>
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-goal-command-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? defaultConfig))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))

  const stored = options.stored ?? new Map<string, Stored[]>()
  const sessionOverrides = new Map<string, { parentID?: string } | Error>()
  const contextErrors = new Map<string, Error>()
  const hooks = createSessionHookTestHost(async ({ sessionID }) => {
    const id = String(sessionID)
    const failure = contextErrors.get(id)
    if (failure) throw failure
    return stored.get(id) ?? []
  })
  const tools = createToolHookTestHost()
  const events = createEventBusTestHost({ directory })
  const session = {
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
    prompt() {
      throw new Error("Unexpected plugin prompt admission")
    },
    synthetic() {
      throw new Error("Unexpected plugin synthetic admission")
    },
    compact() {
      throw new Error("Unexpected plugin compaction admission")
    },
    command() {
      throw new Error("Unexpected plugin command admission")
    },
  }
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.experimentalV2 ?? true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session,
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
    stored,
    hooks,
    events,
    context,
    controller,
    setSessionError(sessionID: string, error: Error) {
      sessionOverrides.set(sessionID, error)
    },
    setSession(sessionID: string, override: { parentID?: string }) {
      sessionOverrides.set(sessionID, override)
    },
    setContextError(sessionID: string, error: Error) {
      contextErrors.set(sessionID, error)
    },
  }
}

async function mounted(options: Parameters<typeof fixture>[0] = {}) {
  mockEmptySkills()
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

function goalFile(directory: string, sessionID: string): string {
  return join(directory, ".omo", "goal", `${encodeURIComponent(sessionID)}.json`)
}

function goalExists(directory: string, sessionID: string): boolean {
  return existsSync(goalFile(directory, sessionID))
}

function readMirror(directory: string, sessionID: string) {
  return JSON.parse(readFileSync(join(directory, ".omo", "ulw-loop", sessionID, "goals.json"), "utf8"))
}

describe("OpenCode 2 preview goal command", () => {
  test.each([
    { label: "preview off", experimentalV2: false, config: defaultGoalConfig },
    { label: "goal disabled", config: { "[opencode]": { goal: { enabled: false }, default_mode: { goal: true } } } },
    { label: "goal absent", config: { "[opencode]": { default_mode: { goal: true } } } },
    {
      label: "invalid config",
      config: { "[opencode]": { goal: { enabled: true }, disabled_tools: "get_goal" } },
    },
    {
      label: "goal hook disabled",
      config: { "[opencode]": { goal: { enabled: true }, disabled_hooks: ["goal"] } },
    },
    { label: "workspace sandbox", config: defaultGoalConfig, workspaceID: "wrk_fixture" },
  ])("#given $label #when a raw /goal prompt arrives #then no goal state changes", async (spec) => {
    // given
    const host = await mounted(spec)

    // when
    await host.hooks.dispatch("prompt", promptEvent("/goal Ship gated"))

    // then
    expect(goalExists(host.directory, sessionA)).toBe(false)
  })

  test("#given goal.enabled #when /goal <objective> arrives #then the goal is set once and auto-slash still expands", async () => {
    // given
    const host = await mounted()

    // when
    const event = promptEvent(" /goal Ship the dashboard ")
    await host.hooks.dispatch("prompt", event)

    // then
    expect(host.controller.getGoal(sessionA)).toMatchObject({
      sessionID: sessionA,
      objective: "Ship the dashboard",
      status: "active",
    })
    expect(readMirror(host.directory, sessionA).goals).toHaveLength(1)
    expect(event.prompt.text).toStartWith(`${AUTO_SLASH_COMMAND_TAG_OPEN}\n`)
    expect(event.prompt.text).toContain("/goal Command")
    expect(event.prompt.text).toContain("Ship the dashboard")
  })

  test("#given auto-slash-command disabled #when a multiline /goal objective arrives #then the full objective is stored", async () => {
    // given
    const host = await mounted({
      config: { "[opencode]": { goal: { enabled: true }, disabled_hooks: ["auto-slash-command"] } },
    })

    // when
    await host.hooks.dispatch("prompt", promptEvent(" /goal first line\nsecond line "))

    // then
    expect(host.controller.getGoal(sessionA)?.objective).toBe("first line\nsecond line")
  })

  test("#given an active goal #when /goal pause, resume, show and clear arrive #then transitions match V1", async () => {
    // given
    const host = await mounted({
      config: { "[opencode]": { goal: { enabled: true }, disabled_hooks: ["auto-slash-command"] } },
    })
    await host.hooks.dispatch("prompt", promptEvent("/goal Ship it"))
    const initialId = host.controller.getGoal(sessionA)?.id

    // when / then
    await host.hooks.dispatch("prompt", promptEvent("/goal pause"))
    expect(host.controller.getGoal(sessionA)?.status).toBe("paused")
    await host.hooks.dispatch("prompt", promptEvent("/GOAL RESUME"))
    expect(host.controller.getGoal(sessionA)?.status).toBe("active")
    const showEvent = promptEvent("/goal")
    await host.hooks.dispatch("prompt", showEvent)
    expect(host.controller.getGoal(sessionA)?.id).toBe(initialId)
    expect(host.controller.getGoal(sessionA)?.status).toBe("active")
    expect(showEvent.prompt.text).toBe("/goal")
    await host.hooks.dispatch("prompt", promptEvent("/goal clear"))
    expect(host.controller.getGoal(sessionA)).toBeNull()
    expect(goalExists(host.directory, sessionA)).toBe(false)
    expect(readMirror(host.directory, sessionA)).toMatchObject({ version: 1, goals: [] })
  })

  test("#given no active goal #when bare /goal arrives #then show has no side effect", async () => {
    // given
    const host = await mounted()

    // when
    const event = promptEvent("/goal")
    await host.hooks.dispatch("prompt", event)

    // then
    expect(goalExists(host.directory, sessionA)).toBe(false)
    expect(event.prompt.text).toStartWith(`${AUTO_SLASH_COMMAND_TAG_OPEN}\n`)
  })

  test.each(["ordinary request", "pause", "resume", "clear", "/goalkeeper"])(
    "#given goal enabled without default_mode #when ordinary chat %s arrives #then it is not a command",
    async (text) => {
      // given
      const host = await mounted()

      // when
      await host.hooks.dispatch("prompt", promptEvent(text))

      // then
      expect(goalExists(host.directory, sessionA)).toBe(false)
    },
  )

  test("#given an oversized explicit objective #when /goal arrives #then the error is logged and no goal is set", async () => {
    // given
    const host = await mounted()

    // when
    const event = promptEvent(`/goal ${"x".repeat(2001)}`)
    await expect(host.hooks.dispatch("prompt", event)).resolves.toBeUndefined()

    // then
    expect(goalExists(host.directory, sessionA)).toBe(false)
    expect(event.prompt.text).toStartWith(`${AUTO_SLASH_COMMAND_TAG_OPEN}\n`)
  })

  test("#given the same session and message ID #when /goal is dispatched twice #then side effects and expansion happen once", async () => {
    // given
    const host = await mounted()
    const messageID = nextMessageID()
    const first = promptEvent("/goal Ship once", { messageID })
    await host.hooks.dispatch("prompt", first)
    const initial = host.controller.getGoal(sessionA)
    const second = promptEvent("/goal Ship twice", { messageID })

    // when
    await host.hooks.dispatch("prompt", second)

    // then
    expect(host.controller.getGoal(sessionA)?.id).toBe(initial?.id)
    expect(host.controller.getGoal(sessionA)?.objective).toBe("Ship once")
    expect(second.prompt.text).toBe("/goal Ship twice")
  })

  test("#given an auto-slash-expanded payload #when it is dispatched again #then goal handling skips tagged text", async () => {
    // given
    const host = await mounted()
    const first = promptEvent("/goal Ship it")
    await host.hooks.dispatch("prompt", first)
    const initial = host.controller.getGoal(sessionA)

    // when
    await host.hooks.dispatch("prompt", promptEvent(first.prompt.text))

    // then
    expect(host.controller.getGoal(sessionA)?.id).toBe(initial?.id)
    expect(host.controller.getGoal(sessionA)?.objective).toBe("Ship it")
  })

  test("#given auto-slash-command disabled #when /goal arrives #then goal side effects still apply", async () => {
    // given
    const host = await mounted({
      config: { "[opencode]": { goal: { enabled: true }, disabled_hooks: ["auto-slash-command"] } },
    })

    // when
    const event = promptEvent("/goal Ship offline")
    await host.hooks.dispatch("prompt", event)

    // then
    expect(host.controller.getGoal(sessionA)?.objective).toBe("Ship offline")
    expect(event.prompt.text).toBe("/goal Ship offline")
  })

  test("#given goal disabled #when /goal arrives #then auto-slash still expands without goal state", async () => {
    // given
    const host = await mounted({ config: { "[opencode]": { goal: { enabled: false } } } })

    // when
    const event = promptEvent("/goal Ship no state")
    await host.hooks.dispatch("prompt", event)

    // then
    expect(goalExists(host.directory, sessionA)).toBe(false)
    expect(event.prompt.text).toStartWith(`${AUTO_SLASH_COMMAND_TAG_OPEN}\n`)
    expect(event.prompt.text).toContain("/goal Command")
  })

  test("#given default_mode.goal #when the first main-session message arrives #then the trimmed objective auto-starts", async () => {
    // given
    const host = await mounted({ config: defaultGoalConfig })

    // when
    const event = promptEvent("  short objective  ")
    await host.hooks.dispatch("prompt", event)

    // then
    expect(host.controller.getGoal(sessionA)).toMatchObject({
      sessionID: sessionA,
      objective: "short objective",
      status: "active",
    })
    expect(readMirror(host.directory, sessionA).goals).toHaveLength(1)
    expect(event.prompt.text).toBe("  short objective  ")
  })

  test("#given default_mode.goal #when a later or pre-existing session message arrives #then it is not auto-started", async () => {
    // given
    const host = await mounted({ config: defaultGoalConfig })
    await host.hooks.dispatch("prompt", promptEvent("first objective"))
    const initial = host.controller.getGoal(sessionA)
    host.stored.set(sessionA, [userMessage("first objective", 1)])
    host.stored.set(sessionB, [userMessage("old message", 1)])

    // when
    await host.hooks.dispatch("prompt", promptEvent("second objective", { sessionID: sessionA }))
    await host.hooks.dispatch("prompt", promptEvent("existing session objective", { sessionID: sessionB }))

    // then
    expect(host.controller.getGoal(sessionA)?.id).toBe(initial?.id)
    expect(host.controller.getGoal(sessionA)?.objective).toBe("first objective")
    expect(host.controller.getGoal(sessionB)).toBeNull()
  })

  test("#given default_mode.goal #when the first message is oversized #then it is skipped and consumes the first-message gate", async () => {
    // given
    const host = await mounted({ config: defaultGoalConfig })
    const oversized = promptEvent("x".repeat(2001))

    // when
    await expect(host.hooks.dispatch("prompt", oversized)).resolves.toBeUndefined()
    await host.hooks.dispatch("prompt", promptEvent("short later message"))

    // then
    expect(goalExists(host.directory, sessionA)).toBe(false)
    expect(oversized.prompt.text).toBe("x".repeat(2001))
  })

  test("#given default_mode.goal #when the session is a child or lookups fail #then auto-start fails closed", async () => {
    // given
    const host = await mounted({ config: defaultGoalConfig })
    host.setSession(sessionA, { parentID: "ses_parent" })
    host.setSessionError(sessionB, new Error("session lookup failed"))
    host.setContextError("ses_context_fail", new Error("context lookup failed"))

    // when
    await host.hooks.dispatch("prompt", promptEvent("child objective"))
    await expect(
      host.hooks.dispatch("prompt", promptEvent("lookup objective", { sessionID: sessionB })),
    ).resolves.toBeUndefined()
    await expect(
      host.hooks.dispatch(
        "prompt",
        promptEvent("context objective", { sessionID: "ses_context_fail" as SessionPrompt["sessionID"] }),
      ),
    ).resolves.toBeUndefined()

    // then
    expect(goalExists(host.directory, sessionA)).toBe(false)
    expect(goalExists(host.directory, sessionB)).toBe(false)
    expect(goalExists(host.directory, "ses_context_fail")).toBe(false)
  })

  test("#given default_mode.goal #when /goal is the first message #then it consumes the first-message gate", async () => {
    // given
    const host = await mounted({
      config: {
        "[opencode]": { goal: { enabled: true }, default_mode: { goal: true }, disabled_hooks: ["auto-slash-command"] },
      },
    })

    // when
    await host.hooks.dispatch("prompt", promptEvent("/goal Ship explicit"))
    await host.hooks.dispatch("prompt", promptEvent("later ordinary message"))

    // then
    expect(host.controller.getGoal(sessionA)?.objective).toBe("Ship explicit")
  })

  test("#given default_mode.goal #when /goal clear is the first message #then later ordinary chat is not auto-started", async () => {
    // given
    const host = await mounted({
      config: {
        "[opencode]": { goal: { enabled: true }, default_mode: { goal: true }, disabled_hooks: ["auto-slash-command"] },
      },
    })

    // when
    await host.hooks.dispatch("prompt", promptEvent("/goal clear"))
    await host.hooks.dispatch("prompt", promptEvent("later ordinary message"))

    // then
    expect(goalExists(host.directory, sessionA)).toBe(false)
  })

  test("#given default_mode.goal #when the first prompt is literal /stop-continuation #then no goal is created", async () => {
    // given
    const host = await mounted({ config: defaultGoalConfig })

    // when
    await host.hooks.dispatch("prompt", promptEvent("/stop-continuation"))
    await host.hooks.dispatch("prompt", promptEvent("later ordinary message"))

    // then
    expect(goalExists(host.directory, sessionA)).toBe(false)
  })

  test("#given default_mode.goal and an active goal #when /stop-continuation arrives #then the goal stays cleared", async () => {
    // given
    const host = await mounted({ config: defaultGoalConfig })
    host.controller.setGoal(sessionA, "Ship before stop")

    // when
    await host.hooks.dispatch("prompt", promptEvent("/stop-continuation"))

    // then
    expect(host.controller.getGoal(sessionA)).toBeNull()
    expect(goalExists(host.directory, sessionA)).toBe(false)
    expect(readMirror(host.directory, sessionA)).toMatchObject({ version: 1, goals: [] })
  })

  test("#given a stopped session #when explicit /goal arrives later #then the new goal is set", async () => {
    // given
    const host = await mounted({
      config: {
        "[opencode]": { goal: { enabled: true }, default_mode: { goal: true }, disabled_hooks: ["auto-slash-command"] },
      },
    })
    await host.hooks.dispatch("prompt", promptEvent("/stop-continuation"))

    // when
    await host.hooks.dispatch("prompt", promptEvent("/goal Resume work"))

    // then
    expect(host.controller.getGoal(sessionA)?.objective).toBe("Resume work")
    expect(host.controller.getGoal(sessionA)?.status).toBe("active")
  })

  test("#given default_mode.goal #when prose mentions /stop-continuation #then it is not a literal stop and auto-starts", async () => {
    // given
    const host = await mounted({ config: defaultGoalConfig })
    const text = "Explain ```/stop-continuation``` without running it."

    // when
    await host.hooks.dispatch("prompt", promptEvent(text))

    // then
    expect(host.controller.getGoal(sessionA)?.objective).toBe(text)
  })

  test("#given cleanup #when it runs twice #then the prompt hook is removed", async () => {
    // given
    const host = await mounted({
      config: { "[opencode]": { goal: { enabled: true }, disabled_hooks: ["auto-slash-command"] } },
    })

    // when
    await host.cleanup()
    await host.cleanup()
    await host.hooks.dispatch("prompt", promptEvent("/goal after cleanup"))

    // then
    expect(goalExists(host.directory, sessionA)).toBe(false)
  })

  test("#given a session deletion #when the same message ID is reused #then dedupe state is cleared", async () => {
    // given
    const host = await mounted({
      config: { "[opencode]": { goal: { enabled: true }, disabled_hooks: ["auto-slash-command"] } },
    })
    const messageID = nextMessageID()
    await host.hooks.dispatch("prompt", promptEvent("/goal Before delete", { messageID }))
    await host.events.emitAndWait({ type: "session.deleted", data: { sessionID: sessionA } })

    // when
    await host.hooks.dispatch("prompt", promptEvent("/goal After delete", { messageID }))

    // then
    expect(host.controller.getGoal(sessionA)?.objective).toBe("After delete")
  })

  test("#given hook registration fails #when registerGoalCommand runs #then it rejects", async () => {
    // given
    const host = fixture()
    const context = unsafeTestValue<Pick<Plugin.Context, "location" | "session" | "event">>({
      location: host.context.location,
      session: {
        async hook() {
          throw new Error("hook registration failed")
        },
      },
      event: host.context.event,
    })

    // when / then
    await expect(registerGoalCommand(context, { goal: { enabled: true } } as OhMyOpenCodeConfig)).rejects.toThrow(
      "hook registration failed",
    )
  })
})
