import { afterEach, describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { CallID, type ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { OhMyOpenCodeConfigSchema, type OhMyOpenCodeConfig, type TeamModeConfig } from "../config"
import { createTeamDeleteTool } from "../features/team-mode/tools/lifecycle-shutdown-tools"
import {
  clearTeamSessionRegistry,
  lookupTeamSession,
  registerTeamSession,
} from "../features/team-mode/team-session-registry"
import * as runtimeStateStore from "../features/team-mode/team-state-store/store"
import type { RuntimeState, RuntimeStateMember } from "../features/team-mode/types"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { createTeamSessionCleanupAdapter } from "./team-delete-sessions"
import { createToolHookTestHost } from "./tool-hook-test-host"
import { registerTeamTools } from "./team-tools"

const LEAD_SESSION = "lead-session"
let callSequence = 0

afterEach(() => {
  clearTeamSessionRegistry()
})

function tempDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function configFor(baseDir: string, overrides: Record<string, unknown> = {}): OhMyOpenCodeConfig {
  return OhMyOpenCodeConfigSchema.parse({
    team_mode: { enabled: true, base_dir: baseDir },
    ...overrides,
  })
}

function teamConfigOf(config: OhMyOpenCodeConfig): TeamModeConfig {
  if (!config.team_mode) throw new Error("Missing team_mode config fixture")
  return config.team_mode
}

function teamMember(
  name: string,
  status: RuntimeStateMember["status"],
  options: Partial<RuntimeStateMember> = {},
): RuntimeStateMember {
  return {
    name,
    agentType: name === "lead" ? "leader" : "general-purpose",
    status,
    pendingInjectedMessageIds: [],
    ...options,
  }
}

function makeRuntimeState(
  teamRunId: string,
  members: RuntimeStateMember[],
  overrides: Partial<RuntimeState> = {},
): RuntimeState {
  return {
    version: 1,
    teamRunId,
    teamName: "qa-team",
    specSource: "user",
    createdAt: 1_700_000_000_000,
    status: "active",
    leadSessionId: LEAD_SESSION,
    members,
    shutdownRequests: [],
    bounds: {
      maxMembers: 8,
      maxParallelMembers: 4,
      maxMessagesPerRun: 10000,
      maxWallClockMinutes: 120,
      maxMemberTurns: 500,
    },
    ...overrides,
  }
}

function writeTeamFixture(options: {
  directory: string
  members: RuntimeStateMember[]
  status?: RuntimeState["status"]
  leadSessionId?: string
}) {
  const baseDir = join(options.directory, "team-state")
  const teamRunId = randomUUID()
  const state = makeRuntimeState(teamRunId, options.members, {
    ...(options.status === undefined ? {} : { status: options.status }),
    ...(options.leadSessionId === undefined ? {} : { leadSessionId: options.leadSessionId }),
  })
  const runtimeDir = join(baseDir, "runtime", teamRunId)
  const stateFile = join(runtimeDir, "state.json")
  writeJson(stateFile, state)
  return { baseDir, teamRunId, state, runtimeDir, stateFile }
}

type InterruptHandler = (sessionID: string) => Promise<{ interrupted: boolean }>

function createInterruptSessionHost(options: { getInfo?: (sessionID: string) => unknown } = {}) {
  const calls: string[] = []
  let handler: InterruptHandler = async () => ({ interrupted: true })
  const session = unsafeTestValue<Plugin.Context["session"]>({
    ...(options.getInfo
      ? {
          async get({ sessionID }: { sessionID: string }) {
            return unsafeTestValue<Awaited<ReturnType<Plugin.Context["session"]["get"]>>>(options.getInfo!(sessionID))
          },
        }
      : {}),
    async interrupt(input: { sessionID: string }) {
      calls.push(input.sessionID)
      return handler(input.sessionID)
    },
  })
  return {
    session,
    calls,
    setHandler(next: InterruptHandler) {
      handler = next
    },
  }
}

function toolContext(sessionID = LEAD_SESSION): ToolContext {
  return {
    sessionID: sessionID as ToolContext["sessionID"],
    agent: "build" as ToolContext["agent"],
    messageID: "message-fixture" as ToolContext["messageID"],
    id: CallID.make(`call-${++callSequence}`),
    signal: new AbortController().signal,
    progress: async () => {},
  } as ToolContext
}

function legacyContext(directory: string, sessionID = LEAD_SESSION) {
  return {
    sessionID,
    messageID: "message-fixture",
    agent: "test-agent",
    directory,
    worktree: directory,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  }
}

async function setupTeamTools(options: {
  directory: string
  config: OhMyOpenCodeConfig
  session?: Plugin.Context["session"]
}) {
  const host = createToolHookTestHost()
  const ctx = {
    location: { directory: options.directory },
    tool: host.tool,
    ...(options.session === undefined ? {} : { session: options.session }),
  }
  const cleanup = await registerTeamTools(ctx as Parameters<typeof registerTeamTools>[0], options.config)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { host, cleanup }
}

async function run(
  host: ReturnType<typeof createToolHookTestHost>,
  name: string,
  input: unknown,
  sessionID = LEAD_SESSION,
): Promise<string> {
  const preview = host.snapshot().get(name)
  if (!preview) throw new Error(`Missing tool ${name}`)
  const result = await preview.execute(input as Record<string, unknown>, toolContext(sessionID))
  if (typeof result.content !== "string") throw new Error(`Expected text result from ${name}`)
  return result.content
}

async function rejectionMessage(runTool: () => Promise<unknown>): Promise<string> {
  try {
    await runTool()
    return "resolved"
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function createV1DeleteTool(config: OhMyOpenCodeConfig) {
  return createTeamDeleteTool(teamConfigOf(config), undefined, undefined)
}

function readState(fixture: { stateFile: string }): RuntimeState {
  return JSON.parse(readFileSync(fixture.stateFile, "utf8")) as RuntimeState
}

describe("OpenCode 2 preview team delete session cleanup adapter", () => {
  test("maps only active non-leader member sessions to team tasks and interrupts them through the public session API", async () => {
    //#given
    const teamRunId = randomUUID()
    const runtimeState = makeRuntimeState(teamRunId, [
      teamMember("lead", "running", { sessionId: LEAD_SESSION }),
      teamMember("member-running", "running", { sessionId: "member-running-session" }),
      teamMember("member-idle", "idle", { sessionId: "member-idle-session" }),
      teamMember("member-pending", "pending", { sessionId: "member-pending-session" }),
      teamMember("member-unsessioned", "pending"),
      teamMember("member-completed", "completed", { sessionId: "member-completed-session" }),
      teamMember("member-errored", "errored", { sessionId: "member-errored-session" }),
      teamMember("member-shutdown", "shutdown_approved", { sessionId: "member-shutdown-session" }),
    ])
    const sessionHost = createInterruptSessionHost()
    sessionHost.setHandler(async (sessionID) => {
      if (sessionID === "member-idle-session") return { interrupted: false }
      if (sessionID === "member-pending-session") throw new Error("session unavailable")
      return { interrupted: true }
    })
    const adapter = createTeamSessionCleanupAdapter(sessionHost.session, runtimeState)

    //#when
    const tasks = adapter.getTasksByParentSession(LEAD_SESSION)
    const otherTasks = adapter.getTasksByParentSession("other-lead-session")
    const unknownLead = createTeamSessionCleanupAdapter(sessionHost.session, {
      ...runtimeState,
      leadSessionId: undefined,
    })
    const cancelRunning = await adapter.cancelTask(`team-member:${teamRunId}:member-running`)
    const cancelIdle = await adapter.cancelTask(`team-member:${teamRunId}:member-idle`)
    const cancelPending = await adapter.cancelTask(`team-member:${teamRunId}:member-pending`)
    const cancelUnknown = await adapter.cancelTask("unknown-task")

    //#then
    expect(
      tasks.map((task) => ({
        id: task.id,
        sessionId: task.sessionId,
        status: task.status,
        parentSessionId: task.parentSessionId,
        parentMessageId: task.parentMessageId,
        teamRunId: task.teamRunId,
      })),
    ).toEqual([
      {
        id: `team-member:${teamRunId}:member-running`,
        sessionId: "member-running-session",
        status: "running",
        parentSessionId: LEAD_SESSION,
        parentMessageId: `team-create:${teamRunId}:member-running`,
        teamRunId,
      },
      {
        id: `team-member:${teamRunId}:member-idle`,
        sessionId: "member-idle-session",
        status: "running",
        parentSessionId: LEAD_SESSION,
        parentMessageId: `team-create:${teamRunId}:member-idle`,
        teamRunId,
      },
      {
        id: `team-member:${teamRunId}:member-pending`,
        sessionId: "member-pending-session",
        status: "pending",
        parentSessionId: LEAD_SESSION,
        parentMessageId: `team-create:${teamRunId}:member-pending`,
        teamRunId,
      },
    ])
    expect(otherTasks).toEqual([])
    expect(unknownLead.getTasksByParentSession(LEAD_SESSION)).toEqual([])
    expect(cancelRunning).toBe(true)
    expect(cancelIdle).toBe(false)
    expect(cancelPending).toBe(false)
    expect(cancelUnknown).toBe(false)
    expect(sessionHost.calls).toEqual(["member-running-session", "member-idle-session", "member-pending-session"])
  })

  test("returns false without throwing when the public session interrupt API is unavailable", async () => {
    //#given
    const teamRunId = randomUUID()
    const runtimeState = makeRuntimeState(teamRunId, [
      teamMember("lead", "running", { sessionId: LEAD_SESSION }),
      teamMember("member-running", "running", { sessionId: "member-running-session" }),
    ])
    const missingApi = createTeamSessionCleanupAdapter(undefined, runtimeState)
    const partialApi = createTeamSessionCleanupAdapter(unsafeTestValue<Plugin.Context["session"]>({}), runtimeState)
    const task = missingApi.getTasksByParentSession(LEAD_SESSION)[0]
    if (!task) throw new Error("missing active member task")

    //#when / then
    expect(await missingApi.cancelTask(task.id)).toBe(false)
    expect(await partialApi.cancelTask(task.id)).toBe(false)
  })
})

describe("OpenCode 2 preview team delete tool", () => {
  test("deletes a completed team as lead with V1 JSON semantics and cleans state, worktrees, mailbox and registry", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-delete-clean-")
    const createdA = join(directory, "worktrees", "a")
    const createdC = join(directory, "worktrees", "c")
    const preExisting = join(directory, "worktrees", "existing")
    for (const path of [createdA, createdC, preExisting]) mkdirSync(path, { recursive: true })
    writeFileSync(join(preExisting, "keep.txt"), "user checkout")
    const members = [
      teamMember("lead", "running", { sessionId: LEAD_SESSION }),
      teamMember("member-a", "completed", {
        sessionId: "member-a-session",
        worktreePath: createdA,
        worktreeCreated: createdA,
      }),
      teamMember("member-b", "shutdown_approved", { sessionId: "member-b-session", worktreePath: preExisting }),
      teamMember("member-c", "errored", {
        sessionId: "member-c-session",
        worktreePath: createdC,
        worktreeCreated: createdC,
      }),
    ]
    const fixture = writeTeamFixture({ directory, members })
    const mailboxFile = join(fixture.runtimeDir, "inboxes", "member-a", "message.json")
    writeJson(mailboxFile, { body: "pending message" })
    registerTeamSession(LEAD_SESSION, { teamRunId: fixture.teamRunId, memberName: "lead", role: "lead" })
    registerTeamSession("member-a-session", {
      teamRunId: fixture.teamRunId,
      memberName: "member-a",
      role: "member",
    })
    registerTeamSession("other-session", { teamRunId: "other-team", memberName: "other", role: "member" })
    const config = configFor(fixture.baseDir)
    const sessionHost = createInterruptSessionHost()
    const { host } = await setupTeamTools({ directory, config, session: sessionHost.session })
    const v1Fixture = writeTeamFixture({ directory, members })
    const v1RuntimeDir = join(fixture.baseDir, "runtime", v1Fixture.teamRunId)

    //#when
    const raw = await run(host, "team_delete", { teamRunId: fixture.teamRunId })
    const result = JSON.parse(raw) as Record<string, unknown>
    const v1Raw = await createV1DeleteTool(config).execute({ teamRunId: v1Fixture.teamRunId }, legacyContext(directory))

    //#then
    expect(result).toEqual({
      teamRunId: fixture.teamRunId,
      teamName: "qa-team",
      deleted: true,
      removedWorktrees: [createdA, createdC],
      removedLayout: false,
    })
    expect({
      ...result,
      teamRunId: "normalized",
    }).toEqual({
      ...(JSON.parse(typeof v1Raw === "string" ? v1Raw : v1Raw.output) as Record<string, unknown>),
      teamRunId: "normalized",
    })
    expect(existsSync(fixture.runtimeDir)).toBe(false)
    expect(existsSync(mailboxFile)).toBe(false)
    expect(existsSync(createdA)).toBe(false)
    expect(existsSync(createdC)).toBe(false)
    expect(readFileSync(join(preExisting, "keep.txt"), "utf8")).toBe("user checkout")
    expect(existsSync(v1RuntimeDir)).toBe(false)
    expect(lookupTeamSession(LEAD_SESSION)).toBeUndefined()
    expect(lookupTeamSession("member-a-session")).toBeUndefined()
    expect(lookupTeamSession("other-session")).toEqual({
      teamRunId: "other-team",
      memberName: "other",
      role: "member",
    })
    expect(sessionHost.calls).toEqual([])
  })

  test.each(["pending", "running", "idle"] as const)(
    "rejects non-force delete for a %s non-lead member with the V1 error and leaves resources intact",
    async (status) => {
      //#given
      const directory = tempDirectory("omo-v2-team-delete-active-")
      const worktree = join(directory, "worktrees", "member-a")
      mkdirSync(worktree, { recursive: true })
      const fixture = writeTeamFixture({
        directory,
        members: [
          teamMember("lead", "running", { sessionId: LEAD_SESSION }),
          teamMember("member-a", status, {
            sessionId: "member-a-session",
            worktreePath: worktree,
            worktreeCreated: worktree,
          }),
        ],
      })
      const config = configFor(fixture.baseDir)
      const sessionHost = createInterruptSessionHost()
      const { host } = await setupTeamTools({ directory, config, session: sessionHost.session })

      //#when
      const v2Error = await rejectionMessage(() => run(host, "team_delete", { teamRunId: fixture.teamRunId }))
      const v1Error = await rejectionMessage(() =>
        createV1DeleteTool(config).execute({ teamRunId: fixture.teamRunId }, legacyContext(directory)),
      )

      //#then
      expect(v2Error).toBe("members still active")
      expect(v2Error).toBe(v1Error)
      expect(existsSync(fixture.stateFile)).toBe(true)
      expect(readState(fixture).status).toBe("active")
      expect(readState(fixture).members.find((member) => member.name === "member-a")?.status).toBe(status)
      expect(existsSync(worktree)).toBe(true)
      expect(sessionHost.calls).toEqual([])
    },
  )

  test("force delete interrupts active member sessions, preserves terminal member statuses and removes resources", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-delete-force-")
    const paths = {
      running: join(directory, "worktrees", "running"),
      idle: join(directory, "worktrees", "idle"),
      completed: join(directory, "worktrees", "completed"),
      errored: join(directory, "worktrees", "errored"),
      shutdown: join(directory, "worktrees", "shutdown"),
    }
    for (const path of Object.values(paths)) mkdirSync(path, { recursive: true })
    const fixture = writeTeamFixture({
      directory,
      members: [
        teamMember("lead", "running", { sessionId: LEAD_SESSION }),
        teamMember("member-running", "running", {
          sessionId: "member-running-session",
          worktreePath: paths.running,
          worktreeCreated: paths.running,
        }),
        teamMember("member-idle", "idle", {
          sessionId: "member-idle-session",
          worktreePath: paths.idle,
          worktreeCreated: paths.idle,
        }),
        teamMember("member-completed", "completed", {
          sessionId: "member-completed-session",
          worktreePath: paths.completed,
          worktreeCreated: paths.completed,
        }),
        teamMember("member-errored", "errored", {
          sessionId: "member-errored-session",
          worktreePath: paths.errored,
          worktreeCreated: paths.errored,
        }),
        teamMember("member-shutdown", "shutdown_approved", {
          sessionId: "member-shutdown-session",
          worktreePath: paths.shutdown,
          worktreeCreated: paths.shutdown,
        }),
      ],
    })
    registerTeamSession(LEAD_SESSION, { teamRunId: fixture.teamRunId, memberName: "lead", role: "lead" })
    const config = configFor(fixture.baseDir)
    const sessionHost = createInterruptSessionHost()
    const { host } = await setupTeamTools({ directory, config, session: sessionHost.session })
    const capturedStates: RuntimeState[] = []
    const originalTransition = runtimeStateStore.transitionRuntimeState
    const transitionSpy = spyOn(runtimeStateStore, "transitionRuntimeState").mockImplementation(
      async (teamRunId, transition, transitionConfig) => {
        const current = await runtimeStateStore.loadRuntimeState(teamRunId, transitionConfig)
        capturedStates.push(transition(current))
        return await originalTransition(teamRunId, transition, transitionConfig)
      },
    )
    onTestFinished(() => {
      transitionSpy.mockRestore()
    })

    //#when
    const result = JSON.parse(await run(host, "team_delete", { teamRunId: fixture.teamRunId, force: true })) as Record<
      string,
      unknown
    >

    //#then
    expect(result).toEqual({
      teamRunId: fixture.teamRunId,
      teamName: "qa-team",
      deleted: true,
      removedWorktrees: [paths.running, paths.idle, paths.completed, paths.errored, paths.shutdown],
      removedLayout: false,
    })
    const forcedState = capturedStates[0]
    expect(forcedState?.status).toBe("active")
    expect(
      forcedState?.members
        .map((member) => ({ name: member.name, status: member.status }))
        .filter(
          (member) => member.name === "lead" || member.name === "member-running" || member.name === "member-idle",
        ),
    ).toEqual([
      { name: "lead", status: "running" },
      { name: "member-running", status: "completed" },
      { name: "member-idle", status: "completed" },
    ])
    expect(
      forcedState?.members
        .filter((member) => ["member-completed", "member-errored", "member-shutdown"].includes(member.name))
        .map((member) => ({ name: member.name, status: member.status })),
    ).toEqual([
      { name: "member-completed", status: "completed" },
      { name: "member-errored", status: "errored" },
      { name: "member-shutdown", status: "shutdown_approved" },
    ])
    expect(capturedStates.map((state) => state.status)).toContain("deleting")
    expect(capturedStates.map((state) => state.status)).toContain("deleted")
    expect(sessionHost.calls).toEqual(["member-running-session", "member-idle-session"])
    for (const path of Object.values(paths)) expect(existsSync(path)).toBe(false)
    expect(existsSync(fixture.runtimeDir)).toBe(false)
    expect(lookupTeamSession(LEAD_SESSION)).toBeUndefined()
  })

  test("rejects non-force delete when a terminal-status member session is still busy and interrupts it on force", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-delete-terminal-busy-")
    const completedWorktree = join(directory, "worktrees", "completed")
    const shutdownWorktree = join(directory, "worktrees", "shutdown")
    mkdirSync(completedWorktree, { recursive: true })
    mkdirSync(shutdownWorktree, { recursive: true })
    const fixture = writeTeamFixture({
      directory,
      members: [
        teamMember("lead", "running", { sessionId: LEAD_SESSION }),
        teamMember("member-completed", "completed", {
          sessionId: "member-completed-session",
          worktreePath: completedWorktree,
          worktreeCreated: completedWorktree,
        }),
        teamMember("member-shutdown", "shutdown_approved", {
          sessionId: "member-shutdown-session",
          worktreePath: shutdownWorktree,
          worktreeCreated: shutdownWorktree,
        }),
      ],
    })
    registerTeamSession(LEAD_SESSION, { teamRunId: fixture.teamRunId, memberName: "lead", role: "lead" })
    const config = configFor(fixture.baseDir)
    const sessionHost = createInterruptSessionHost({
      getInfo: (sessionID) =>
        sessionID === "member-shutdown-session"
          ? { id: sessionID, time: { busy: 2_000, idle: 1_000 } }
          : { id: sessionID, time: { busy: 1_000, idle: 2_000 } },
    })
    const { host } = await setupTeamTools({ directory, config, session: sessionHost.session })

    //#when
    const nonForceError = await rejectionMessage(() => run(host, "team_delete", { teamRunId: fixture.teamRunId }))

    //#then
    expect(nonForceError).toBe("members still active")
    expect(existsSync(fixture.stateFile)).toBe(true)
    expect(readState(fixture).status).toBe("active")
    expect(sessionHost.calls).toEqual([])

    //#when force delete runs
    const result = JSON.parse(await run(host, "team_delete", { teamRunId: fixture.teamRunId, force: true })) as Record<
      string,
      unknown
    >

    //#then
    expect(result).toEqual({
      teamRunId: fixture.teamRunId,
      teamName: "qa-team",
      deleted: true,
      removedWorktrees: [completedWorktree, shutdownWorktree],
      removedLayout: false,
    })
    expect(sessionHost.calls).toEqual(["member-shutdown-session"])
    expect(existsSync(fixture.runtimeDir)).toBe(false)
  })

  test("force delete still succeeds when member session interrupts fail or the public session API is unavailable", async () => {
    //#given
    const throwingDirectory = tempDirectory("omo-v2-team-delete-interrupt-throw-")
    const throwingWorktree = join(throwingDirectory, "worktrees", "member-a")
    mkdirSync(throwingWorktree, { recursive: true })
    const throwingFixture = writeTeamFixture({
      directory: throwingDirectory,
      members: [
        teamMember("lead", "running", { sessionId: LEAD_SESSION }),
        teamMember("member-a", "running", {
          sessionId: "member-a-session",
          worktreePath: throwingWorktree,
          worktreeCreated: throwingWorktree,
        }),
      ],
    })
    const throwingConfig = configFor(throwingFixture.baseDir)
    const throwingSessionHost = createInterruptSessionHost()
    throwingSessionHost.setHandler(async () => {
      throw new Error("interrupt failed")
    })
    const throwingTools = await setupTeamTools({
      directory: throwingDirectory,
      config: throwingConfig,
      session: throwingSessionHost.session,
    })

    //#when
    const throwingResult = JSON.parse(
      await run(throwingTools.host, "team_delete", { teamRunId: throwingFixture.teamRunId, force: true }),
    ) as Record<string, unknown>

    //#then
    expect(throwingResult.deleted).toBe(true)
    expect(throwingSessionHost.calls).toEqual(["member-a-session"])
    expect(existsSync(throwingWorktree)).toBe(false)
    expect(existsSync(throwingFixture.runtimeDir)).toBe(false)

    //#when: no public session API is attached to the preview context
    const noApiDirectory = tempDirectory("omo-v2-team-delete-no-session-api-")
    const noApiWorktree = join(noApiDirectory, "worktrees", "member-pending")
    mkdirSync(noApiWorktree, { recursive: true })
    const noApiFixture = writeTeamFixture({
      directory: noApiDirectory,
      members: [
        teamMember("lead", "running", { sessionId: LEAD_SESSION }),
        teamMember("member-pending", "pending", {
          sessionId: "member-pending-session",
          worktreePath: noApiWorktree,
          worktreeCreated: noApiWorktree,
        }),
      ],
    })
    const noApiTools = await setupTeamTools({
      directory: noApiDirectory,
      config: configFor(noApiFixture.baseDir),
    })
    const noApiResult = JSON.parse(
      await run(noApiTools.host, "team_delete", { teamRunId: noApiFixture.teamRunId, force: true }),
    ) as Record<string, unknown>

    //#then
    expect(noApiResult.deleted).toBe(true)
    expect(existsSync(noApiWorktree)).toBe(false)
    expect(existsSync(noApiFixture.runtimeDir)).toBe(false)
  })

  test("enforces lead-only rules for non-lead and non-participant callers matching V1 errors", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-delete-lead-only-")
    const worktree = join(directory, "worktrees", "member-a")
    mkdirSync(worktree, { recursive: true })
    const fixture = writeTeamFixture({
      directory,
      members: [
        teamMember("lead", "running", { sessionId: LEAD_SESSION }),
        teamMember("member-a", "running", {
          sessionId: "member-a-session",
          worktreePath: worktree,
          worktreeCreated: worktree,
        }),
      ],
    })
    const config = configFor(fixture.baseDir)
    const sessionHost = createInterruptSessionHost()
    const { host } = await setupTeamTools({ directory, config, session: sessionHost.session })

    //#when
    const memberError = await rejectionMessage(() =>
      run(host, "team_delete", { teamRunId: fixture.teamRunId }, "member-a-session"),
    )
    const strangerError = await rejectionMessage(() =>
      run(host, "team_delete", { teamRunId: fixture.teamRunId }, "stranger-session"),
    )
    const memberForceError = await rejectionMessage(() =>
      run(host, "team_delete", { teamRunId: fixture.teamRunId, force: true }, "member-a-session"),
    )
    const v1MemberError = await rejectionMessage(() =>
      createV1DeleteTool(config).execute(
        { teamRunId: fixture.teamRunId },
        legacyContext(directory, "member-a-session"),
      ),
    )
    const v1StrangerError = await rejectionMessage(() =>
      createV1DeleteTool(config).execute(
        { teamRunId: fixture.teamRunId },
        legacyContext(directory, "stranger-session"),
      ),
    )
    const v1MemberForceError = await rejectionMessage(() =>
      createV1DeleteTool(config).execute(
        { teamRunId: fixture.teamRunId, force: true },
        legacyContext(directory, "member-a-session"),
      ),
    )

    //#then
    expect(memberError).toBe("team_delete is lead-only")
    expect(strangerError).toBe("team_delete is lead-only")
    expect(memberForceError).toBe("team_delete is lead-only")
    expect(memberError).toBe(v1MemberError)
    expect(strangerError).toBe(v1StrangerError)
    expect(memberForceError).toBe(v1MemberForceError)
    expect(existsSync(fixture.stateFile)).toBe(true)
    expect(readState(fixture).status).toBe("active")
    expect(existsSync(worktree)).toBe(true)
    expect(sessionHost.calls).toEqual([])
  })

  test.each(["orphaned", "deleting", "creating"] as const)(
    "allows lead force delete and interrupts active members while the team is %s",
    async (status) => {
      //#given
      const fixtureDirectory = tempDirectory("omo-v2-team-delete-lead-force-")
      const worktree = join(fixtureDirectory, "worktrees", "member-a")
      mkdirSync(worktree, { recursive: true })
      const fixture = writeTeamFixture({
        directory: fixtureDirectory,
        status,
        members: [
          teamMember("lead", "running", { sessionId: LEAD_SESSION }),
          teamMember("member-a", "running", {
            sessionId: "member-a-session",
            worktreePath: worktree,
            worktreeCreated: worktree,
          }),
        ],
      })
      registerTeamSession(LEAD_SESSION, { teamRunId: fixture.teamRunId, memberName: "lead", role: "lead" })
      const config = configFor(fixture.baseDir)
      const sessionHost = createInterruptSessionHost()
      const { host } = await setupTeamTools({ directory: fixtureDirectory, config, session: sessionHost.session })

      //#when
      const result = JSON.parse(
        await run(host, "team_delete", { teamRunId: fixture.teamRunId, force: true }, LEAD_SESSION),
      ) as Record<string, unknown>

      //#then
      expect(result).toEqual({
        teamRunId: fixture.teamRunId,
        teamName: "qa-team",
        deleted: true,
        removedWorktrees: [worktree],
        removedLayout: false,
      })
      expect(sessionHost.calls).toEqual(["member-a-session"])
      expect(existsSync(worktree)).toBe(false)
      expect(existsSync(fixture.runtimeDir)).toBe(false)
    },
  )

  test("allows member force bypass on orphaned and deleting teams matching V1 tool rules", async () => {
    //#given / #when / #then
    for (const status of ["orphaned", "deleting"] as const) {
      const directory = tempDirectory("omo-v2-team-delete-member-force-")
      const worktree = join(directory, "worktrees", "member-a")
      mkdirSync(worktree, { recursive: true })
      const fixture = writeTeamFixture({
        directory,
        status,
        members: [
          teamMember("lead", "running", { sessionId: LEAD_SESSION }),
          teamMember("member-a", "running", {
            sessionId: "member-a-session",
            worktreePath: worktree,
            worktreeCreated: worktree,
          }),
        ],
      })
      const config = configFor(fixture.baseDir)
      const sessionHost = createInterruptSessionHost()
      const { host } = await setupTeamTools({ directory, config, session: sessionHost.session })
      const result = JSON.parse(
        await run(host, "team_delete", { teamRunId: fixture.teamRunId, force: true }, "member-a-session"),
      ) as Record<string, unknown>
      expect(result).toEqual({
        teamRunId: fixture.teamRunId,
        teamName: "qa-team",
        deleted: true,
        removedWorktrees: [worktree],
        removedLayout: false,
      })
      expect(sessionHost.calls).toEqual(["member-a-session"])
      expect(existsSync(worktree)).toBe(false)
      expect(existsSync(fixture.runtimeDir)).toBe(false)
    }

    const activeDirectory = tempDirectory("omo-v2-team-delete-member-force-active-")
    const activeFixture = writeTeamFixture({
      directory: activeDirectory,
      members: [
        teamMember("lead", "running", { sessionId: LEAD_SESSION }),
        teamMember("member-a", "running", { sessionId: "member-a-session" }),
      ],
    })
    const activeConfig = configFor(activeFixture.baseDir)
    const activeTools = await setupTeamTools({ directory: activeDirectory, config: activeConfig })
    const activeError = await rejectionMessage(() =>
      run(activeTools.host, "team_delete", { teamRunId: activeFixture.teamRunId, force: true }, "member-a-session"),
    )
    const v1ActiveError = await rejectionMessage(() =>
      createV1DeleteTool(activeConfig).execute(
        { teamRunId: activeFixture.teamRunId, force: true },
        legacyContext(activeDirectory, "member-a-session"),
      ),
    )
    expect(activeError).toBe("team_delete is lead-only")
    expect(activeError).toBe(v1ActiveError)

    const orphanedDirectory = tempDirectory("omo-v2-team-delete-nonforce-orphaned-")
    const orphanedFixture = writeTeamFixture({
      directory: orphanedDirectory,
      status: "orphaned",
      members: [
        teamMember("lead", "running", { sessionId: LEAD_SESSION }),
        teamMember("member-a", "completed", { sessionId: "member-a-session" }),
      ],
    })
    const orphanedConfig = configFor(orphanedFixture.baseDir)
    const orphanedTools = await setupTeamTools({ directory: orphanedDirectory, config: orphanedConfig })
    const nonForceError = await rejectionMessage(() =>
      run(orphanedTools.host, "team_delete", { teamRunId: orphanedFixture.teamRunId }, "member-a-session"),
    )
    const strangerError = await rejectionMessage(() =>
      run(orphanedTools.host, "team_delete", { teamRunId: orphanedFixture.teamRunId, force: true }, "stranger"),
    )
    expect(nonForceError).toBe("team_delete is lead-only")
    expect(strangerError).toBe("team_delete is lead-only")
    expect(existsSync(orphanedFixture.stateFile)).toBe(true)
  })

  test("matches V1 team status rejection errors", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-delete-status-")
    const fixture = writeTeamFixture({
      directory,
      status: "failed",
      members: [teamMember("lead", "running", { sessionId: LEAD_SESSION })],
    })
    const config = configFor(fixture.baseDir)
    const { host } = await setupTeamTools({ directory, config })

    //#when
    const v2Error = await rejectionMessage(() => run(host, "team_delete", { teamRunId: fixture.teamRunId }))
    const v1Error = await rejectionMessage(() =>
      createV1DeleteTool(config).execute({ teamRunId: fixture.teamRunId }, legacyContext(directory)),
    )
    const forceV2Error = await rejectionMessage(() =>
      run(host, "team_delete", { teamRunId: fixture.teamRunId, force: true }),
    )
    const forceV1Error = await rejectionMessage(() =>
      createV1DeleteTool(config).execute({ teamRunId: fixture.teamRunId, force: true }, legacyContext(directory)),
    )

    //#then
    expect(v2Error).toBe("team cannot be deleted from 'failed'")
    expect(v2Error).toBe(v1Error)
    expect(forceV2Error).toBe("team cannot be deleted from 'failed'")
    expect(forceV2Error).toBe(forceV1Error)
  })

  test("fails safely for missing or invalid team state and matches V1 double-delete errors", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-delete-errors-")
    const baseDir = join(directory, "team-state")
    const config = configFor(baseDir)
    const { host } = await setupTeamTools({ directory, config })
    const missingRunId = randomUUID()
    const invalidRunId = randomUUID()
    const invalidRuntimeDir = join(baseDir, "runtime", invalidRunId)
    const invalidStateFile = join(invalidRuntimeDir, "state.json")
    mkdirSync(invalidRuntimeDir, { recursive: true })
    writeFileSync(invalidStateFile, "{not json")

    //#when
    const missingV2 = await rejectionMessage(() => run(host, "team_delete", { teamRunId: missingRunId }))
    const missingV1 = await rejectionMessage(() =>
      createV1DeleteTool(config).execute({ teamRunId: missingRunId }, legacyContext(directory)),
    )
    const invalidV2 = await rejectionMessage(() => run(host, "team_delete", { teamRunId: invalidRunId }))
    const invalidV1 = await rejectionMessage(() =>
      createV1DeleteTool(config).execute({ teamRunId: invalidRunId }, legacyContext(directory)),
    )

    //#then
    expect(missingV2).toBe(missingV1)
    expect(missingV2).toContain("state.json")
    expect(invalidV2).toBe(invalidV1)
    expect(invalidV2).toContain(`runtime state invalid for ${invalidRunId}`)
    expect(readFileSync(invalidStateFile, "utf8")).toBe("{not json")

    //#when: a completed team is deleted twice
    const fixture = writeTeamFixture({
      directory,
      members: [
        teamMember("lead", "running", { sessionId: LEAD_SESSION }),
        teamMember("member-a", "completed", { sessionId: "member-a-session" }),
      ],
    })
    const doubleConfig = configFor(fixture.baseDir)
    const doubleTools = await setupTeamTools({ directory, config: doubleConfig })
    const first = JSON.parse(await run(doubleTools.host, "team_delete", { teamRunId: fixture.teamRunId }))
    const secondV2 = await rejectionMessage(() =>
      run(doubleTools.host, "team_delete", { teamRunId: fixture.teamRunId }),
    )
    const secondV1 = await rejectionMessage(() =>
      createV1DeleteTool(doubleConfig).execute({ teamRunId: fixture.teamRunId }, legacyContext(directory)),
    )

    //#then
    expect(first.deleted).toBe(true)
    expect(secondV2).toBe(secondV1)
    expect(secondV2).toContain("state.json")
  })

  test("deletes a leftover deleted-status team without force matching V1", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-delete-leftover-")
    const fixture = writeTeamFixture({
      directory,
      status: "deleted",
      members: [teamMember("lead", "running", { sessionId: LEAD_SESSION })],
    })
    const config = configFor(fixture.baseDir)
    const { host } = await setupTeamTools({ directory, config })

    //#when
    const result = JSON.parse(await run(host, "team_delete", { teamRunId: fixture.teamRunId }))

    //#then
    expect(result.deleted).toBe(true)
    expect(existsSync(fixture.runtimeDir)).toBe(false)
  })

  test("honors disabled_tools and non-local workspace gates for team_delete", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-delete-gates-")
    const fixture = writeTeamFixture({
      directory,
      members: [teamMember("lead", "running", { sessionId: LEAD_SESSION })],
    })
    const host = createToolHookTestHost()
    const cleanup = await registerTeamTools(
      { location: { directory }, tool: host.tool } as Pick<Plugin.Context, "location" | "tool">,
      OhMyOpenCodeConfigSchema.parse({
        team_mode: { enabled: true, base_dir: fixture.baseDir },
        disabled_tools: ["team_delete"],
      }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    //#when / then
    expect(host.snapshot().has("team_delete")).toBe(false)
    expect(host.snapshot().has("team_list")).toBe(true)
    expect(
      await registerTeamTools(
        { location: { directory, workspaceID: "wrk_fixture" }, tool: host.tool } as Pick<
          Plugin.Context,
          "location" | "tool"
        >,
        configFor(fixture.baseDir),
      ),
    ).toBeUndefined()
    expect(existsSync(fixture.stateFile)).toBe(true)
  })
})
