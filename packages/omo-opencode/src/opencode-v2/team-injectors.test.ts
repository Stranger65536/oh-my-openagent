import { afterEach, describe, expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { OhMyOpenCodeConfigSchema, type OhMyOpenCodeConfig } from "../config"
import { TeamModeConfigSchema, type TeamModeConfig } from "../config/schema/team-mode"
import { sendMessage } from "../features/team-mode/team-mailbox/send"
import {
  clearTeamSessionRegistry,
  lookupTeamSession,
  registerTeamSession,
} from "../features/team-mode/team-session-registry"
import { loadRuntimeState, saveRuntimeState } from "../features/team-mode/team-state-store/store"
import type { RuntimeState } from "../features/team-mode/types"
import { TEAM_MODE_STATUS_MARKER, createTeamModeStatusInjector } from "../hooks/team-mode-status-injector/hook"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { registerTeamInjectors } from "./team-injectors"
import { createToolHookTestHost } from "./tool-hook-test-host"

type StoredMessage = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]

function createEventHost(directory: string) {
  type Subscriber = {
    types: readonly string[]
    events: Array<{ event: unknown; done: PromiseWithResolvers<void> }>
    wake?: () => void
    closed: boolean
  }
  const subscribers = new Set<Subscriber>()
  const signal = (subscriber: Subscriber) => {
    const wake = subscriber.wake
    subscriber.wake = undefined
    wake?.()
  }
  return {
    subscribe({ types = [], signal: abort }: { types?: readonly string[]; signal?: AbortSignal }) {
      const subscriber: Subscriber = { types, events: [], closed: false }
      subscribers.add(subscriber)
      const close = () => {
        subscriber.closed = true
        signal(subscriber)
      }
      if (abort?.aborted) subscriber.closed = true
      else abort?.addEventListener("abort", close, { once: true })
      return (async function* () {
        try {
          while (!subscriber.closed) {
            if (subscriber.events.length === 0) {
              await new Promise<void>((resolve) => {
                subscriber.wake = resolve
                if (subscriber.closed) resolve()
              })
            }
            while (subscriber.events.length > 0 && !subscriber.closed) {
              const item = subscriber.events.shift()
              if (!item) break
              yield item.event
              item.done.resolve()
            }
          }
        } finally {
          abort?.removeEventListener("abort", close)
          subscribers.delete(subscriber)
        }
      })()
    },
    async emit(type: string, sessionID: string) {
      const pending: Promise<void>[] = []
      for (const subscriber of subscribers) {
        if (!subscriber.types.includes(type)) continue
        const done = Promise.withResolvers<void>()
        subscriber.events.push({
          event: { id: `evt_${type}`, type, location: { directory, workspaceID: undefined }, data: { sessionID } },
          done,
        })
        signal(subscriber)
        pending.push(done.promise)
      }
      if (pending.length === 0) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all(pending),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`waited 2s for ${type} event`)), 2_000)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    },
    subscriberCount: () => subscribers.size,
  }
}

function teamFixture() {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-team-injectors-"))
  const project = join(root, "project")
  mkdirSync(project, { recursive: true })
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return { root, project, baseDir: join(project, ".omo", "team-state") }
}

function enabledConfig(baseDir: string, extra: Record<string, unknown> = {}): OhMyOpenCodeConfig {
  return OhMyOpenCodeConfigSchema.parse({ team_mode: { enabled: true, base_dir: baseDir, ...extra } })
}

function teamConfigOf(config: OhMyOpenCodeConfig): TeamModeConfig {
  if (!config.team_mode) throw new Error("Missing team_mode fixture")
  return config.team_mode
}

function runtimeState(sessionID: string | undefined, teamRunId = randomUUID()): RuntimeState {
  return {
    version: 1,
    teamRunId,
    teamName: "team-alpha",
    specSource: "project",
    createdAt: 1,
    status: "active",
    leadSessionId: "lead-session",
    members: [
      {
        name: "member-a",
        ...(sessionID === undefined ? {} : { sessionId: sessionID }),
        agentType: "general-purpose",
        status: "running",
        pendingInjectedMessageIds: [],
      },
    ],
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

async function seedRuntime(baseDir: string, state: RuntimeState) {
  const config = TeamModeConfigSchema.parse({ base_dir: baseDir, enabled: true })
  mkdirSync(join(baseDir, "runtime", state.teamRunId), { recursive: true })
  await saveRuntimeState(state, config)
}

async function sendFixtureMessage(baseDir: string, teamRunId: string, body: string, timestamp = 1) {
  const messageId = randomUUID()
  await sendMessage(
    {
      version: 1,
      messageId,
      from: "lead",
      to: "member-a",
      kind: "message",
      body,
      timestamp,
    },
    teamRunId,
    TeamModeConfigSchema.parse({ base_dir: baseDir, enabled: true }),
    { isLead: true, activeMembers: ["lead", "member-a"] },
  )
  return messageId
}

function userMessage(id: string, text: string): SessionContext["messages"][number] {
  return unsafeTestValue({ role: "user", id, content: [{ type: "text", text }] })
}

function assistantMessage(id: string, text: string): SessionContext["messages"][number] {
  return unsafeTestValue({ role: "assistant", id, content: [{ type: "text", text }] })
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

function storedMessage(id: string, type: "user" | "synthetic", text: string): StoredMessage {
  return unsafeTestValue({ id, type, text, time: { created: 1 } })
}

function createHost(options: { directory: string; history?: Map<string, StoredMessage[]>; workspaceID?: string }) {
  const history = options.history ?? new Map<string, StoredMessage[]>()
  const hooks = createSessionHookTestHost(async ({ sessionID }) => history.get(String(sessionID)) ?? [])
  const events = createEventHost(options.directory)
  const ctx = {
    location: { directory: options.directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    session: hooks.session,
    event: events,
  } as unknown as Pick<Plugin.Context, "location" | "session" | "event">
  return { hooks, events, history, ctx }
}

function injectedText(message: SessionContext["messages"][number] | undefined): string {
  if (!message || message.role !== "user") return ""
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
}

function createEmptyModelContext() {
  return {
    agent: { async transform() { return { async dispose() {} } } },
    model: {
      async list() { return { data: [] } },
      async default() { return { data: undefined } },
    },
    mcp: createMcpTestHost().mcp,
  }
}

const originalIsolationEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
  OMO_PROFILE: process.env.OMO_PROFILE,
  OCX_PROFILE: process.env.OCX_PROFILE,
} as const

function isolateHome(directory: string): () => void {
  const home = join(directory, "home")
  mkdirSync(home, { recursive: true })
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.OPENCODE_CONFIG_DIR
  delete process.env.OMO_PROFILE
  delete process.env.OCX_PROFILE
  return () => {
    for (const name of Object.keys(originalIsolationEnv) as Array<keyof typeof originalIsolationEnv>) {
      const value = originalIsolationEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

describe("OpenCode 2 preview team mode status injector", () => {
  afterEach(() => clearTeamSessionRegistry())

  test("injects the V1 team mode status once before the latest human message without mutating it", async () => {
    // given
    const fixture = teamFixture()
    const history = new Map([["session-status", [storedMessage("msg_1", "user", "team mode please")]]])
    const host = createHost({ directory: fixture.project, history })
    const cleanup = await registerTeamInjectors(host.ctx, enabledConfig(fixture.baseDir))
    onTestFinished(() => cleanup?.())
    const event = contextEvent("session-status", [userMessage("msg_1", "team mode please")])
    const original = event.messages[0]
    const snapshot = structuredClone(original)

    // when
    await host.hooks.dispatch("context", event)

    // then
    expect(event.messages).toHaveLength(2)
    const injected = event.messages[0]
    expect(injected?.role).toBe("user")
    expect(injected && "id" in injected ? injected.id : undefined).toBeUndefined()
    expect(injected && "metadata" in injected ? injected.metadata : undefined).toBeUndefined()
    expect(injectedText(injected)).toContain(TEAM_MODE_STATUS_MARKER)
    expect(event.messages[1]).toBe(original)
    expect(event.messages[1]).toEqual(snapshot)
    expect(history.get("session-status")?.[0]?.text).toBe("team mode please")

    const v1Output = {
      messages: [
        {
          info: { role: "user", sessionID: "session-status" },
          parts: [{ type: "text", text: "team mode please" }],
        },
      ],
    }
    await createTeamModeStatusInjector(teamConfigOf(enabledConfig(fixture.baseDir)))[
      "experimental.chat.messages.transform"
    ]?.({ sessionID: "session-status" }, v1Output)
    expect(injectedText(injected)).toBe(v1Output.messages[0]?.parts[0]?.text ?? "")

    await host.hooks.dispatch("context", event)
    expect(event.messages).toHaveLength(2)
    expect(event.messages.filter((message) => injectedText(message).includes(TEAM_MODE_STATUS_MARKER))).toHaveLength(1)
  })

  test("injects status even when a real user prompt quotes the status marker", async () => {
    // given
    const fixture = teamFixture()
    const prompt = `team mode: explain ${TEAM_MODE_STATUS_MARKER}`
    const history = new Map([["session-status-marker", [storedMessage("msg_marker", "user", prompt)]]])
    const host = createHost({ directory: fixture.project, history })
    const cleanup = await registerTeamInjectors(host.ctx, enabledConfig(fixture.baseDir))
    onTestFinished(() => cleanup?.())
    const event = contextEvent("session-status-marker", [userMessage("msg_marker", prompt)])

    // when
    await host.hooks.dispatch("context", event)

    // then
    expect(event.messages).toHaveLength(2)
    expect(event.messages[0] && "id" in event.messages[0] ? event.messages[0].id : undefined).toBeUndefined()
    expect(injectedText(event.messages[0])).toContain(TEAM_MODE_STATUS_MARKER)
    expect(injectedText(event.messages[1])).toContain(TEAM_MODE_STATUS_MARKER)
  })

  test("requires a real stored user prompt and honors keyword and code exclusions", async () => {
    // given
    const fixture = teamFixture()
    const history = new Map<string, StoredMessage[]>([
      ["session-disabled-keyword", [storedMessage("m1", "user", "team mode please")]],
      ["session-synthetic", [storedMessage("m2", "synthetic", "team mode please")]],
      ["session-internal", [storedMessage("m3", "user", "team mode please")]],
      ["session-code", [storedMessage("m4", "user", "`team mode` please")]],
      ["session-plain", [storedMessage("m5", "user", "please fix the build")]],
    ])
    const host = createHost({ directory: fixture.project, history })
    const cleanup = await registerTeamInjectors(
      host.ctx,
      OhMyOpenCodeConfigSchema.parse({
        team_mode: { enabled: true, base_dir: fixture.baseDir },
        keyword_detector: { disabled_keywords: ["team"] },
      }),
    )
    onTestFinished(() => cleanup?.())
    const disabledKeywordEvent = contextEvent("session-disabled-keyword", [userMessage("m1", "team mode please")])
    await host.hooks.dispatch("context", disabledKeywordEvent)
    expect(disabledKeywordEvent.messages).toHaveLength(1)

    // when: keyword enabled for the remaining profiles
    await cleanup?.()
    const enabled = await registerTeamInjectors(host.ctx, enabledConfig(fixture.baseDir))
    onTestFinished(() => enabled?.())
    const cases = [
      contextEvent("session-synthetic", [userMessage("m2", "team mode please")]),
      contextEvent("session-internal", [userMessage("m3", "<!-- OMO_INTERNAL_INITIATOR --> team mode please")]),
      contextEvent("session-code", [userMessage("m4", "`team mode` please")]),
      contextEvent("session-plain", [userMessage("m5", "please fix the build")]),
    ]
    for (const event of cases) await host.hooks.dispatch("context", event)

    // then
    for (const event of cases) {
      expect(event.messages, String(event.sessionID)).toHaveLength(1)
      expect(injectedText(event.messages[0])).not.toContain(TEAM_MODE_STATUS_MARKER)
    }
  })

  test("contains stored-prompt verification errors and honors V1 disabled_hooks and non-local workspace gates", async () => {
    // given
    const fixture = teamFixture()
    const failure = new Error("session context read failed")
    const hooks = createSessionHookTestHost(async () => {
      throw failure
    })
    const events = createEventHost(fixture.project)
    const ctx = {
      location: { directory: fixture.project },
      session: hooks.session,
      event: events,
    } as unknown as Pick<Plugin.Context, "location" | "session" | "event">
    const cleanup = await registerTeamInjectors(
      ctx,
      OhMyOpenCodeConfigSchema.parse({
        team_mode: { enabled: true, base_dir: fixture.baseDir },
        disabled_hooks: ["team-mode-status-injector", "team-mailbox-injector"],
      }),
    )
    onTestFinished(() => cleanup?.())

    // when: stored prompt verification fails
    const failedRead = contextEvent("session-error", [userMessage("m1", "team mode please")])
    await hooks.dispatch("context", failedRead)

    // then: request stays unchanged
    expect(failedRead.messages).toHaveLength(1)
    expect(injectedText(failedRead.messages[0])).not.toContain(TEAM_MODE_STATUS_MARKER)

    // given: disabled_hooks do not gate the V1 transforms
    const working = createHost({
      directory: fixture.project,
      history: new Map([["session-disabled-hooks", [storedMessage("m2", "user", "team mode please")]]]),
    })
    const cleanupDisabled = await registerTeamInjectors(
      working.ctx,
      OhMyOpenCodeConfigSchema.parse({
        team_mode: { enabled: true, base_dir: fixture.baseDir },
        disabled_hooks: ["team-mode-status-injector", "team-mailbox-injector"],
      }),
    )
    onTestFinished(() => cleanupDisabled?.())

    // when
    const disabledHooksEvent = contextEvent("session-disabled-hooks", [userMessage("m2", "team mode please")])
    await working.hooks.dispatch("context", disabledHooksEvent)

    // then
    expect(injectedText(disabledHooksEvent.messages[0])).toContain(TEAM_MODE_STATUS_MARKER)

    // when: the workspace is non-local
    const workspace = createHost({ directory: fixture.project, workspaceID: "wrk_fixture" })
    expect(await registerTeamInjectors(workspace.ctx, enabledConfig(fixture.baseDir))).toBeUndefined()
    const workspaceEvent = contextEvent("session-workspace", [userMessage("m3", "team mode please")])
    await workspace.hooks.dispatch("context", workspaceEvent)

    // then
    expect(workspaceEvent.messages).toHaveLength(1)
  })
})

describe("OpenCode 2 preview team mailbox injector", () => {
  afterEach(() => clearTeamSessionRegistry())

  test("injects a member envelope once and reserves delivery for the turn", async () => {
    // given
    const fixture = teamFixture()
    const state = runtimeState("session-member")
    await seedRuntime(fixture.baseDir, state)
    const messageId = await sendFixtureMessage(fixture.baseDir, state.teamRunId, "hello from lead")
    const host = createHost({ directory: fixture.project })
    const config = enabledConfig(fixture.baseDir)
    const cleanup = await registerTeamInjectors(host.ctx, config)
    onTestFinished(() => cleanup?.())
    const first = contextEvent("session-member", [userMessage("m1", "please continue")])
    const original = first.messages[0]
    const snapshot = structuredClone(original)

    // when
    await host.hooks.dispatch("context", first)

    // then
    expect(first.messages).toHaveLength(2)
    expect(injectedText(first.messages[0])).toContain('<peer_message from="lead"')
    expect(injectedText(first.messages[0])).toContain("hello from lead")
    expect(first.messages[1]).toBe(original)
    expect(first.messages[1]).toEqual(snapshot)
    const loaded = await loadRuntimeState(state.teamRunId, teamConfigOf(config))
    const member = loaded.members.find((entry) => entry.name === "member-a")
    expect(member?.lastInjectedTurnMarker).toBe("session-member#1")
    expect(member?.pendingInjectedMessageIds).toEqual([messageId])

    // when: same turn request is repeated
    const repeated = contextEvent("session-member", [userMessage("m1", "please continue")])
    await host.hooks.dispatch("context", repeated)
    expect(repeated.messages).toHaveLength(1)
    expect(injectedText(repeated.messages[0])).not.toContain("<peer_message")

    // when: a later turn arrives while delivery remains unacknowledged
    const later = contextEvent("session-member", [
      userMessage("m1", "please continue"),
      assistantMessage("a1", "previous answer"),
      userMessage("m2", "next turn"),
    ])
    await host.hooks.dispatch("context", later)
    expect(later.messages).toHaveLength(3)
    expect(later.messages.some((message) => injectedText(message).includes("<peer_message"))).toBe(false)
    const afterLater = await loadRuntimeState(state.teamRunId, teamConfigOf(config))
    expect(afterLater.members[0]?.pendingInjectedMessageIds).toEqual([messageId])
  })

  test("resolves fresh registry sessions and falls back to disk when registry points to another team", async () => {
    // given: registry has the member session while disk state has no session id yet
    const fixture = teamFixture()
    const state = runtimeState(undefined)
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, "fresh registry hello")
    registerTeamSession("session-member", { teamRunId: state.teamRunId, memberName: "member-a", role: "member" })
    const host = createHost({ directory: fixture.project })
    const cleanup = await registerTeamInjectors(host.ctx, enabledConfig(fixture.baseDir))
    onTestFinished(() => cleanup?.())
    const fresh = contextEvent("session-member", [userMessage("m1", "continue")])
    await host.hooks.dispatch("context", fresh)
    expect(fresh.messages).toHaveLength(2)
    expect(injectedText(fresh.messages[0])).toContain("fresh registry hello")
    await cleanup?.()
    clearTeamSessionRegistry()

    // given: registry points at the wrong team while disk state has the correct member
    const correctTeam = runtimeState("other-member-session")
    const wrongTeam = runtimeState("wrong-session")
    const correctFixture = teamFixture()
    await seedRuntime(correctFixture.baseDir, correctTeam)
    await seedRuntime(correctFixture.baseDir, wrongTeam)
    await sendFixtureMessage(correctFixture.baseDir, correctTeam.teamRunId, "message for the correct team", 1)
    await sendFixtureMessage(correctFixture.baseDir, wrongTeam.teamRunId, "message for the wrong team", 2)
    registerTeamSession("other-member-session", {
      teamRunId: wrongTeam.teamRunId,
      memberName: "member-a",
      role: "member",
    })
    const fallbackHost = createHost({ directory: correctFixture.project })
    const fallbackCleanup = await registerTeamInjectors(fallbackHost.ctx, enabledConfig(correctFixture.baseDir))
    onTestFinished(() => fallbackCleanup?.())

    // when
    const fallback = contextEvent("other-member-session", [userMessage("m1", "continue")])
    await fallbackHost.hooks.dispatch("context", fallback)

    // then
    expect(fallback.messages).toHaveLength(2)
    expect(injectedText(fallback.messages[0])).toContain("message for the correct team")
    expect(injectedText(fallback.messages[0])).not.toContain("message for the wrong team")
  })

  test("leaves non-members unchanged and contains mailbox resolution failures", async () => {
    // given: non-member session
    const fixture = teamFixture()
    const host = createHost({ directory: fixture.project })
    const cleanup = await registerTeamInjectors(host.ctx, enabledConfig(fixture.baseDir))
    onTestFinished(() => cleanup?.())
    const nonMember = contextEvent("session-non-member", [userMessage("m1", "team mode please")])
    await host.hooks.dispatch("context", nonMember)
    expect(nonMember.messages).toHaveLength(1)
    expect(injectedText(nonMember.messages[0])).not.toContain("<peer_message")

    // given: base_dir is a file, so active-team discovery fails
    const brokenBase = join(fixture.root, "not-a-directory")
    writeFileSync(brokenBase, "fixture")
    const brokenHost = createHost({ directory: fixture.project })
    const brokenCleanup = await registerTeamInjectors(brokenHost.ctx, enabledConfig(brokenBase))
    onTestFinished(() => brokenCleanup?.())

    // when
    const broken = contextEvent("session-broken", [userMessage("m1", "continue")])
    await brokenHost.hooks.dispatch("context", broken)

    // then
    expect(broken.messages).toHaveLength(1)
    expect(injectedText(broken.messages[0])).not.toContain("<peer_message")
  })

  test("clears session state on deletion and removes the mailbox injection after cleanup", async () => {
    // given
    const fixture = teamFixture()
    const history = new Map<string, StoredMessage[]>([
      ["session-delete", [storedMessage("m1", "user", "team mode please")]],
      ["session-live", [storedMessage("m2", "user", "team mode please")]],
    ])
    const host = createHost({ directory: fixture.project, history })
    const cleanup = await registerTeamInjectors(host.ctx, enabledConfig(fixture.baseDir))
    onTestFinished(() => cleanup?.())
    registerTeamSession("session-delete", { teamRunId: "team-run", memberName: "member-a", role: "member" })
    const first = contextEvent("session-delete", [userMessage("m1", "team mode please")])
    await host.hooks.dispatch("context", first)
    expect(first.messages).toHaveLength(2)

    // when
    await host.events.emit("session.deleted", "session-delete")
    const afterDeletion = contextEvent("session-delete", [userMessage("m1", "team mode please")])
    await host.hooks.dispatch("context", afterDeletion)

    // then
    expect(afterDeletion.messages).toHaveLength(1)
    expect(lookupTeamSession("session-delete")).toBeUndefined()
    await cleanup?.()
    expect(host.events.subscriberCount()).toBe(0)
    const live = contextEvent("session-live", [userMessage("m2", "team mode please")])
    await host.hooks.dispatch("context", live)
    expect(live.messages).toHaveLength(1)
  })

  test("releases a reserved mailbox message when cleanup cancels an in-flight poll", async () => {
    // given
    const fixture = teamFixture()
    const state = runtimeState("session-cleanup")
    const member = state.members[0]
    if (!member) throw new Error("expected seeded member")
    state.members[0] = {
      ...member,
      lastInjectedTurnMarker: "session-cleanup#1",
      pendingInjectedMessageIds: ["msg_reserved"],
    }
    await seedRuntime(fixture.baseDir, state)
    const host = createHost({ directory: fixture.project })
    const config = enabledConfig(fixture.baseDir)
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const cleanup = await registerTeamInjectors(host.ctx, config, {
      pollAndBuildInjection: async () => {
        started.resolve()
        await gate.promise
        return {
          injected: true,
          content: '<peer_message from="lead">reserved</peer_message>',
          messageIds: ["msg_reserved"],
        }
      },
    })
    onTestFinished(() => cleanup?.())
    const event = contextEvent("session-cleanup", [userMessage("m1", "continue")])

    // when
    const dispatch = host.hooks.dispatch("context", event)
    await started.promise
    await cleanup?.()
    gate.resolve()
    await dispatch

    // then
    expect(event.messages).toHaveLength(1)
    expect(injectedText(event.messages[0])).not.toContain("<peer_message")
    const loaded = await loadRuntimeState(state.teamRunId, teamConfigOf(config))
    expect(loaded.members[0]?.pendingInjectedMessageIds).toEqual([])
    expect(loaded.members[0]?.lastInjectedTurnMarker).toBeUndefined()
  })

  test("rolls back registrations when mailbox hook setup fails", async () => {
    // given
    const fixture = teamFixture()
    const host = createHost({ directory: fixture.project })
    const failure = new Error("second context registration failed")
    let calls = 0
    let disposed = 0
    const hook: Plugin.Context["session"]["hook"] = async (name, handler) => {
      calls += 1
      if (calls === 2) throw failure
      const registration = await host.hooks.session.hook(name, handler)
      return {
        dispose: async () => {
          disposed += 1
          await registration.dispose()
        },
      }
    }
    const ctx = {
      ...host.ctx,
      session: { ...host.hooks.session, hook },
    } as Pick<Plugin.Context, "location" | "session" | "event">

    // when
    await expect(registerTeamInjectors(ctx, enabledConfig(fixture.baseDir))).rejects.toBe(failure)

    // then
    expect(disposed).toBe(1)
    expect(host.events.subscriberCount()).toBe(0)
  })
})

describe("OpenCode 2 preview team injector server wiring", () => {
  afterEach(() => clearTeamSessionRegistry())

  function serverContext(
    directory: string,
    history: Map<string, StoredMessage[]>,
    options: { preview?: boolean; workspaceID?: string } = {},
  ) {
    const hooks = createSessionHookTestHost(async ({ sessionID }) => history.get(String(sessionID)) ?? [])
    const events = createEventHost(directory)
    const tools = createToolHookTestHost()
    const context = {
      app: { version: "2.5.1" },
      options: { experimentalV2: options.preview ?? true },
      location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
      tool: tools.tool,
      session: hooks.session,
      ...createEmptyModelContext(),
      event: events,
    } as Plugin.Context
    return { context, hooks, events }
  }

  test.each([
    { label: "preview enabled", preview: true, config: { team_mode: { enabled: true } }, active: true },
    { label: "preview off", preview: false, config: { team_mode: { enabled: true } }, active: false },
    { label: "team mode disabled", preview: true, config: { team_mode: { enabled: false } }, active: false },
    { label: "invalid config", preview: true, config: { team_mode: { enabled: true, max_members: 99 } }, active: false },
    { label: "non-local workspace", preview: true, config: { team_mode: { enabled: true } }, active: false, workspaceID: "wrk_fixture" },
  ])("gates status injection through server-entry: $label", async ({ preview, config, active, workspaceID }) => {
    // given
    const fixture = teamFixture()
    const restoreHome = isolateHome(fixture.root)
    onTestFinished(restoreHome)
    mkdirSync(join(fixture.project, ".omo"), { recursive: true })
    writeFileSync(
      join(fixture.project, ".omo", "omo.json"),
      JSON.stringify({ "[opencode]": { ...config, team_mode: { ...config.team_mode, base_dir: fixture.baseDir } } }),
    )
    const history = new Map([["session-server", [storedMessage("m1", "user", "team mode please")]]])
    const host = serverContext(fixture.project, history, { preview, ...(workspaceID ? { workspaceID } : {}) })

    // when
    const cleanup = await opencodeV2Server.setup(host.context)
    onTestFinished(() => cleanup?.())
    const event = contextEvent("session-server", [userMessage("m1", "team mode please")])
    await host.hooks.dispatch("context", event)

    // then
    expect(injectedText(event.messages[0]).includes(TEAM_MODE_STATUS_MARKER)).toBe(active)
    if (active) expect(event.messages).toHaveLength(2)
    else expect(event.messages).toHaveLength(1)
  })

  test("wires mailbox injection through server-entry and removes it on cleanup", async () => {
    // given
    const fixture = teamFixture()
    const restoreHome = isolateHome(fixture.root)
    onTestFinished(restoreHome)
    mkdirSync(join(fixture.project, ".omo"), { recursive: true })
    writeFileSync(
      join(fixture.project, ".omo", "omo.json"),
      JSON.stringify({ "[opencode]": { team_mode: { enabled: true, base_dir: fixture.baseDir } } }),
    )
    const state = runtimeState("session-server-member")
    await seedRuntime(fixture.baseDir, state)
    await sendFixtureMessage(fixture.baseDir, state.teamRunId, "server mailbox hello")
    const host = serverContext(fixture.project, new Map())

    // when
    const cleanup = await opencodeV2Server.setup(host.context)
    const first = contextEvent("session-server-member", [userMessage("m1", "continue")])
    await host.hooks.dispatch("context", first)

    // then
    expect(first.messages).toHaveLength(2)
    expect(injectedText(first.messages[0])).toContain("server mailbox hello")
    await cleanup?.()
    const afterCleanup = contextEvent("session-server-member", [userMessage("m2", "continue")])
    await host.hooks.dispatch("context", afterCleanup)
    expect(afterCleanup.messages).toHaveLength(1)
  })
})
