import { afterEach, describe, expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionIdle } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { OhMyOpenCodeConfigSchema, type OhMyOpenCodeConfig } from "../config"
import { TeamModeConfigSchema, type TeamModeConfig } from "../config/schema/team-mode"
import { listUnreadMessages } from "../features/team-mode/team-mailbox/inbox"
import { sendMessage } from "../features/team-mode/team-mailbox/send"
import { getInboxDir, resolveBaseDir } from "../features/team-mode/team-registry/paths"
import {
  clearTeamSessionRegistry,
  lookupTeamSession,
  registerTeamSession,
} from "../features/team-mode/team-session-registry"
import {
  loadRuntimeState,
  saveRuntimeState,
  transitionRuntimeState,
} from "../features/team-mode/team-state-store/store"
import type { RuntimeState, RuntimeStateMember } from "../features/team-mode/types"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createTeamIdleWakeHandler, buildTeamIdleWakeHint, type TeamIdleWakeContext } from "./team-idle-wake"
import { createTeamMemberEventHandler, type TeamLifecycleEvent } from "./team-member-events"
import { registerTeamLifecycle } from "./team-lifecycle"
import { createToolHookTestHost } from "./tool-hook-test-host"

type ContextMessage = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]
type SyntheticOutput = Awaited<ReturnType<Plugin.Context["session"]["synthetic"]>>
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
  clearTeamSessionRegistry()
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function teamFixture() {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-team-lifecycle-"))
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
    createdAt: 1,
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
  const config = baseConfig(baseDir)
  mkdirSync(join(baseDir, "runtime", state.teamRunId), { recursive: true })
  await saveRuntimeState(state, config)
}

async function sendFixtureMessage(
  baseDir: string,
  teamRunId: string,
  options: {
    from?: string
    to?: string
    kind?: "message" | "announcement"
    body: string
    messageId?: string
    timestamp?: number
    reserved?: boolean
  },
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
      kind: options.kind ?? "message",
      body: options.body,
      timestamp: options.timestamp ?? 100,
    },
    teamRunId,
    baseConfig(baseDir),
    {
      isLead: from === "lead",
      activeMembers: [to],
      ...(options.reserved ? { reservedRecipients: new Set([to]) } : {}),
    },
  )
  return messageId
}

function idleEvent(sessionID: string): SessionIdle {
  return unsafeTestValue<SessionIdle>({ sessionID, background: [] })
}

function lifecycleEvent(event: TeamLifecycleEvent): TeamLifecycleEvent {
  return event
}

function createIdleHost(options: {
  directory: string
  context?: (sessionID: string) => Promise<ContextMessage[]>
  availableAgents?: AgentListItem[]
  availableModels?: ModelListItem[]
  session?: Partial<SessionInfo>
}) {
  const syntheticCalls: SyntheticInput[] = []
  const switchAgentCalls: SwitchAgentInput[] = []
  const switchModelCalls: SwitchModelInput[] = []
  const order: string[] = []
  let syntheticError: Error | undefined
  let current: SessionInfo = unsafeTestValue<SessionInfo>({
    id: "member-session",
    agent: "build",
    model: { id: "gpt-5.4", providerID: "openai" },
    time: { created: 1, updated: 1 },
    cost: 0,
    tokens: {},
    location: { directory: options.directory },
    ...options.session,
  })
  const ctx = unsafeTestValue<TeamIdleWakeContext>({
    session: {
      async context({ sessionID }: { sessionID: string }) {
        return (await options.context?.(sessionID)) ?? []
      },
      async synthetic(input: SyntheticInput) {
        syntheticCalls.push(input)
        order.push("synthetic")
        if (syntheticError) throw syntheticError
        return unsafeTestValue<SyntheticOutput>({
          id: "msg_synthetic",
          sessionID: input.sessionID,
          time: { created: 0 },
          type: "synthetic",
          payload: { text: input.text },
          delivery: input.delivery ?? "steer",
        })
      },
      async get({ sessionID }: { sessionID: string }) {
        current = { ...current, id: sessionID }
        return current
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
    syntheticCalls,
    switchAgentCalls,
    switchModelCalls,
    order,
    setSyntheticError(error?: Error) {
      syntheticError = error
    },
  }
}

function createLifecycleHost(options: {
  directory: string
  workspaceID?: string
  context?: (sessionID: string) => Promise<ContextMessage[]>
}) {
  const hooks = createSessionHookTestHost(async ({ sessionID }) => (await options.context?.(String(sessionID))) ?? [])
  const events = createEventBusTestHost({ directory: options.directory })
  const syntheticCalls: SyntheticInput[] = []
  const ctx = unsafeTestValue<Pick<Plugin.Context, "location" | "session" | "event" | "agent" | "model">>({
    location: { directory: options.directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    session: {
      ...hooks.session,
      async synthetic(input: SyntheticInput) {
        syntheticCalls.push(input)
        return unsafeTestValue<SyntheticOutput>({
          id: "msg_synthetic",
          sessionID: input.sessionID,
          time: { created: 0 },
          type: "synthetic",
          payload: { text: input.text },
          delivery: input.delivery ?? "steer",
        })
      },
      async get({ sessionID }: { sessionID: string }) {
        return unsafeTestValue<SessionInfo>({
          id: sessionID,
          agent: "build",
          model: { id: "gpt-5.4", providerID: "openai" },
          time: { created: 1, updated: 1 },
          cost: 0,
          tokens: {},
          location: { directory: options.directory },
        })
      },
      async switchAgent() {},
      async switchModel() {},
    },
    event: events.event,
    agent: {
      async list() {
        return { data: [] }
      },
    },
    model: {
      async list() {
        return { data: [] }
      },
    },
  })
  return { ctx, hooks, events, syntheticCalls }
}

describe("OpenCode 2 preview team idle wake hint", () => {
  test("#given unread mail #when the member idles twice in 30s #then one wake hint is admitted and the batch is suppressed", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID())
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "first", timestamp: 100 })
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "second", timestamp: 200 })
    let now = 1_000
    const host = createIdleHost({ directory: fixture.project })
    const handler = createTeamIdleWakeHandler(host.ctx, teamConfigOf(config), { now: () => now })

    // when
    await handler(idleEvent("member-session"))
    await handler(idleEvent("member-session"))

    // then
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]).toMatchObject({
      sessionID: "member-session",
      text: buildTeamIdleWakeHint(2),
      description: "Team idle wake hint",
      delivery: "queue",
      resume: false,
      metadata: { source: "omo-team-idle-wake", teamRunId: state.teamRunId, memberName: "worker", unreadCount: 2 },
    })
    expect(host.syntheticCalls[0]?.text).not.toContain("first")
    expect(host.syntheticCalls[0]?.text).not.toContain("second")

    // when: the 30s suppression expires
    now += 30_000
    await handler(idleEvent("member-session"))
    expect(host.syntheticCalls).toHaveLength(2)
  })

  test("#given pending injected messages #when the member idles successfully #then pending ids are acked and processed", async () => {
    // given: V2 injects request-only envelopes, so stored public context does not contain the message id
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const messageId = randomUUID()
    const state = makeRuntimeState(randomUUID(), [makeMember({ pendingInjectedMessageIds: [messageId] })])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { messageId, body: "pending", reserved: true })
    const host = createIdleHost({ directory: fixture.project, context: async () => [] })
    const handler = createTeamIdleWakeHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(idleEvent("member-session"))

    // then
    expect(host.syntheticCalls).toHaveLength(0)
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members[0]?.pendingInjectedMessageIds).toEqual([])
    const inboxDir = getInboxDir(resolveBaseDir(baseConfig(fixture.baseDir)), state.teamRunId, "worker")
    expect(readdirSync(inboxDir)).toContain("processed")
    expect(readdirSync(join(inboxDir, "processed"))).toContain(`${messageId}.json`)
    expect(readdirSync(inboxDir)).not.toContain(`.delivering-${messageId}.json`)
  })

  test("#given a pending ack and later unread mail #when the member idles #then it acks pending and wakes for the unread message", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const pendingId = randomUUID()
    const unreadId = randomUUID()
    const state = makeRuntimeState(randomUUID(), [makeMember({ pendingInjectedMessageIds: [pendingId] })])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, {
      messageId: pendingId,
      body: "already delivered",
      timestamp: 100,
      reserved: true,
    })
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, {
      messageId: unreadId,
      body: "waiting",
      timestamp: 200,
    })
    const host = createIdleHost({ directory: fixture.project })
    const handler = createTeamIdleWakeHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(idleEvent("member-session"))

    // then
    expect(host.syntheticCalls).toHaveLength(1)
    expect(host.syntheticCalls[0]?.text).toBe(buildTeamIdleWakeHint(1))
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members[0]?.pendingInjectedMessageIds).toEqual([])
    const inboxDir = getInboxDir(resolveBaseDir(baseConfig(fixture.baseDir)), state.teamRunId, "worker")
    expect(readdirSync(join(inboxDir, "processed"))).toContain(`${pendingId}.json`)
    expect(readdirSync(inboxDir)).toContain(`${unreadId}.json`)
  })

  test.each(["errored", "completed", "shutdown_approved"] as const)(
    "#given terminal member status %s #when unread mail exists #then no wake hint is sent",
    async (status) => {
      // given
      const fixture = teamFixture()
      const config = enabledConfig(fixture.baseDir)
      const state = makeRuntimeState(randomUUID(), [makeMember({ status })])
      await seedRuntime(fixture.baseDir, state)
      await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "hello" })
      const host = createIdleHost({ directory: fixture.project })
      const handler = createTeamIdleWakeHandler(host.ctx, teamConfigOf(config))

      // when
      await handler(idleEvent("member-session"))

      // then
      expect(host.syntheticCalls).toHaveLength(0)
      const unread = await listUnreadMessages(state.teamRunId, "worker", baseConfig(fixture.baseDir))
      expect(unread).toHaveLength(1)
    },
  )

  test("#given background work owned by the member #when it idles #then the wake hint waits", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID())
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "wait for shell" })
    const host = createIdleHost({ directory: fixture.project })
    const handler = createTeamIdleWakeHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(
      unsafeTestValue<SessionIdle>({
        sessionID: "member-session",
        background: [{ kind: "shell", sessionID: "member-session", shellID: "sh_1", command: "sleep 10" }],
      }),
    )

    // then
    expect(host.syntheticCalls).toHaveLength(0)
  })

  test("#given a non-member session #when it idles #then no wake hint is sent", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const host = createIdleHost({ directory: fixture.project })
    const handler = createTeamIdleWakeHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(idleEvent("other-session"))

    // then
    expect(host.syntheticCalls).toHaveLength(0)
  })

  test("#given synthetic admission fails #when the member idles again #then the batch was not suppressed", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID())
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "retry" })
    const host = createIdleHost({ directory: fixture.project })
    const handler = createTeamIdleWakeHandler(host.ctx, teamConfigOf(config))
    host.setSyntheticError(new Error("admission denied"))

    // when
    await handler(idleEvent("member-session"))
    host.setSyntheticError(undefined)
    await handler(idleEvent("member-session"))

    // then
    expect(host.syntheticCalls).toHaveLength(2)
  })

  test("#given member agent and model #when the member idles #then validated selection is applied via public switch APIs before synthetic", async () => {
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
    const host = createIdleHost({
      directory: fixture.project,
      availableAgents: [{ id: "atlas", name: "atlas" }],
      availableModels: [
        { id: "gpt-5.4-mini", providerID: "openai", enabled: true, variants: [{ id: "low" }, { id: "high" }] },
      ],
    })
    const handler = createTeamIdleWakeHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(idleEvent("member-session"))

    // then
    expect(host.switchAgentCalls).toEqual([{ sessionID: "member-session", agent: "atlas" }])
    expect(host.switchModelCalls).toEqual([
      { sessionID: "member-session", model: { id: "gpt-5.4-mini", providerID: "openai", variant: "high" } },
    ])
    expect(host.order).toEqual(["agent:atlas", "model:openai/gpt-5.4-mini", "synthetic"])
  })

  test("#given unavailable member agent and model #when the member idles #then routing is skipped without blocking the wake hint", async () => {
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
    const host = createIdleHost({ directory: fixture.project })
    const handler = createTeamIdleWakeHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(idleEvent("member-session"))

    // then
    expect(host.switchAgentCalls).toHaveLength(0)
    expect(host.switchModelCalls).toHaveLength(0)
    expect(host.syntheticCalls).toHaveLength(1)
  })

  test("gates registration on team_mode, local workspace and rolls back setup failures", async () => {
    // given
    const fixture = teamFixture()
    const disabled = createLifecycleHost({ directory: fixture.project })
    expect(
      await registerTeamLifecycle(disabled.ctx, OhMyOpenCodeConfigSchema.parse({ team_mode: { enabled: false } })),
    ).toBeUndefined()
    expect(await registerTeamLifecycle(disabled.ctx, undefined)).toBeUndefined()

    // when: non-local workspace
    const workspace = createLifecycleHost({ directory: fixture.project, workspaceID: "wrk_fixture" })
    expect(await registerTeamLifecycle(workspace.ctx, enabledConfig(fixture.baseDir))).toBeUndefined()

    // when: first hook registration fails
    const failing = createLifecycleHost({ directory: fixture.project })
    const failingCtx = unsafeTestValue<Parameters<typeof registerTeamLifecycle>[0]>({
      ...failing.ctx,
      session: {
        ...failing.ctx.session,
        hook: async () => {
          throw new Error("hook setup failed")
        },
      },
    })
    await expect(registerTeamLifecycle(failingCtx, enabledConfig(fixture.baseDir))).rejects.toThrow("hook setup failed")
    expect(failing.events.subscriberCount()).toBe(0)

    // when: cleanup is idempotent
    const active = createLifecycleHost({ directory: fixture.project })
    const state = makeRuntimeState(randomUUID())
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "cleanup" })
    const cleanup = await registerTeamLifecycle(active.ctx, enabledConfig(fixture.baseDir))
    if (!cleanup) throw new Error("expected lifecycle cleanup")
    onTestFinished(() => cleanup())
    await active.hooks.dispatch("experimental.idle", idleEvent("member-session"))
    expect(active.syntheticCalls).toHaveLength(1)
    await cleanup()
    await cleanup()
    expect(active.events.subscriberCount()).toBe(0)
    await active.hooks.dispatch("experimental.idle", idleEvent("member-session"))
    expect(active.syntheticCalls).toHaveLength(1)
  })

  test("#given a deleted member session #when an idle hook arrives #then it is ignored and the member completes", async () => {
    // given
    const fixture = teamFixture()
    const state = makeRuntimeState(randomUUID(), [makeMember({ status: "running" })])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "after delete" })
    const host = createLifecycleHost({ directory: fixture.project })
    const cleanup = await registerTeamLifecycle(host.ctx, enabledConfig(fixture.baseDir))
    if (!cleanup) throw new Error("expected lifecycle cleanup")
    onTestFinished(() => cleanup())

    // when
    await host.events.emit({ type: "session.deleted", data: { sessionID: "member-session" } })
    await host.hooks.dispatch("experimental.idle", idleEvent("member-session"))

    // then
    expect(host.syntheticCalls).toHaveLength(0)
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members[0]?.status).toBe("completed")
  })
})

describe("OpenCode 2 preview team member lifecycle events", () => {
  test("#given a running member #when execution succeeds #then the member becomes idle", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID(), [makeMember({ status: "running" })])
    await seedRuntime(fixture.baseDir, state)
    const host = createIdleHost({ directory: fixture.project })
    const handler = createTeamMemberEventHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(lifecycleEvent({ type: "session.execution.succeeded", data: { sessionID: "member-session" } }))

    // then
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members[0]?.status).toBe("idle")
  })

  test("#given a running member with a pending live delivery #when execution fails #then the member errors, the message is requeued and the lead is notified", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const messageId = randomUUID()
    const state = makeRuntimeState(randomUUID(), [
      makeMember({ name: "lead", sessionId: "lead-session", agentType: "leader", status: "running" }),
      makeMember({ status: "running", pendingInjectedMessageIds: [messageId] }),
    ])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, {
      messageId,
      body: "in flight",
      reserved: true,
    })
    const host = createIdleHost({ directory: fixture.project, context: async () => [] })
    const handler = createTeamMemberEventHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(
      lifecycleEvent({
        type: "session.execution.failed",
        data: { sessionID: "member-session", error: { message: "provider exploded" } },
      }),
    )

    // then
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    const worker = loaded.members.find((member) => member.name === "worker")
    expect(worker?.status).toBe("errored")
    expect(worker?.pendingInjectedMessageIds).toEqual([])
    const workerInbox = getInboxDir(resolveBaseDir(baseConfig(fixture.baseDir)), state.teamRunId, "worker")
    expect(readdirSync(workerInbox)).toContain(`${messageId}.json`)
    expect(readdirSync(workerInbox)).not.toContain(`.delivering-${messageId}.json`)
    const leadUnread = await listUnreadMessages(state.teamRunId, "lead", baseConfig(fixture.baseDir))
    expect(leadUnread).toHaveLength(1)
    expect(leadUnread[0]?.from).toBe("system")
    expect(leadUnread[0]?.kind).toBe("announcement")
    expect(leadUnread[0]?.body).toContain("provider exploded")
  })

  test("#given a pending peer message already visible in public context #when execution fails #then the member is not marked errored", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const messageId = randomUUID()
    const state = makeRuntimeState(randomUUID(), [
      makeMember({ status: "running", pendingInjectedMessageIds: [messageId] }),
    ])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { messageId, body: "seen", reserved: true })
    const host = createIdleHost({
      directory: fixture.project,
      context: async () => [
        unsafeTestValue<ContextMessage>({
          id: "msg_1",
          type: "user",
          text: `<peer_message from="lead" messageId="${messageId}">seen</peer_message>`,
          time: { created: 1 },
        }),
      ],
    })
    const handler = createTeamMemberEventHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(
      lifecycleEvent({
        type: "session.execution.failed",
        data: { sessionID: "member-session", error: { message: "late failure" } },
      }),
    )

    // then
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members[0]?.status).toBe("running")
    expect(loaded.members[0]?.pendingInjectedMessageIds).toEqual([messageId])
  })

  test("#given execution is interrupted #when the member has a pending delivery #then pending is requeued and a running member becomes idle", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const messageId = randomUUID()
    const state = makeRuntimeState(randomUUID(), [
      makeMember({ name: "lead", sessionId: "lead-session", agentType: "leader", status: "running" }),
      makeMember({ status: "running", pendingInjectedMessageIds: [messageId] }),
    ])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { messageId, body: "interrupted", reserved: true })
    const host = createIdleHost({ directory: fixture.project })
    const handler = createTeamMemberEventHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(
      lifecycleEvent({
        type: "session.execution.interrupted",
        data: { sessionID: "member-session", reason: "user" },
      }),
    )

    // then
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    const worker = loaded.members.find((member) => member.name === "worker")
    expect(worker?.status).toBe("idle")
    expect(worker?.pendingInjectedMessageIds).toEqual([])
    const workerInbox = getInboxDir(resolveBaseDir(baseConfig(fixture.baseDir)), state.teamRunId, "worker")
    expect(readdirSync(workerInbox)).toContain(`${messageId}.json`)
    expect(readdirSync(workerInbox)).not.toContain(`.delivering-${messageId}.json`)
    expect(await listUnreadMessages(state.teamRunId, "lead", baseConfig(fixture.baseDir))).toEqual([])
  })

  test("#given a stale failed event after session replacement #when the error handler settles #then the replacement stays running", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const messageId = randomUUID()
    const state = makeRuntimeState(randomUUID(), [
      makeMember({ status: "running", pendingInjectedMessageIds: [messageId] }),
    ])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { messageId, body: "stale", reserved: true })
    const host = createIdleHost({
      directory: fixture.project,
      context: async () => {
        await transitionRuntimeState(
          state.teamRunId,
          (current) => ({
            ...current,
            members: current.members.map((member) =>
              member.name === "worker"
                ? { ...member, sessionId: "replacement-session", status: "running" as const }
                : member,
            ),
          }),
          baseConfig(fixture.baseDir),
        )
        return []
      },
    })
    const handler = createTeamMemberEventHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(
      lifecycleEvent({
        type: "session.execution.failed",
        data: { sessionID: "member-session", error: { message: "stale" } },
      }),
    )

    // then
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    const worker = loaded.members[0]
    expect(worker?.sessionId).toBe("replacement-session")
    expect(worker?.status).toBe("running")
    expect(worker?.pendingInjectedMessageIds).toEqual([messageId])
  })

  test.each(["running", "idle", "pending"] as const)(
    "#given a %s member #when its session is deleted #then the member completes",
    async (status) => {
      // given
      const fixture = teamFixture()
      const config = enabledConfig(fixture.baseDir)
      const state = makeRuntimeState(randomUUID(), [makeMember({ status })])
      await seedRuntime(fixture.baseDir, state)
      const host = createIdleHost({ directory: fixture.project })
      const handler = createTeamMemberEventHandler(host.ctx, teamConfigOf(config))

      // when
      await handler(lifecycleEvent({ type: "session.deleted", data: { sessionID: "member-session" } }))

      // then
      const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
      expect(loaded.members[0]?.status).toBe("completed")
    },
  )

  test("#given an errored member #when its session is deleted #then the terminal error status is preserved", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID(), [makeMember({ status: "errored" })])
    await seedRuntime(fixture.baseDir, state)
    const host = createIdleHost({ directory: fixture.project })
    const handler = createTeamMemberEventHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(lifecycleEvent({ type: "session.deleted", data: { sessionID: "member-session" } }))

    // then
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members[0]?.status).toBe("errored")
  })

  test("#given a deleted lead session #when the lifecycle handler settles #then the team is orphaned and cleaned up", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID(), [makeMember({ status: "running" })])
    await seedRuntime(fixture.baseDir, state)
    const host = createIdleHost({ directory: fixture.project })
    const handler = createTeamMemberEventHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(lifecycleEvent({ type: "session.deleted", data: { sessionID: "lead-session" } }))

    // then
    expect(existsSync(join(fixture.baseDir, "runtime", state.teamRunId))).toBe(false)
  })

  test("#given a fresh registry lead before disk state persists #when the lead is deleted #then the team is still orphaned and cleaned up", async () => {
    // given
    const fixture = teamFixture()
    const config = enabledConfig(fixture.baseDir)
    const state = makeRuntimeState(randomUUID())
    state.leadSessionId = undefined
    await seedRuntime(fixture.baseDir, state)
    registerTeamSession("lead-session", { teamRunId: state.teamRunId, memberName: "lead", role: "lead" })
    const host = createIdleHost({ directory: fixture.project })
    const handler = createTeamMemberEventHandler(host.ctx, teamConfigOf(config))

    // when
    await handler(lifecycleEvent({ type: "session.deleted", data: { sessionID: "lead-session" } }))

    // then
    expect(existsSync(join(fixture.baseDir, "runtime", state.teamRunId))).toBe(false)
    expect(lookupTeamSession("lead-session")).toBeUndefined()
  })

  test("registration delivers lifecycle events and filters events from another directory", async () => {
    // given
    const fixture = teamFixture()
    const state = makeRuntimeState(randomUUID(), [makeMember({ status: "running" })])
    await seedRuntime(fixture.baseDir, state)
    const host = createLifecycleHost({ directory: fixture.project })
    const cleanup = await registerTeamLifecycle(host.ctx, enabledConfig(fixture.baseDir))
    if (!cleanup) throw new Error("expected lifecycle cleanup")
    onTestFinished(() => cleanup())

    // when: event from another directory is ignored
    await host.events.emit({
      type: "session.execution.succeeded",
      location: { directory: join(fixture.root, "other") },
      data: { sessionID: "member-session" },
    })
    let loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members[0]?.status).toBe("running")

    // when: event from this directory is processed
    await host.events.emit({ type: "session.execution.succeeded", data: { sessionID: "member-session" } })
    loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members[0]?.status).toBe("idle")

    // when: cleanup removes the subscription
    await cleanup()
    await host.events.emit({ type: "session.deleted", data: { sessionID: "member-session" } })
    loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members[0]?.status).toBe("idle")
  })
})

describe("OpenCode 2 preview team lifecycle server wiring", () => {
  function serverContext(directory: string, options: { preview?: boolean; workspaceID?: string } = {}) {
    const hooks = createSessionHookTestHost(async () => [])
    const events = createEventBusTestHost({ directory })
    const tools = createToolHookTestHost()
    const syntheticCalls: SyntheticInput[] = []
    const context = unsafeTestValue<Plugin.Context>({
      app: { version: "2.5.1" },
      options: { experimentalV2: options.preview ?? true },
      location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
      tool: tools.tool,
      session: {
        ...hooks.session,
        async synthetic(input: SyntheticInput) {
          syntheticCalls.push(input)
          return unsafeTestValue<SyntheticOutput>({
            id: "msg_synthetic",
            sessionID: input.sessionID,
            time: { created: 0 },
            type: "synthetic",
            payload: { text: input.text },
            delivery: input.delivery ?? "steer",
          })
        },
        async get({ sessionID }: { sessionID: string }) {
          return unsafeTestValue<SessionInfo>({
            id: sessionID,
            agent: "build",
            model: { id: "gpt-5.4", providerID: "openai" },
            time: { created: 1, updated: 1 },
            cost: 0,
            tokens: {},
            location: { directory },
          })
        },
        async switchAgent() {},
        async switchModel() {},
      },
      agent: {
        async transform() {
          return { async dispose() {} }
        },
        async list() {
          return { data: [] }
        },
      },
      model: {
        async transform() {
          return { async dispose() {} }
        },
        async list() {
          return { data: [] }
        },
        async default() {
          return { data: undefined }
        },
      },
      mcp: createMcpTestHost().mcp,
      event: events.event,
    })
    return { context, hooks, events, syntheticCalls }
  }

  const originalHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }

  test.each([
    { label: "preview enabled", preview: true, config: { team_mode: { enabled: true } }, active: true },
    { label: "preview off", preview: false, config: { team_mode: { enabled: true } }, active: false },
    { label: "team mode disabled", preview: true, config: { team_mode: { enabled: false } }, active: false },
    {
      label: "invalid config",
      preview: true,
      config: { team_mode: { enabled: true, max_members: 99 } },
      active: false,
    },
    {
      label: "non-local workspace",
      preview: true,
      config: { team_mode: { enabled: true } },
      active: false,
      workspaceID: "wrk_fixture",
    },
  ])("gates idle wake and lifecycle events through server-entry: $label", async (spec) => {
    // given
    const fixture = teamFixture()
    const home = join(fixture.root, "home")
    mkdirSync(home, { recursive: true })
    process.env.HOME = home
    process.env.USERPROFILE = home
    onTestFinished(() => {
      if (originalHome.HOME === undefined) delete process.env.HOME
      else process.env.HOME = originalHome.HOME
      if (originalHome.USERPROFILE === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = originalHome.USERPROFILE
    })
    mkdirSync(join(fixture.project, ".omo"), { recursive: true })
    writeFileSync(
      join(fixture.project, ".omo", "omo.json"),
      JSON.stringify({
        "[opencode]": { ...spec.config, team_mode: { ...spec.config.team_mode, base_dir: fixture.baseDir } },
      }),
    )
    const state = makeRuntimeState(randomUUID(), [makeMember({ status: "running" })])
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, { body: "server wake" })
    const host = serverContext(fixture.project, {
      preview: spec.preview,
      ...("workspaceID" in spec ? { workspaceID: spec.workspaceID } : {}),
    })

    // when
    const cleanup = await opencodeV2Server.setup(host.context)
    onTestFinished(() => cleanup?.())
    await host.hooks.dispatch("experimental.idle", idleEvent("member-session"))
    await host.events.emit({ type: "session.execution.succeeded", data: { sessionID: "member-session" } })

    // then
    expect(host.syntheticCalls).toHaveLength(spec.active ? 1 : 0)
    if (spec.active) {
      expect(host.syntheticCalls[0]?.text).toBe(buildTeamIdleWakeHint(1))
    }
    const loaded = await loadRuntimeState(state.teamRunId, baseConfig(fixture.baseDir))
    expect(loaded.members[0]?.status).toBe(spec.active ? "idle" : "running")
  })
})
