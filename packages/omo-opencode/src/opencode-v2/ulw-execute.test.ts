import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionPrompt } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { HOOK_NAME as V1_ULW_EXECUTE_HOOK_NAME } from "../hooks/ulw-execute"
import { createBoulderState, readBoulderState, writeBoulderState } from "../features/boulder-state"
import type { BoulderState } from "../features/boulder-state"
import {
  createLightProfileBlock,
  createPrDeliveryBlock,
  createWorktreeActiveBlock,
} from "../hooks/ulw-execute/worktree-block"
import * as worktreeDetector from "../hooks/ulw-execute/worktree-detector"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"
import { HOOK_NAME, registerUlwExecute } from "./ulw-execute"
import { CONTEXT_INFO_MARKER, ULW_EXECUTE_TEMPLATE_MARKER } from "./ulw-execute-prompt"
import { findRecentSessionPlanPathFromContext } from "./ulw-execute-session-plan"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"

type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type PromptEvent = SessionPrompt

function createPrompt(options?: { sessionContext?: string; userRequest?: string }): string {
  const sessionContext = options?.sessionContext ?? ""
  const userRequest = options?.userRequest ?? ""
  return `<command-instruction>
${ULW_EXECUTE_TEMPLATE_MARKER}
</command-instruction>

<session-context>${sessionContext}</session-context>${
    userRequest
      ? `

<user-request>${userRequest}</user-request>`
      : ""
  }`
}

function promptEvent(text: string, sessionID = "ses_fixture", messageID = "msg_fixture"): PromptEvent {
  return {
    sessionID: sessionID as PromptEvent["sessionID"],
    messageID: messageID as PromptEvent["messageID"],
    prompt: { text },
    delivery: "queue",
  }
}

function markerCount(text: string): number {
  return text.split(CONTEXT_INFO_MARKER).length - 1
}

async function fixture(
  options: {
    config?: OhMyOpenCodeConfig
    experimentalV2?: boolean
    workspaceID?: string
    registeredAgents?: string[]
    sessionAgent?: string
    switchAgentError?: Error
    sessionGetError?: Error
    contextError?: Error
    useServer?: boolean
    rawConfig?: string
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-ulw-execute-"))
  const project = join(root, "project")
  const sessionsDir = join(root, "sessions")
  mkdirSync(join(project, ".omo", "plans"), { recursive: true })
  mkdirSync(sessionsDir, { recursive: true })
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))

  const storedMessages: Stored[] = []
  const contextCalls: string[] = []
  const hooks = createSessionHookTestHost(async ({ sessionID }) => {
    contextCalls.push(String(sessionID))
    if (options.contextError) throw options.contextError
    return storedMessages
  })
  const switchAgentCalls: Array<{ sessionID: string; agent: string }> = []
  const agentGetCalls: string[] = []
  let sessionAgent = options.sessionAgent ?? "build"
  const registeredAgents = new Set(options.registeredAgents ?? ["atlas", "sisyphus"])
  const session = {
    ...hooks.session,
    async get({ sessionID }: { sessionID: string }) {
      if (options.sessionGetError) throw options.sessionGetError
      return { id: sessionID, agent: sessionAgent }
    },
    async switchAgent(input: { sessionID: string; agent: string }) {
      switchAgentCalls.push(input)
      if (options.switchAgentError) throw options.switchAgentError
      sessionAgent = input.agent
    },
  }
  const agent = {
    async get({ agentID }: { agentID: string }) {
      agentGetCalls.push(agentID)
      return { data: registeredAgents.has(agentID) ? { id: agentID } : undefined }
    },
    async transform() {
      return { async dispose() {} }
    },
    async reload() {},
  }
  const bus = createEventBusTestHost({
    directory: project,
    ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}),
  })
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2: "experimentalV2" in options ? options.experimentalV2 : true },
    location: { directory: project, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    session,
    agent,
    tool: createToolHookTestHost().tool,
    mcp: createMcpTestHost().mcp,
    model: {
      async list() {
        return { data: [] }
      },
      async default() {
        return { data: undefined }
      },
    },
    event: bus.event,
  } as unknown as Plugin.Context

  if (options.useServer) {
    writeFileSync(
      join(project, ".omo", "omo.json"),
      options.rawConfig ?? JSON.stringify({ "[opencode]": options.config ?? {} }),
    )
  }
  const cleanup = options.useServer
    ? await opencodeV2Server.setup(context)
    : await registerUlwExecute(context, options.config ?? {}, {
        sessionsDirectory: sessionsDir,
        now: () => Date.parse("2026-12-17T00:00:00.000Z"),
      })
  onTestFinished(async () => {
    await cleanup?.()
  })

  function writePlan(name: string, content = "# Plan\n- [ ] Task 1\n"): string {
    const planPath = join(project, ".omo", "plans", `${name}.md`)
    writeFileSync(planPath, content)
    return planPath
  }

  async function dispatch(text: string, sessionID = "ses_fixture", messageID = "msg_fixture") {
    const event = promptEvent(text, sessionID, messageID)
    await hooks.dispatch("prompt", event)
    return event
  }

  return {
    root,
    project,
    sessionsDir,
    context,
    hooks,
    bus,
    storedMessages,
    contextCalls,
    switchAgentCalls,
    agentGetCalls,
    writePlan,
    dispatch,
    cleanup,
  }
}

describe("ulw-execute V2 preview", () => {
  test("#given V1 hook name #when reading the V2 hook name #then both are ulw-execute", () => {
    expect(HOOK_NAME).toBe("ulw-execute")
    expect(HOOK_NAME).toBe(V1_ULW_EXECUTE_HOOK_NAME)
  })

  test("#given a regular prompt #when the prompt hook runs #then nothing changes and no state is written", async () => {
    const host = await fixture()

    const event = await host.dispatch("Just a regular message")
    const contextOnly = await host.dispatch("<session-context>Some context</session-context>")
    const markerOnly = await host.dispatch(ULW_EXECUTE_TEMPLATE_MARKER)

    expect(event.prompt.text).toBe("Just a regular message")
    expect(contextOnly.prompt.text).toBe("<session-context>Some context</session-context>")
    expect(markerOnly.prompt.text).toBe(ULW_EXECUTE_TEMPLATE_MARKER)
    expect(host.contextCalls).toEqual([])
    expect(readBoulderState(host.project)).toBeNull()
    expect(existsSync(join(host.project, ".omo", "notepads"))).toBe(false)
  })

  test("#given a single incomplete plan #when the template arrives #then boulder state and notepads are created in the workspace", async () => {
    const host = await fixture()
    const planPath = host.writePlan("auto-plan", "# Plan\n- [ ] Task 1\n- [x] Task 2\n")

    const event = await host.dispatch(createPrompt({ sessionContext: "Session: $SESSION_ID\nStarted: $TIMESTAMP" }))
    const text = event.prompt.text

    expect(markerCount(text)).toBe(1)
    expect(text).toContain(planPath)
    expect(text).toContain("opencode:ses_fixture")
    expect(text).toContain("Session: opencode:ses_fixture")
    expect(text).toMatch(/Started: \d{4}-\d{2}-\d{2}T/)
    expect(text).not.toContain("$SESSION_ID")
    expect(text).not.toContain("$TIMESTAMP")

    const state = readBoulderState(host.project)
    expect(state).toMatchObject({
      active_plan: planPath,
      plan_name: "auto-plan",
      session_ids: ["opencode:ses_fixture"],
      agent: "atlas",
    })
    for (const file of ["learnings.md", "decisions.md", "issues.md", "problems.md"]) {
      expect(existsSync(join(host.project, ".omo", "notepads", "auto-plan", file))).toBe(true)
    }
  })

  test("#given delivery flags #when the template arrives #then only the requested blocks are injected", async () => {
    const host = await fixture()
    host.writePlan("work")

    const light = await host.dispatch(createPrompt({ userRequest: "work --light" }), "ses_light", "msg_light")
    expect(light.prompt.text).toContain(createLightProfileBlock())

    const ship = await host.dispatch(createPrompt({ userRequest: "work --ship" }), "ses_ship", "msg_ship")
    expect(ship.prompt.text).toContain(createPrDeliveryBlock({ makePr: false, ship: true }, undefined))

    const plain = await host.dispatch(createPrompt({ userRequest: "work" }), "ses_plain", "msg_plain")
    expect(plain.prompt.text).not.toContain(createPrDeliveryBlock({ makePr: false, ship: true }, undefined))
    expect(plain.prompt.text).not.toContain(createLightProfileBlock())

    const makePr = await host.dispatch(createPrompt({ userRequest: "work --make-pr" }), "ses_pr", "msg_pr")
    expect(makePr.prompt.text).toContain(createPrDeliveryBlock({ makePr: true, ship: false }, undefined))
    expect(readBoulderState(host.project)?.plan_name).toBe("work")
  })

  test("#given a quoted human-readable plan name #when the template arrives #then it matches the slugged plan", async () => {
    const host = await fixture()
    const planPath = host.writePlan("my-feature-plan")

    const event = await host.dispatch(createPrompt({ userRequest: '"my feature plan" --make-pr' }))

    expect(event.prompt.text).toContain("my-feature-plan")
    expect(readBoulderState(host.project)?.active_plan).toBe(planPath)
  })

  test("#given multiple incomplete plans #when the template arrives #then the pick list is shown without writing state", async () => {
    const host = await fixture()
    host.writePlan("plan-a")
    host.writePlan("plan-b")

    const event = await host.dispatch(createPrompt())
    const text = event.prompt.text

    expect(text).toContain("<system-reminder>")
    expect(text).toContain("</system-reminder>")
    expect(text).toContain("plan-a")
    expect(text).toContain("plan-b")
    expect(readBoulderState(host.project)).toBeNull()
    expect(existsSync(join(host.project, ".omo", "notepads"))).toBe(false)
  })

  test("#given an existing active work #when resuming #then the session id is appended and existing notepads are preserved", async () => {
    const host = await fixture()
    const planPath = host.writePlan("resume-plan", "# Plan\n- [ ] Task 1\n")
    writeBoulderState(host.project, createBoulderState(planPath, "old-session", "atlas"))
    const learnings = join(host.project, ".omo", "notepads", "resume-plan", "learnings.md")
    mkdirSync(join(host.project, ".omo", "notepads", "resume-plan"), { recursive: true })
    writeFileSync(learnings, "existing learning\n")

    const event = await host.dispatch(createPrompt())

    expect(event.prompt.text).toContain("opencode:ses_fixture")
    const state = readBoulderState(host.project)
    expect(state?.session_ids).toEqual(["opencode:old-session", "opencode:ses_fixture"])
    expect(readFileSync(learnings, "utf8")).toBe("existing learning\n")
    expect(existsSync(join(host.project, ".omo", "notepads", "resume-plan", "decisions.md"))).toBe(true)
  })

  test("#given stored session history references a plan #when no plan is named #then the recent plan is preferred", async () => {
    const host = await fixture()
    const planA = host.writePlan("plan-a")
    const planB = host.writePlan("plan-b")
    host.storedMessages.push(
      unsafeTestValue<Stored>({
        id: "msg_history",
        type: "user",
        text: `Plan saved to: ${planB}`,
        time: { created: 1 },
      }),
    )

    const event = await host.dispatch(createPrompt())

    expect(host.contextCalls).toEqual(["ses_fixture"])
    expect(event.prompt.text).toContain("plan-b")
    expect(event.prompt.text).not.toContain(planA)
    expect(readBoulderState(host.project)?.active_plan).toBe(planB)
  })

  test("#given active state for another plan and session history for a new plan #when starting #then the session plan wins", async () => {
    const host = await fixture()
    const oldPlan = host.writePlan("old-plan")
    const newPlan = host.writePlan("new-plan")
    writeBoulderState(host.project, createBoulderState(oldPlan, "other-session", "atlas"))
    host.storedMessages.push(
      unsafeTestValue<Stored>({
        id: "msg_tool",
        type: "assistant",
        agent: "atlas",
        model: { id: "gpt-4-fake", providerID: "openai" },
        content: [
          {
            type: "tool",
            id: "call_1",
            name: "write",
            state: {
              status: "completed",
              input: { path: `Legacy ${oldPlan}`, metadata: { selectedPlan: `Current ${newPlan}` } },
              content: [{ type: "text", text: "written" }],
            },
          },
        ],
        time: { created: 1 },
      }),
    )

    const event = await host.dispatch(createPrompt())

    expect(event.prompt.text).toContain("new-plan")
    expect(readBoulderState(host.project)?.active_plan).toBe(newPlan)
  })

  test("#given placeholders in framework regions #when processed #then only framework regions are substituted and the marker appears once", async () => {
    const host = await fixture()
    host.writePlan("work")
    const prompt =
      createPrompt({ sessionContext: "Session: $SESSION_ID\nTimestamp: $TIMESTAMP" }) +
      "\n\n<session-context>stray $SESSION_ID</session-context>"

    const event = await host.dispatch(prompt)
    const text = event.prompt.text

    expect(text).toContain("Session: opencode:ses_fixture")
    expect(text).not.toContain("Timestamp: $TIMESTAMP")
    expect(text).toContain("<session-context>stray $SESSION_ID</session-context>")
    expect(markerCount(text)).toBe(1)
  })

  test("#given two re-issued template regions #when processed #then both regions are substituted and the marker appears once", async () => {
    const host = await fixture()
    host.writePlan("work")
    const prompt = `${createPrompt({ sessionContext: "First $SESSION_ID" })}\n\n${createPrompt({ sessionContext: "Second $SESSION_ID" })}`

    const event = await host.dispatch(prompt)
    const text = event.prompt.text

    expect(text).toContain("First opencode:ses_fixture")
    expect(text).toContain("Second opencode:ses_fixture")
    expect(text).not.toContain("$SESSION_ID")
    expect(markerCount(text)).toBe(1)
  })

  test("#given the same message id fires twice #when dispatched again #then the second firing is ignored", async () => {
    const host = await fixture()
    host.writePlan("work")

    const first = await host.dispatch(createPrompt(), "ses_same", "msg_same")
    expect(markerCount(first.prompt.text)).toBe(1)
    const second = await host.dispatch(createPrompt(), "ses_same", "msg_same")

    expect(second.prompt.text).not.toContain(CONTEXT_INFO_MARKER)
    expect(readBoulderState(host.project)?.session_ids).toEqual(["opencode:ses_same"])
  })

  test("#given processed text is re-issued as a new message #when processed again #then the marker stays single and state is not duplicated", async () => {
    const host = await fixture()
    const planPath = host.writePlan("work")
    const first = await host.dispatch(createPrompt({ sessionContext: "Session: $SESSION_ID" }), "ses_retry", "msg_1")
    const processed = first.prompt.text
    const learnings = join(host.project, ".omo", "notepads", "work", "learnings.md")
    const before = readFileSync(learnings, "utf8")

    const second = await host.dispatch(processed, "ses_retry", "msg_2")

    expect(markerCount(second.prompt.text)).toBe(1)
    expect(readFileSync(learnings, "utf8")).toBe(before)
    const state = readBoulderState(host.project)
    expect(state?.session_ids).toEqual(["opencode:ses_retry"])
    expect(Object.keys(state?.works ?? {})).toHaveLength(1)
    expect(state?.active_plan).toBe(planPath)
  })

  test("#given stale active work and an explicit new plan #when starting #then the stale work is demoted before state is read", async () => {
    const host = await fixture()
    const oldPlan = host.writePlan("old-plan")
    const newPlan = host.writePlan("new-plan")
    const state = createBoulderState(oldPlan, "old-session", "atlas")
    const workId = state.active_work_id
    const old = "2020-01-01T00:00:00.000Z"
    state.started_at = old
    state.updated_at = old
    if (workId && state.works?.[workId]) {
      state.works[workId] = { ...state.works[workId], started_at: old, updated_at: old }
    }
    writeBoulderState(host.project, state)

    const event = await host.dispatch(createPrompt({ userRequest: "new-plan" }))

    expect(event.prompt.text).toContain("new-plan")
    const next = readBoulderState(host.project)
    expect(next?.active_plan).toBe(newPlan)
    const demoted = workId ? next?.works?.[workId] : undefined
    expect(demoted?.status).toBe("paused")
    expect(demoted?.stale_since).toBeDefined()
  })

  test("#given --worktree matches git worktree list #when processed #then the worktree is active and stored", async () => {
    const host = await fixture()
    host.writePlan("work")
    const worktreePath = join(host.root, "wt")
    mkdirSync(worktreePath)
    const listSpy = spyOn(worktreeDetector, "listWorktrees").mockReturnValue([
      { path: worktreePath, branch: "wt", bare: false },
    ])
    onTestFinished(() => listSpy.mockRestore())

    const event = await host.dispatch(createPrompt({ userRequest: `work --worktree ${worktreePath}` }))

    expect(listSpy).toHaveBeenCalledWith(host.project)
    expect(event.prompt.text).toContain(createWorktreeActiveBlock(realpathSync.native(worktreePath)))
    expect(readBoulderState(host.project)?.worktree_path).toBe(realpathSync.native(worktreePath))
  })

  test("#given --worktree is not listed by git #when processed #then setup instructions are shown and no path is stored", async () => {
    const host = await fixture()
    host.writePlan("work")
    const missing = join(host.root, "not-a-worktree")
    const listSpy = spyOn(worktreeDetector, "listWorktrees").mockReturnValue([
      { path: join(host.root, "wt"), branch: "wt", bare: false },
      { path: join(host.root, "bare"), branch: undefined, bare: true },
    ])
    onTestFinished(() => listSpy.mockRestore())

    const event = await host.dispatch(createPrompt({ userRequest: `work --worktree ${missing}` }))

    expect(event.prompt.text).toContain(missing)
    expect(readBoulderState(host.project)?.worktree_path).toBeUndefined()
  })

  test("#given --worktree points at a bare entry #when processed #then it is rejected", async () => {
    const host = await fixture()
    host.writePlan("work")
    const bare = join(host.root, "bare")
    mkdirSync(bare)
    const listSpy = spyOn(worktreeDetector, "listWorktrees").mockReturnValue([
      { path: bare, branch: undefined, bare: true },
    ])
    onTestFinished(() => listSpy.mockRestore())

    const event = await host.dispatch(createPrompt({ userRequest: `work --worktree ${bare}` }))

    expect(event.prompt.text).toContain(bare)
    expect(readBoulderState(host.project)?.worktree_path).toBeUndefined()
  })

  test("#given unsafe plan name in existing boulder state #when processed #then nothing is written outside the workspace", async () => {
    const host = await fixture()
    const planPath = host.writePlan("safe-plan")
    const state: BoulderState = createBoulderState(planPath, "old-session", "atlas")
    const workId = state.active_work_id
    state.plan_name = "../../../escape"
    if (workId && state.works?.[workId]) {
      state.works[workId] = { ...state.works[workId], plan_name: "../../../escape" }
    }
    writeBoulderState(host.project, state)

    const event = await host.dispatch(createPrompt({ sessionContext: "Session: $SESSION_ID" }))

    expect(existsSync(join(host.root, "escape"))).toBe(false)
    expect(existsSync(join(host.project, ".omo", "notepads"))).toBe(false)
    expect(event.prompt.text).not.toContain(CONTEXT_INFO_MARKER)
    expect(event.prompt.text).toContain("Session: opencode:ses_fixture")
  })

  test("#given a plan file whose basename is unsafe #when processed #then no notepad is scaffolded outside notepads", async () => {
    const host = await fixture()
    writeFileSync(join(host.project, ".omo", "plans", "...md"), "# Plan\n- [ ] Task\n")

    const event = await host.dispatch(createPrompt())

    expect(existsSync(join(host.project, ".omo", "learnings.md"))).toBe(false)
    expect(existsSync(join(host.project, ".omo", "notepads"))).toBe(false)
    expect(event.prompt.text).not.toContain(CONTEXT_INFO_MARKER)
  })

  test("#given atlas is registered #when the template arrives #then the session switches to atlas for the request", async () => {
    const host = await fixture({ registeredAgents: ["atlas", "sisyphus"] })
    host.writePlan("work")

    const event = await host.dispatch(createPrompt())

    expect(host.agentGetCalls).toContain("atlas")
    expect(host.switchAgentCalls).toEqual([{ sessionID: "ses_fixture", agent: "atlas" }])
    expect(readBoulderState(host.project)?.agent).toBe("atlas")
    expect(event.prompt.text).toContain(CONTEXT_INFO_MARKER)
  })

  test("#given atlas is unavailable and sisyphus is registered #when the template arrives #then the session switches to sisyphus", async () => {
    const host = await fixture({ registeredAgents: ["sisyphus"] })
    host.writePlan("work")

    const event = await host.dispatch(createPrompt())

    expect(host.switchAgentCalls).toEqual([{ sessionID: "ses_fixture", agent: "sisyphus" }])
    expect(readBoulderState(host.project)?.agent).toBe("sisyphus")
    expect(event.prompt.text).toContain(CONTEXT_INFO_MARKER)
  })

  test("#given neither agent is registered #when the template arrives #then no switch is attempted and state still records sisyphus", async () => {
    const host = await fixture({ registeredAgents: [] })
    host.writePlan("work")

    const event = await host.dispatch(createPrompt())

    expect(host.switchAgentCalls).toEqual([])
    expect(readBoulderState(host.project)?.agent).toBe("sisyphus")
    expect(event.prompt.text).toContain(CONTEXT_INFO_MARKER)
  })

  test("#given the session already uses atlas #when the template arrives #then no redundant switch is issued", async () => {
    const host = await fixture({ sessionAgent: "atlas" })
    host.writePlan("work")

    await host.dispatch(createPrompt())

    expect(host.switchAgentCalls).toEqual([])
  })

  test("#given switchAgent rejects #when the template arrives #then context injection still succeeds", async () => {
    const host = await fixture({ switchAgentError: new Error("fixture switch failure") })
    host.writePlan("work")

    const event = await host.dispatch(createPrompt())

    expect(event.prompt.text).toContain(CONTEXT_INFO_MARKER)
    expect(readBoulderState(host.project)?.active_plan).toBe(join(host.project, ".omo", "plans", "work.md"))
  })

  test("#given the session is deleted #when the same message id arrives again #then processed state was cleaned up", async () => {
    const host = await fixture()
    host.writePlan("work")
    const first = await host.dispatch(createPrompt(), "ses_delete", "msg_delete")
    expect(markerCount(first.prompt.text)).toBe(1)
    const skipped = await host.dispatch(createPrompt(), "ses_delete", "msg_delete")
    expect(skipped.prompt.text).not.toContain(CONTEXT_INFO_MARKER)

    await host.bus.emitAndWait({ type: "session.deleted", data: { sessionID: "ses_delete" } })
    const afterDelete = await host.dispatch(createPrompt(), "ses_delete", "msg_delete")

    expect(markerCount(afterDelete.prompt.text)).toBe(1)
  })

  test("#given session context fails #when the template arrives #then the hook still injects a discovery context", async () => {
    const host = await fixture({ contextError: new Error("fixture context failure") })
    host.writePlan("plan-a")
    host.writePlan("plan-b")

    const event = await host.dispatch(createPrompt())

    expect(markerCount(event.prompt.text)).toBe(1)
  })
  test("#given missing session prompt hook #when registered #then returns undefined", async () => {
    const context = unsafeTestValue<Plugin.Context>({
      location: { directory: tmpdir() },
      session: {},
      event: createEventBusTestHost().event,
    })

    await expect(registerUlwExecute(context, {})).resolves.toBeUndefined()
  })

  test("#given prompt hook registration fails #when registered #then rejects without leaving a subscription", async () => {
    const events = createEventBusTestHost()
    const failure = new Error("prompt hook failed")
    const context = unsafeTestValue<Plugin.Context>({
      location: { directory: tmpdir() },
      session: {
        async hook() {
          throw failure
        },
      },
      event: events.event,
    })

    await expect(registerUlwExecute(context, {})).rejects.toBe(failure)
    expect(events.subscriberCount()).toBe(0)
  })

  test("#given disposal failure #when cleanup runs #then aggregates errors and stays idempotent", async () => {
    const events = createEventBusTestHost()
    let disposeCalls = 0
    const failure = new Error("dispose failed")
    const context = unsafeTestValue<Plugin.Context>({
      location: { directory: tmpdir() },
      session: {
        async hook() {
          return {
            async dispose() {
              disposeCalls += 1
              throw failure
            },
          }
        },
      },
      event: events.event,
    })
    const cleanup = await registerUlwExecute(context, {})

    const firstCleanup = cleanup?.()
    const secondCleanup = cleanup?.()

    await expect(firstCleanup).rejects.toBeInstanceOf(AggregateError)
    await expect(firstCleanup).rejects.toMatchObject({ errors: [failure] })
    await expect(secondCleanup).resolves.toBeUndefined()
    expect(disposeCalls).toBe(1)
    expect(events.subscriberCount()).toBe(0)
  })

  test("#given no event subscription API #when the template arrives #then the prompt still processes and cleanup resolves", async () => {
    const directory = mkdtempSync(join(tmpdir(), "omo-v2-ulw-no-event-"))
    mkdirSync(join(directory, ".omo", "plans"), { recursive: true })
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
    const hooks = createSessionHookTestHost()
    const context = unsafeTestValue<Plugin.Context>({ location: { directory }, session: hooks.session })
    const cleanup = await registerUlwExecute(context, {})
    const event = promptEvent(createPrompt())

    await hooks.dispatch("prompt", event)
    await cleanup?.()

    expect(markerCount(event.prompt.text)).toBe(1)
  })

  test("#given session.get fails #when the template arrives #then the agent switch still runs", async () => {
    const host = await fixture({ sessionGetError: new Error("fixture session get failure") })
    host.writePlan("work")

    const event = await host.dispatch(createPrompt())

    expect(host.switchAgentCalls).toEqual([{ sessionID: "ses_fixture", agent: "atlas" }])
    expect(readBoulderState(host.project)?.agent).toBe("atlas")
    expect(event.prompt.text).toContain(CONTEXT_INFO_MARKER)
  })

  test("#given a session deletion from another directory #when it arrives #then dedupe state remains until the matching deletion", async () => {
    const host = await fixture()
    host.writePlan("work")
    const messageID = "msg_location_delete"
    await host.dispatch(createPrompt(), "ses_location", messageID)

    await host.bus.emitAndWait(
      { type: "session.deleted", data: { sessionID: "ses_location" } },
      { directory: join(tmpdir(), "other-ulw-directory") },
    )
    const stillDeduped = await host.dispatch(createPrompt(), "ses_location", messageID)
    expect(markerCount(stillDeduped.prompt.text)).toBe(0)

    await host.bus.emitAndWait({ type: "session.deleted", data: { sessionID: "ses_location" } })
    const afterMatchingDelete = await host.dispatch(createPrompt(), "ses_location", messageID)
    expect(markerCount(afterMatchingDelete.prompt.text)).toBe(1)
  })
  test("#given default preview and a raw slash template command #when admitted #then auto-slash expansion and ulw-execute context compose", async () => {
    const host = await fixture({ useServer: true, config: {} })
    host.writePlan("work")
    const commandDir = join(host.project, ".opencode", "commands")
    mkdirSync(commandDir, { recursive: true })
    writeFileSync(
      join(commandDir, "run-plan.md"),
      `---\ndescription: QA work template\n---\n<command-instruction>\n${ULW_EXECUTE_TEMPLATE_MARKER}\n</command-instruction>\n\n<session-context>\nSession ID: $SESSION_ID\nTimestamp: $TIMESTAMP\n</session-context>\n\n<user-request>\n$ARGUMENTS\n</user-request>\n`,
    )

    const event = promptEvent("/run-plan work")
    await host.hooks.dispatch("prompt", event)

    expect(event.prompt.text).toStartWith("<auto-slash-command>")
    expect(markerCount(event.prompt.text)).toBe(1)
    expect(readBoulderState(host.project)?.plan_name).toBe("work")
  })
})

describe("ulw-execute V2 preview server gates", () => {
  test("#given preview is on with a valid config #when the template arrives #then the hook runs and cleanup unregisters it", async () => {
    const host = await fixture({ useServer: true, config: {} })
    host.writePlan("work")

    const event = await host.dispatch(createPrompt())
    expect(event.prompt.text).toContain(CONTEXT_INFO_MARKER)
    expect(readBoulderState(host.project)?.plan_name).toBe("work")

    await host.cleanup?.()
    const afterCleanup = await host.dispatch(createPrompt(), "ses_after_cleanup", "msg_after_cleanup")
    expect(afterCleanup.prompt.text).not.toContain(CONTEXT_INFO_MARKER)
  })

  test.each([
    { label: "preview off", experimentalV2: false },
    { label: "preview unset", experimentalV2: undefined },
    { label: "invalid config", rawConfig: JSON.stringify({ "[opencode]": { disabled_hooks: "ulw-execute" } }) },
    { label: "disabled hook", config: { disabled_hooks: ["ulw-execute"] } },
    { label: "non-local workspace", workspaceID: "wrk_fixture" },
  ])("#given $label #when the template arrives #then the hook stays inactive", async (options) => {
    const host = await fixture({ useServer: true, ...options })
    host.writePlan("work")

    const event = await host.dispatch(createPrompt())

    expect(event.prompt.text).not.toContain(CONTEXT_INFO_MARKER)
    expect(readBoulderState(host.project)).toBeNull()
    expect(existsSync(join(host.project, ".omo", "notepads"))).toBe(false)
  })

  test("#given differently cased disabled hook name #when the template arrives #then the hook still runs", async () => {
    const host = await fixture({ useServer: true, config: { disabled_hooks: ["ULW-EXECUTE"] } })
    host.writePlan("work")

    const event = await host.dispatch(createPrompt())

    expect(event.prompt.text).toContain(CONTEXT_INFO_MARKER)
    expect(readBoulderState(host.project)?.plan_name).toBe("work")
  })
})

describe("findRecentSessionPlanPathFromContext", () => {
  test("#given stored user text references a plan #when searching #then the matching plan is returned", async () => {
    const directory = join(tmpdir(), "omo-v2-affinity-fixture")
    const planPath = join(directory, ".omo", "plans", "foo-bar.md")
    const context = unsafeTestValue<Pick<Plugin.Context, "session">>({
      session: {
        async context() {
          return [
            unsafeTestValue<Stored>({
              id: "msg_1",
              type: "user",
              text: "Plan saved to .omo/plans/foo-bar.md",
              time: { created: 1 },
            }),
          ]
        },
      },
    })

    const result = await findRecentSessionPlanPathFromContext({
      context,
      directory,
      sessionID: "ses_fixture" as PromptEvent["sessionID"],
      availablePlans: [planPath],
    })

    expect(result).toBe(planPath)
  })

  test("#given stored assistant tool input has nested and direct plan references #when searching #then the nested newer reference wins", async () => {
    const directory = join(tmpdir(), "omo-v2-affinity-nested")
    const planA = join(directory, ".omo", "plans", "plan-a.md")
    const planB = join(directory, ".omo", "plans", "plan-b.md")
    const context = unsafeTestValue<Pick<Plugin.Context, "session">>({
      session: {
        async context() {
          return [
            unsafeTestValue<Stored>({
              id: "msg_1",
              type: "assistant",
              agent: "atlas",
              model: { id: "gpt-4-fake", providerID: "openai" },
              content: [
                {
                  type: "tool",
                  id: "call_1",
                  name: "write",
                  state: {
                    status: "completed",
                    input: { path: `Legacy ${planA}`, metadata: { selectedPlan: `Current ${planB}` } },
                    content: [{ type: "text", text: "ok" }],
                  },
                },
              ],
              time: { created: 1 },
            }),
          ]
        },
      },
    })

    const result = await findRecentSessionPlanPathFromContext({
      context,
      directory,
      sessionID: "ses_fixture" as PromptEvent["sessionID"],
      availablePlans: [planA, planB],
    })

    expect(result).toBe(planB)
  })

  test("#given Windows short home path in stored text #when searching #then the plan still matches", async () => {
    const directory = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\omo-v2-affinity"
    const planPath = join(directory, ".omo", "plans", "foo-bar.md")
    const context = unsafeTestValue<Pick<Plugin.Context, "session">>({
      session: {
        async context() {
          return [
            unsafeTestValue<Stored>({
              id: "msg_1",
              type: "user",
              text: `Plan saved to ${directory}\\.omo\\plans\\foo-bar.md`,
              time: { created: 1 },
            }),
          ]
        },
      },
    })

    const result = await findRecentSessionPlanPathFromContext({
      context,
      directory,
      sessionID: "ses_fixture" as PromptEvent["sessionID"],
      availablePlans: [planPath],
    })

    expect(result).toBe(planPath)
  })

  test("#given no available plans #when searching #then session context is not read", async () => {
    let called = false
    const context = unsafeTestValue<Pick<Plugin.Context, "session">>({
      session: {
        async context() {
          called = true
          return []
        },
      },
    })

    const result = await findRecentSessionPlanPathFromContext({
      context,
      directory: join(tmpdir(), "omo-v2-affinity-empty"),
      sessionID: "ses_fixture" as PromptEvent["sessionID"],
      availablePlans: [],
    })

    expect(result).toBeNull()
    expect(called).toBe(false)
  })
})
