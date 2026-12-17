import { afterEach, describe, expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext, SessionIdle } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { OhMyOpenCodeConfigSchema, type OhMyOpenCodeConfig } from "../config"
import { TeamModeConfigSchema, type TeamModeConfig } from "../config/schema/team-mode"
import { listUnreadMessages } from "../features/team-mode/team-mailbox/inbox"
import { sendMessage } from "../features/team-mode/team-mailbox/send"
import { getInboxDir, resolveBaseDir } from "../features/team-mode/team-registry/paths"
import { loadRuntimeState, saveRuntimeState } from "../features/team-mode/team-state-store/store"
import type { RuntimeState, RuntimeStateMember } from "../features/team-mode/types"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { buildTeamIdleWakeHint } from "./team-idle-wake"
import { registerTeamInjectors } from "./team-injectors"
import { registerTeamLifecycle } from "./team-lifecycle"
import { wakeIdleTeamRecipients, type TeamLiveWakeContext } from "./team-live-wake"

type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]
type SyntheticOutput = Awaited<ReturnType<Plugin.Context["session"]["synthetic"]>>
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
type SwitchAgentInput = Parameters<Plugin.Context["session"]["switchAgent"]>[0]
type SwitchModelInput = Parameters<Plugin.Context["session"]["switchModel"]>[0]
type AgentListItem = { id: string; name?: string }
type ModelListItem = {
  id: string
  modelID?: string
  providerID: string
  enabled?: boolean
  variants?: Array<{ id: string }>
}

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function teamFixture() {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-team-live-wake-"))
  temporaryDirectories.push(root)
  const project = join(root, "project")
  mkdirSync(project, { recursive: true })
  return { root, project, baseDir: join(project, ".omo", "team-state") }
}

function enabledConfig(baseDir: string, extra: Record<string, unknown> = {}): OhMyOpenCodeConfig {
  return OhMyOpenCodeConfigSchema.parse({ team_mode: { enabled: true, base_dir: baseDir, ...extra } })
}

function teamConfigOf(config: OhMyOpenCodeConfig): TeamModeConfig {
  if (!config.team_mode) throw new Error("Missing team_mode fixture")
  return config.team_mode
}

function makeMember(overrides: Partial<RuntimeStateMember> = {}): RuntimeStateMember {
  return {
    name: "worker",
    sessionId: "member-session",
    agentType: "general-purpose",
    status: "idle",
    pendingInjectedMessageIds: [],
    ...overrides,
  }
}

function makeRuntimeState(teamRunId: string, members: RuntimeStateMember[] = [makeMember()]): RuntimeState {
  return {
    version: 1,
    teamRunId,
    teamName: "team-alpha",
    specSource: "project",
    createdAt: 1_700_000_000_000,
    status: "active",
    leadSessionId: "lead-session",
    members,
    shutdownRequests: [],
    bounds: {
      maxMembers: 8,
      maxParallelMembers: 4,
      maxMessagesPerRun: 10000,
      maxWallClockMinutes: 120,
      maxMemberTurns: 500,
    },
  }
}

function baseConfig(baseDir: string): TeamModeConfig {
  return TeamModeConfigSchema.parse({ base_dir: baseDir, enabled: true })
}

async function seedRuntime(baseDir: string, state: RuntimeState): Promise<void> {
  mkdirSync(join(baseDir, "runtime", state.teamRunId), { recursive: true })
  await saveRuntimeState(state, baseConfig(baseDir))
}

async function sendFixtureMessage(
  baseDir: string,
  teamRunId: string,
  options: { to?: string; from?: string; body: string; messageId?: string; timestamp?: number } = { body: "hello" },
): Promise<string> {
  const messageId = options.messageId ?? randomUUID()
  const to = options.to ?? "worker"
  const from = options.from ?? "lead"
  await sendMessage(
    {
      version: 1,
      messageId,
      from,
      to,
      kind: "message",
      body: options.body,
      timestamp: options.timestamp ?? 100,
    },
    teamRunId,
    baseConfig(baseDir),
    { isLead: true, activeMembers: [to] },
  )
  return messageId
}

function createWakeHost(options: {
  directory: string
  context?: (sessionID: string) => Promise<Awaited<ReturnType<Plugin.Context["session"]["context"]>>>
  availableAgents?: AgentListItem[]
  availableModels?: ModelListItem[]
  session?: Partial<SessionInfo>
  workspaceID?: string
}) {
  const hooks = createSessionHookTestHost(options.context)
  const events = createEventBusTestHost({ directory: options.directory })
  const syntheticCalls: SyntheticInput[] = []
  const switchAgentCalls: SwitchAgentInput[] = []
  const switchModelCalls: SwitchModelInput[] = []
  const getCalls: string[] = []
  const order: string[] = []
  let syntheticError: Error | undefined
  let syntheticErrorSession: string | undefined
  let getError: Error | undefined
  let current = unsafeTestValue<SessionInfo>({
    id: "member-session",
    agent: "build",
    model: { id: "gpt-5.4", providerID: "openai" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    outcome: "succeeded",
    time: { created: 1, updated: 2, busy: 1, idle: 2 },
    location: { directory: options.directory },
    ...options.session,
  })
  const ctx = unsafeTestValue<Pick<Plugin.Context, "agent" | "event" | "location" | "model" | "session">>({
    location: {
      directory: options.directory,
      ...(options.workspaceID === undefined ? {} : { workspaceID: options.workspaceID }),
    },
    event: events.event,
    session: {
      ...hooks.session,
      async get({ sessionID }: { sessionID: string }) {
        getCalls.push(String(sessionID))
        if (getError) throw getError
        return { ...current, id: sessionID }
      },
      async synthetic(input: SyntheticInput) {
        syntheticCalls.push(input)
        order.push("synthetic")
        if (syntheticError) throw syntheticError
        if (syntheticErrorSession === String(input.sessionID)) throw new Error("session admission denied")
        return unsafeTestValue<SyntheticOutput>({
          id: "msg_synthetic",
          sessionID: input.sessionID,
          time: { created: 0 },
          type: "synthetic",
          payload: { text: input.text },
          delivery: input.delivery ?? "steer",
        })
      },
      async switchAgent(input: SwitchAgentInput) {
        switchAgentCalls.push(input)
        order.push(`agent:${input.agent}`)
        current = { ...current, agent: input.agent }
      },
      async switchModel(input: SwitchModelInput) {
        switchModelCalls.push(input)
        order.push(`model:${input.model.providerID}/${input.model.id}`)
        current = { ...current, model: input.model }
      },
    },
    agent: {
      async list() {
        return { data: options.availableAgents ?? [] }
      },
    },
    model: {
      async list() {
        return { data: options.availableModels ?? [] }
      },
    },
  })
  return {
    ctx,
    hooks,
    events,
    syntheticCalls,
    switchAgentCalls,
    switchModelCalls,
    getCalls,
    order,
    setSyntheticError(error?: Error) {
      syntheticError = error
    },
    setSyntheticErrorForSession(sessionID?: string) {
      syntheticErrorSession = sessionID
    },
    setGetError(error?: Error) {
      getError = error
    },
    setSession(patch: Partial<SessionInfo>) {
      current = { ...current, ...patch }
    },
    setTime(time: SessionInfo["time"]) {
      current = { ...current, time }
    },
    setOutcome(outcome: SessionInfo["outcome"]) {
      current = { ...current, outcome }
    },
  }
}

async function wake(
  host: ReturnType<typeof createWakeHost>,
  config: OhMyOpenCodeConfig,
  teamRunId: string,
  deliveredTo = ["worker"],
) {
  await wakeIdleTeamRecipients(host.ctx, teamConfigOf(config), {
    teamRunId,
    deliveredTo,
    callerSessionID: "lead-session",
  })
}

function userMessage(id: string, text: string): SessionContext["messages"][number] {
  return unsafeTestValue({ role: "user", id, content: [{ type: "text", text }] })
}

function contextEvent(sessionID: string, messages: SessionContext["messages"]): SessionContext {
  return unsafeTestValue({
    sessionID,
    agent: "build",
    model: { providerID: "openai", id: "gpt-5.4" },
    system: [],
    messages,
    options: {},
    tools: {},
  })
}

function injectedTexts(event: SessionContext): string[] {
  return event.messages.flatMap((message) =>
    message.role === "user" ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])) : [],
  )
}

describe("OpenCode 2 preview team sender-side live wake", () => {
  test("#given an idle member with unread mail #when a send succeeds #then the public synthetic API wakes it with the hint and claims running", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID())
    await seedRuntime(fixture.baseDir, state)
    const messageId = await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "hello worker" })
    const host = createWakeHost({ directory: fixture.project })

    // when
    await wake(host, config, state.teamRunId)

    // then
    expect(host.syntheticCalls).toEqual([
      {
        sessionID: "member-session",
        text: buildTeamIdleWakeHint(1),
        description: "Team idle wake hint",
        metadata: {
          source: "omo-team-live-wake",
          teamRunId: state.teamRunId,
          memberName: "worker",
          unreadCount: 1,
        },
        delivery: "queue",
        resume: true,
      },
    ])
    expect(host.getCalls).toEqual(["member-session"])
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members[0]?.status).toBe("running")
    expect(loaded.members[0]?.pendingInjectedMessageIds).toEqual([])
    const inboxDir = getInboxDir(resolveBaseDir(baseConfig(fixture.baseDir)), state.teamRunId, "worker")
    expect(readdirSync(inboxDir)).toContain(`${messageId}.json`)
    expect(await listUnreadMessages(state.teamRunId, "worker", baseConfig(fixture.baseDir))).toHaveLength(1)
  })

  test("#given a member with agent and model selection #when woken #then validated selection is applied before synthetic", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID(), [
      makeMember({
        subagent_type: "Atlas - Plan Executor",
        model: { providerID: "openai", modelID: "gpt-5.4-mini", variant: "high" },
      }),
    ])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "route me" })
    const host = createWakeHost({
      directory: fixture.project,
      availableAgents: [{ id: "atlas", name: "atlas" }],
      availableModels: [
        { id: "gpt-5.4-mini", providerID: "openai", enabled: true, variants: [{ id: "low" }, { id: "high" }] },
      ],
    })

    // when
    await wake(host, config, state.teamRunId)

    // then
    expect(host.switchAgentCalls).toEqual([{ sessionID: "member-session", agent: "atlas" }])
    expect(host.switchModelCalls).toEqual([
      { sessionID: "member-session", model: { id: "gpt-5.4-mini", providerID: "openai", variant: "high" } },
    ])
    expect(host.order).toEqual(["agent:atlas", "model:openai/gpt-5.4-mini", "synthetic"])
    expect(host.syntheticCalls).toHaveLength(1)
  })

  test("#given unavailable member selection #when woken #then routing is skipped without blocking the wake", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID(), [
      makeMember({
        subagent_type: "missing-agent",
        model: { providerID: "missing-provider", modelID: "missing-model" },
      }),
    ])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "still wake" })
    const host = createWakeHost({ directory: fixture.project })

    // when
    await wake(host, config, state.teamRunId)

    // then
    expect(host.switchAgentCalls).toEqual([])
    expect(host.switchModelCalls).toEqual([])
    expect(host.syntheticCalls).toHaveLength(1)
  })

  test.each(["errored", "completed", "shutdown_approved", "running", "pending"] as const)(
    "#given member status %s #when a send succeeds #then no wake is admitted",
    async (status) => {
      // given
      const fixture = teamFixture()
      const config = enabledConfig(fixture.baseDir)
      const state = makeRuntimeState(randomUUID(), [makeMember({ status })])
      await seedRuntime(fixture.baseDir, state)
      await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "terminal or active" })
      const host = createWakeHost({ directory: fixture.project })

      // when
      await wake(host, config, state.teamRunId)

      // then
      expect(host.syntheticCalls).toHaveLength(0)
      expect(host.getCalls).toHaveLength(0)
      const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
      expect(loaded.members[0]?.status).toBe(status)
    },
  )

  test("#given a member without a session id or missing from state #when a send succeeds #then no wake is admitted", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID(), [makeMember({ sessionId: undefined })])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "no session" })
    const host = createWakeHost({ directory: fixture.project })

    // when
    await wake(host, config, state.teamRunId, ["worker", "ghost"])

    // then
    expect(host.syntheticCalls).toHaveLength(0)
    expect(host.getCalls).toHaveLength(0)
  })

  test.each(["deleting", "deleted", "orphaned"] as const)(
    "#given team status %s #when a wake is attempted #then no wake is admitted",
    async (status) => {
      // given
      const fixture = teamFixture()
      const config = enabledConfig(fixture.baseDir)
      const state = { ...makeRuntimeState(randomUUID()), status }
      await seedRuntime(fixture.baseDir, state)
      const host = createWakeHost({ directory: fixture.project })
      if (status === "orphaned") {
        await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "inactive team" })
      }

      // when
      await wake(host, config, state.teamRunId)

      // then
      expect(host.syntheticCalls).toHaveLength(0)
      expect((await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))).status).toBe(status)
    },
  )

  test("#given a deleted session lookup failure #when a send succeeds #then the member is restored idle without waking", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID())
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "deleted" })
    const host = createWakeHost({ directory: fixture.project })
    host.setGetError(new Error("Session not found"))

    // when
    await wake(host, config, state.teamRunId)

    // then
    expect(host.syntheticCalls).toHaveLength(0)
    expect((await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))).members[0]?.status).toBe("idle")
  })

  test("#given an active or same-second-leading session #when a send succeeds #then no wake is admitted and status is restored", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID())
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "busy" })
    const host = createWakeHost({ directory: fixture.project })
    host.setTime({ created: 1, updated: 2, busy: 5, idle: 4 })

    // when
    await wake(host, config, state.teamRunId)

    // then
    expect(host.syntheticCalls).toHaveLength(0)
    expect((await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))).members[0]?.status).toBe("idle")

    // when: no previous idle marker at all (first execution still running)
    host.setTime({ created: 1, updated: 2, busy: 5 })
    await wake(host, config, state.teamRunId)

    // then
    expect(host.syntheticCalls).toHaveLength(0)
    expect((await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))).members[0]?.status).toBe("idle")
  })

  test("#given a failed session outcome #when a send succeeds #then no wake is admitted and status is restored", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID())
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "failed session" })
    const host = createWakeHost({ directory: fixture.project })
    host.setOutcome("failed")

    // when
    await wake(host, config, state.teamRunId)

    // then
    expect(host.syntheticCalls).toHaveLength(0)
    expect((await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))).members[0]?.status).toBe("idle")
  })

  test("#given the recipient session is the caller #when a send succeeds #then no wake is admitted and status is restored", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID(), [makeMember({ sessionId: "lead-session" })])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "self" })
    const host = createWakeHost({ directory: fixture.project })

    // when
    await wakeIdleTeamRecipients(host.ctx, teamConfigOf(config), {
      teamRunId: state.teamRunId,
      deliveredTo: ["worker"],
      callerSessionID: "lead-session",
    })

    // then
    expect(host.syntheticCalls).toHaveLength(0)
    expect(host.getCalls).toHaveLength(0)
    expect((await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))).members[0]?.status).toBe("idle")
  })

  test("#given no unread mail #when a wake is attempted #then none is admitted and status is restored", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID())
    await seedRuntime(fixture.baseDir, state)
    const host = createWakeHost({ directory: fixture.project })

    // when
    await wake(host, config, state.teamRunId)

    // then
    expect(host.syntheticCalls).toHaveLength(0)
    expect((await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))).members[0]?.status).toBe("idle")
  })

  test("#given synthetic admission fails #when a send succeeds #then the failure is swallowed and status is restored", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID())
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "fail wake" })
    const host = createWakeHost({ directory: fixture.project })
    host.setSyntheticError(new Error("admission denied"))

    // when
    await wake(host, config, state.teamRunId)

    // then
    expect(host.syntheticCalls).toHaveLength(1)
    expect((await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))).members[0]?.status).toBe("idle")
  })

  test("#given public session wake APIs are unavailable #when a send succeeds #then it is skipped without throwing", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID())
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "no api" })
    const ctx = unsafeTestValue<TeamLiveWakeContext>({ session: {} })

    // when
    await wakeIdleTeamRecipients(ctx, teamConfigOf(config), {
      teamRunId: state.teamRunId,
      deliveredTo: ["worker"],
      callerSessionID: "lead-session",
    })

    // then
    expect((await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))).members[0]?.status).toBe("idle")
  })

  test("#given mixed recipients #when woken #then only the idle member wakes and a failure does not block the next recipient", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID(), [
      makeMember({ name: "worker-a", sessionId: "member-a-session", status: "idle" }),
      makeMember({ name: "worker-b", sessionId: "member-b-session", status: "running" }),
      makeMember({ name: "worker-c", sessionId: "member-c-session", status: "idle" }),
    ])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { to: "worker-a", body: "a" })
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { to: "worker-b", body: "b" })
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { to: "worker-c", body: "c" })
    const host = createWakeHost({ directory: fixture.project })
    host.setSyntheticErrorForSession("member-a-session")

    // when
    await wake(host, config, state.teamRunId, ["worker-a", "worker-b", "worker-c"])

    // then
    expect(host.syntheticCalls.map((call) => call.sessionID)).toEqual(["member-a-session", "member-c-session"])
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members.map((member) => [member.name, member.status])).toEqual([
      ["worker-a", "idle"],
      ["worker-b", "running"],
      ["worker-c", "running"],
    ])
  })

  test("#given sender wake then mailbox context hooks #when the wake turn runs #then the envelope is injected once and acked on idle", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID(), [
      makeMember({ name: "lead", sessionId: "lead-session", agentType: "leader", status: "running" }),
      makeMember({ status: "idle" }),
    ])
    await seedRuntime(fixture.baseDir, state)
    const messageId = await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "deliver exactly once" })
    const host = createWakeHost({ directory: fixture.project })
    const cleanupInjectors = await registerTeamInjectors(host.ctx, config)
    const cleanupLifecycle = await registerTeamLifecycle(host.ctx, config)
    onTestFinished(async () => {
      await cleanupLifecycle?.()
      await cleanupInjectors?.()
    })

    // when: sender-side wake is admitted
    await wake(host, config, state.teamRunId)
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.resume).toBe(true)

    // when: the wake execution context hook runs for the synthetic turn
    const wakeContext = contextEvent("member-session", [userMessage("msg_synthetic", buildTeamIdleWakeHint(1))])
    await host.hooks.dispatch("context", wakeContext)

    // then: the real envelope is injected once before the wake hint and reserved as pending
    expect(wakeContext.messages).toHaveLength(2)
    const texts = injectedTexts(wakeContext)
    expect(texts.filter((text) => text.includes("deliver exactly once"))).toHaveLength(1)
    expect(texts[0]).toContain(`messageId="${messageId}"`)
    expect(texts[1]).toBe(buildTeamIdleWakeHint(1))
    let loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members.find((member) => member.name === "worker")).toMatchObject({
      status: "running",
      lastInjectedTurnMarker: "member-session#1",
      pendingInjectedMessageIds: [messageId],
    })

    // when: another context hook runs while the message is still pending
    const nextContext = contextEvent("member-session", [
      userMessage("msg_1", "previous turn"),
      userMessage("msg_2", "next turn"),
    ])
    await host.hooks.dispatch("context", nextContext)

    // then: no duplicate envelope or content is injected
    expect(nextContext.messages).toHaveLength(2)
    expect(injectedTexts(nextContext).some((text) => text.includes("deliver exactly once"))).toBe(false)

    // when: the wake execution succeeds and idles
    await host.hooks.dispatch(
      "experimental.idle",
      unsafeTestValue<SessionIdle>({ sessionID: "member-session", background: [] }),
    )
    await host.events.emit({ type: "session.execution.succeeded", data: { sessionID: "member-session" } })

    // then: the message is acked to processed and the member returns idle
    loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members.find((member) => member.name === "worker")).toMatchObject({
      status: "idle",
      pendingInjectedMessageIds: [],
    })
    const inboxDir = getInboxDir(resolveBaseDir(baseConfig(fixture.baseDir)), state.teamRunId, "worker")
    expect(existsSync(join(inboxDir, "processed", `${messageId}.json`))).toBe(true)
    expect(existsSync(join(inboxDir, `${messageId}.json`))).toBe(false)
  })
})
