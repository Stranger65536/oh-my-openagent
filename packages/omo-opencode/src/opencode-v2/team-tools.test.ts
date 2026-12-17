import { describe, expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { CallID, type ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { OhMyOpenCodeConfigSchema, type OhMyOpenCodeConfig, type TeamModeConfig } from "../config"
import { createTeamCreateTool } from "../features/team-mode/tools/lifecycle-create-tool"
import {
  createTeamApproveShutdownTool,
  createTeamDeleteTool,
  createTeamRejectShutdownTool,
  createTeamShutdownRequestTool,
} from "../features/team-mode/tools/lifecycle-shutdown-tools"
import { createTeamSendMessageTool } from "../features/team-mode/tools/messaging"
import { createTeamListTool, createTeamStatusTool } from "../features/team-mode/tools/query"
import {
  createTeamTaskCreateTool,
  createTeamTaskGetTool,
  createTeamTaskListTool,
  createTeamTaskUpdateTool,
} from "../features/team-mode/tools/tasks"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { registerTeamInjectors } from "./team-injectors"
import { buildTeamIdleWakeHint } from "./team-idle-wake"
import { registerTeamTools } from "./team-tools"
import { createToolHookTestHost } from "./tool-hook-test-host"

const TEST_SESSION_ID = "lead-session"
const TEAM_TOOL_NAMES = [
  "team_create",
  "team_list",
  "team_status",
  "team_task_create",
  "team_task_get",
  "team_task_list",
  "team_task_update",
  "team_send_message",
  "team_shutdown_request",
  "team_approve_shutdown",
  "team_reject_shutdown",
  "team_delete",
] as const
const PROJECT_TEAM_SPEC = {
  version: 1,
  name: "project-crew",
  leadAgentId: "lead",
  members: [{ kind: "subagent_type", name: "lead", subagent_type: "sisyphus" }],
}
const USER_TEAM_SPEC = {
  version: 1,
  name: "deck",
  leadAgentId: "lead",
  members: [{ kind: "subagent_type", name: "lead", subagent_type: "sisyphus" }],
}
let callSequence = 0

function toolContext(sessionID = TEST_SESSION_ID): ToolContext {
  return {
    sessionID: sessionID as ToolContext["sessionID"],
    agent: "build" as ToolContext["agent"],
    messageID: "message-fixture" as ToolContext["messageID"],
    id: CallID.make(`call-${++callSequence}`),
    signal: new AbortController().signal,
    progress: async () => {},
  } as ToolContext
}

function legacyContext(directory: string, sessionID = TEST_SESSION_ID) {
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

async function run(
  host: ReturnType<typeof createToolHookTestHost>,
  name: string,
  input: unknown,
  sessionID?: string,
): Promise<string> {
  const preview = host.snapshot().get(name)
  if (!preview) throw new Error(`Missing tool ${name}`)
  const result = await preview.execute(input as Record<string, unknown>, toolContext(sessionID))
  if (typeof result.content !== "string") throw new Error(`Expected text result from ${name}`)
  return result.content
}

function snapshotToolNames(host: ReturnType<typeof createToolHookTestHost>): string[] {
  return [...host.snapshot().keys()].sort()
}

function teamToolNames(host: ReturnType<typeof createToolHookTestHost>): string[] {
  return snapshotToolNames(host).filter((name) => (TEAM_TOOL_NAMES as readonly string[]).includes(name))
}

function tempDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function enabledConfig(baseDir: string, extra: Record<string, unknown> = {}): OhMyOpenCodeConfig {
  return OhMyOpenCodeConfigSchema.parse({ team_mode: { enabled: true, base_dir: baseDir, ...extra } })
}

function teamConfigOf(config: OhMyOpenCodeConfig): TeamModeConfig {
  if (!config.team_mode) throw new Error("Missing team_mode config fixture")
  return config.team_mode
}

function writeTeamFixture(directory: string, options: { active?: boolean } = {}) {
  const baseDir = join(directory, ".omo", "team-state")
  const teamRunId = randomUUID()
  writeJson(join(directory, ".omo", "teams", "project-crew", "config.json"), PROJECT_TEAM_SPEC)
  writeJson(join(baseDir, "teams", "deck", "config.json"), USER_TEAM_SPEC)
  if (options.active === false) return { baseDir, teamRunId }
  writeJson(join(baseDir, "runtime", teamRunId, "state.json"), {
    version: 1,
    teamRunId,
    teamName: "deck",
    specSource: "user",
    createdAt: 1_700_000_000_000,
    status: "active",
    leadSessionId: "lead-session",
    members: [
      {
        name: "lead",
        sessionId: "member-session",
        agentType: "leader",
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
  })
  return { baseDir, teamRunId }
}

async function setupTeamTools(options: {
  directory: string
  config: OhMyOpenCodeConfig
  workspaceID?: string
  session?: Plugin.Context["session"]
  agent?: Plugin.Context["agent"]
  model?: Plugin.Context["model"]
}) {
  const host = createToolHookTestHost()
  const cleanup = await registerTeamTools(
    {
      location: {
        directory: options.directory,
        ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}),
      },
      tool: host.tool,
      ...(options.session ? { session: options.session } : {}),
      ...(options.agent ? { agent: options.agent } : {}),
      ...(options.model ? { model: options.model } : {}),
    } as Pick<Plugin.Context, "location" | "tool"> & Partial<Pick<Plugin.Context, "session" | "agent" | "model">>,
    options.config,
  )
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { host, cleanup }
}

async function rejectionMessage(runTool: () => Promise<unknown>): Promise<string> {
  try {
    await runTool()
    return "resolved"
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function writeProjectConfig(directory: string, opencode: Record<string, unknown>) {
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": opencode }))
}

const originalIsolationEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
  OMO_PROFILE: process.env.OMO_PROFILE,
  OCX_PROFILE: process.env.OCX_PROFILE,
} as const

function readInboxMessages(baseDir: string, teamRunId: string, memberName: string) {
  const inboxDir = join(baseDir, "runtime", teamRunId, "inboxes", memberName)
  if (!existsSync(inboxDir)) return { entries: [] as string[], messages: [] as Array<Record<string, unknown>> }
  const entries = readdirSync(inboxDir)
  const messages = entries
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => JSON.parse(readFileSync(join(inboxDir, entry), "utf8")) as Record<string, unknown>)
  return { entries, messages }
}

function readRuntimeState(baseDir: string, teamRunId: string) {
  return JSON.parse(readFileSync(join(baseDir, "runtime", teamRunId, "state.json"), "utf8")) as {
    members: Array<Record<string, unknown>>
    shutdownRequests: Array<Record<string, unknown>>
  }
}

function writeMessagingTeamFixture(directory: string) {
  const baseDir = join(directory, ".omo", "team-state")
  const teamRunId = randomUUID()
  writeJson(join(baseDir, "runtime", teamRunId, "state.json"), {
    version: 1,
    teamRunId,
    teamName: "messaging-crew",
    specSource: "user",
    createdAt: 1_700_000_000_000,
    status: "active",
    leadSessionId: "lead-session",
    members: [
      {
        name: "lead",
        sessionId: "lead-session",
        agentType: "leader",
        status: "running",
        pendingInjectedMessageIds: [],
      },
      {
        name: "member-a",
        sessionId: "member-a-session",
        agentType: "general-purpose",
        status: "running",
        pendingInjectedMessageIds: [],
      },
      {
        name: "member-b",
        sessionId: "member-b-session",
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
  })
  return { baseDir, teamRunId }
}

function setRuntimeMember(
  baseDir: string,
  teamRunId: string,
  memberName: string,
  patch: Record<string, unknown>,
): void {
  const stateFile = join(baseDir, "runtime", teamRunId, "state.json")
  const state = JSON.parse(readFileSync(stateFile, "utf8")) as { members: Array<Record<string, unknown>> }
  writeJson(stateFile, {
    ...state,
    members: state.members.map((member) => (member.name === memberName ? { ...member, ...patch } : member)),
  })
}

function createWakeSessionHost() {
  type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]
  type SyntheticOutput = Awaited<ReturnType<Plugin.Context["session"]["synthetic"]>>
  const syntheticCalls: SyntheticInput[] = []
  const getCalls: string[] = []
  let syntheticError: Error | undefined
  const wake = unsafeTestValue<Pick<Plugin.Context, "session" | "agent" | "model">>({
    session: {
      async get({ sessionID }: { sessionID: string }) {
        getCalls.push(sessionID)
        return {
          id: sessionID,
          agent: "build",
          model: { id: "gpt-5.4", providerID: "openai" },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          outcome: "succeeded",
          time: { created: 1, updated: 2, busy: 1, idle: 2 },
          location: { directory: "fixture-project" },
        }
      },
      async synthetic(input: SyntheticInput) {
        syntheticCalls.push(input)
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
      async switchAgent() {},
      async switchModel() {},
    },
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
  return {
    wake,
    syntheticCalls,
    getCalls,
    setSyntheticError(error?: Error) {
      syntheticError = error
    },
  }
}

function isolateHome(directory: string): () => void {
  const home = join(directory, "home")
  mkdirSync(home, { recursive: true })
  const names = Object.keys(originalIsolationEnv) as Array<keyof typeof originalIsolationEnv>
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.OPENCODE_CONFIG_DIR
  delete process.env.OMO_PROFILE
  delete process.env.OCX_PROFILE
  return () => {
    for (const name of names) {
      const value = originalIsolationEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function serverHost(directory: string, options: { preview?: boolean; workspaceID?: string } = {}) {
  const tools = createToolHookTestHost()
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.preview ?? true },
    location: {
      directory,
      ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}),
    },
    tool: tools.tool,
    session: createSessionHookTestHost().session,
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
      async *subscribe() {
        yield* []
      },
    },
  } as Plugin.Context
  return { context, tools }
}

describe("OpenCode 2 preview team task and query tools", () => {
  test("registers the twelve V1 team tool schemas only while team_mode is enabled", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-schema-")
    const host = createToolHookTestHost()
    const ctx = { location: { directory }, tool: host.tool } as Pick<Plugin.Context, "location" | "tool">
    const config = enabledConfig(directory)

    //#when
    for (const disabledConfig of [
      undefined,
      OhMyOpenCodeConfigSchema.parse({}),
      OhMyOpenCodeConfigSchema.parse({ team_mode: { enabled: false } }),
    ]) {
      expect(await registerTeamTools(ctx, disabledConfig)).toBeUndefined()
    }
    expect(snapshotToolNames(host)).toEqual([])
    expect(host.registeredTransforms()).toBe(0)

    const cleanup = await registerTeamTools(ctx, config)
    const teamConfig = teamConfigOf(config)
    const v1 = [
      ["team_create", createTeamCreateTool(teamConfig, undefined as never, undefined as never)],
      ["team_list", createTeamListTool(teamConfig, undefined)],
      ["team_status", createTeamStatusTool(teamConfig, undefined)],
      ["team_task_create", createTeamTaskCreateTool(teamConfig, undefined)],
      ["team_task_get", createTeamTaskGetTool(teamConfig, undefined)],
      ["team_task_list", createTeamTaskListTool(teamConfig, undefined)],
      ["team_task_update", createTeamTaskUpdateTool(teamConfig, undefined)],
      ["team_send_message", createTeamSendMessageTool(teamConfig, undefined)],
      ["team_shutdown_request", createTeamShutdownRequestTool(teamConfig, undefined)],
      ["team_approve_shutdown", createTeamApproveShutdownTool(teamConfig, undefined)],
      ["team_reject_shutdown", createTeamRejectShutdownTool(teamConfig, undefined)],
      ["team_delete", createTeamDeleteTool(teamConfig, undefined, undefined)],
    ] as const

    //#then
    expect(snapshotToolNames(host)).toEqual([...TEAM_TOOL_NAMES].sort())
    expect(host.registeredTransforms()).toBe(1)
    for (const [name, definition] of v1) {
      const preview = host.snapshot().get(name)
      if (!preview) throw new Error(`missing preview tool ${name}`)
      expect(preview.description).toBe(definition.description)
      expect(preview.options?.codemode).toBe(false)
      expect(z.toJSONSchema(preview.input as z.ZodType)).toEqual(z.toJSONSchema(z.object(definition.args)))
    }
    await cleanup?.()
    expect(snapshotToolNames(host)).toEqual([])
    expect(host.registeredTransforms()).toBe(0)
  })

  test("honors exact-name disabled_tools filtering and skips the transform when all are disabled", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-disabled-")
    const host = createToolHookTestHost()
    const ctx = { location: { directory }, tool: host.tool } as Pick<Plugin.Context, "location" | "tool">

    //#when
    const cleanup = await registerTeamTools(
      ctx,
      OhMyOpenCodeConfigSchema.parse({
        team_mode: { enabled: true, base_dir: join(directory, "state") },
        disabled_tools: ["team_list", "team_task_update"],
      }),
    )

    //#then
    expect(snapshotToolNames(host)).toEqual(
      [
        "team_status",
        "team_create",
        "team_delete",
        "team_task_create",
        "team_task_get",
        "team_task_list",
        "team_send_message",
        "team_shutdown_request",
        "team_approve_shutdown",
        "team_reject_shutdown",
      ].sort(),
    )
    await cleanup?.()
    expect(snapshotToolNames(host)).toEqual([])

    const nonExactHost = createToolHookTestHost()
    const nonExactCleanup = await registerTeamTools(
      { location: { directory }, tool: nonExactHost.tool } as Pick<Plugin.Context, "location" | "tool">,
      OhMyOpenCodeConfigSchema.parse({
        team_mode: { enabled: true, base_dir: join(directory, "state") },
        disabled_tools: ["team", "team_list_extra", "team_task"],
      }),
    )
    expect(snapshotToolNames(nonExactHost)).toEqual([...TEAM_TOOL_NAMES].sort())
    await nonExactCleanup?.()

    expect(
      await registerTeamTools(
        ctx,
        OhMyOpenCodeConfigSchema.parse({
          team_mode: { enabled: true, base_dir: join(directory, "state") },
          disabled_tools: [...TEAM_TOOL_NAMES],
        }),
      ),
    ).toBeUndefined()
    expect(host.registeredTransforms()).toBe(0)
  })

  test("does not register team tools for non-local workspaces", async () => {
    const directory = tempDirectory("omo-v2-team-workspace-")
    const { host, cleanup } = await setupTeamTools({
      directory,
      config: enabledConfig(join(directory, "state")),
      workspaceID: "wrk_fixture",
    })
    expect(cleanup).toBeUndefined()
    expect(snapshotToolNames(host)).toEqual([])
    expect(host.registeredTransforms()).toBe(0)
  })

  test("lists declared and active teams from file state using the V2 directory", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-list-")
    const fixture = writeTeamFixture(directory, { active: false })
    const config = enabledConfig(fixture.baseDir)
    const { host } = await setupTeamTools({ directory, config })

    //#when
    const all = JSON.parse(await run(host, "team_list", {})) as Array<Record<string, unknown>>
    const projectOnly = JSON.parse(await run(host, "team_list", { scope: "project" })) as Array<Record<string, unknown>>
    const userOnly = JSON.parse(await run(host, "team_list", { scope: "user" })) as Array<Record<string, unknown>>

    //#then
    expect(process.cwd()).not.toBe(directory)
    expect(all.sort((left, right) => String(left.name).localeCompare(String(right.name)))).toEqual([
      { name: "deck", scope: "user", status: "not-started", memberCount: 1 },
      { name: "project-crew", scope: "project", status: "not-started", memberCount: 1 },
    ])
    expect(projectOnly).toEqual([{ name: "project-crew", scope: "project", status: "not-started", memberCount: 1 }])
    expect(userOnly).toEqual([{ name: "deck", scope: "user", status: "not-started", memberCount: 1 }])
  })

  test("merges active team runs into team_list and aggregates team_status from file state", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-status-")
    const fixture = writeTeamFixture(directory)
    const config = enabledConfig(fixture.baseDir)
    const { host } = await setupTeamTools({ directory, config })

    //#when
    const listed = JSON.parse(await run(host, "team_list", {})) as Array<Record<string, unknown>>
    const status = JSON.parse(await run(host, "team_status", { teamRunId: fixture.teamRunId }))
    const v1Status = JSON.parse(
      await createTeamStatusTool(teamConfigOf(config), undefined).execute(
        { teamRunId: fixture.teamRunId },
        legacyContext(directory),
      ),
    )

    //#then
    expect(listed.sort((left, right) => String(left.name).localeCompare(String(right.name)))).toEqual([
      { name: "deck", scope: "user", status: "active", teamRunId: fixture.teamRunId, memberCount: 1 },
      { name: "project-crew", scope: "project", status: "not-started", memberCount: 1 },
    ])
    expect(status).toEqual({
      teamName: "deck",
      teamRunId: fixture.teamRunId,
      status: "active",
      leadSessionId: "lead-session",
      createdAt: 1_700_000_000_000,
      members: [{ name: "lead", sessionId: "member-session", status: "running", unreadMessages: 0 }],
      tasks: { pending: 0, claimed: 0, in_progress: 0, completed: 0, deleted: 0, total: 0 },
      shutdownRequests: [],
      concurrency: { runningOnSameModel: 0, queuedOnSameModel: 0 },
      bounds: {
        maxMembers: 8,
        maxParallelMembers: 4,
        maxMessagesPerRun: 10000,
        maxWallClockMinutes: 120,
        maxMemberTurns: 500,
      },
      staleLocks: [],
    })
    expect(status).toEqual(v1Status)
  })

  test("creates, reads, lists and updates team tasks with ownership, blockedBy and V1 parity", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-tasks-")
    const fixture = writeTeamFixture(directory)
    const config = enabledConfig(fixture.baseDir)
    const teamConfig = teamConfigOf(config)
    const { host } = await setupTeamTools({ directory, config })
    const tasksDir = join(fixture.baseDir, "runtime", fixture.teamRunId, "tasks")

    //#when
    const created = JSON.parse(
      await run(host, "team_task_create", {
        teamRunId: fixture.teamRunId,
        subject: "First task",
        description: "First description",
      }),
    )
    const blocked = JSON.parse(
      await run(host, "team_task_create", {
        teamRunId: fixture.teamRunId,
        subject: "Second task",
        description: "Blocked task",
        blockedBy: ["1"],
      }),
    )
    const fetched = JSON.parse(await run(host, "team_task_get", { teamRunId: fixture.teamRunId, taskId: "1" }))
    const listed = JSON.parse(await run(host, "team_task_list", { teamRunId: fixture.teamRunId }))
    const filtered = JSON.parse(
      await run(host, "team_task_list", { teamRunId: fixture.teamRunId, status: "pending", owner: "lead" }),
    )

    //#then
    expect(created.taskId).toBe("1")
    expect(created.task).toMatchObject({
      version: 1,
      id: "1",
      subject: "First task",
      description: "First description",
      status: "pending",
      blocks: [],
      blockedBy: [],
    })
    expect(created.task.createdAt).toBeGreaterThan(0)
    expect(created.task.updatedAt).toBe(created.task.createdAt)
    expect(existsSync(join(tasksDir, "1.json"))).toBe(true)
    expect(JSON.parse(readFileSync(join(tasksDir, "1.json"), "utf8"))).toEqual(created.task)
    expect(blocked.taskId).toBe("2")
    expect(blocked.task.blockedBy).toEqual(["1"])
    expect(fetched).toEqual({ task: created.task })
    expect(listed).toEqual({ tasks: [created.task, blocked.task] })
    expect(filtered).toEqual({ tasks: [] })

    const blockedV2 = await rejectionMessage(() =>
      run(host, "team_task_update", { teamRunId: fixture.teamRunId, taskId: "2", status: "claimed" }),
    )
    const blockedV1 = await rejectionMessage(() =>
      createTeamTaskUpdateTool(teamConfig, undefined).execute(
        { teamRunId: fixture.teamRunId, taskId: "2", status: "claimed" },
        legacyContext(directory),
      ),
    )
    expect(blockedV2).toBe("blocked by 1")
    expect(blockedV2).toBe(blockedV1)

    //#when
    const claimed = JSON.parse(
      await run(
        host,
        "team_task_update",
        { teamRunId: fixture.teamRunId, taskId: "1", status: "claimed" },
        "member-session",
      ),
    )
    const crossOwnerV2 = await rejectionMessage(() =>
      run(
        host,
        "team_task_update",
        { teamRunId: fixture.teamRunId, taskId: "1", status: "in_progress", owner: "intruder" },
        "member-session",
      ),
    )
    const crossOwnerV1 = await rejectionMessage(() =>
      createTeamTaskUpdateTool(teamConfig, undefined).execute(
        { teamRunId: fixture.teamRunId, taskId: "1", status: "in_progress", owner: "intruder" },
        legacyContext(directory, "member-session"),
      ),
    )
    const deniedInProgress = await rejectionMessage(() =>
      run(
        host,
        "team_task_update",
        { teamRunId: fixture.teamRunId, taskId: "1", status: "in_progress" },
        "unknown-session",
      ),
    )
    const inProgress = JSON.parse(
      await run(
        host,
        "team_task_update",
        { teamRunId: fixture.teamRunId, taskId: "1", status: "in_progress" },
        "lead-session",
      ),
    )
    const completed = JSON.parse(
      await run(
        host,
        "team_task_update",
        { teamRunId: fixture.teamRunId, taskId: "1", status: "completed" },
        "member-session",
      ),
    )
    const claimedSecond = JSON.parse(
      await run(host, "team_task_update", { teamRunId: fixture.teamRunId, taskId: "2", status: "claimed" }),
    )
    const completedFilter = JSON.parse(
      await run(host, "team_task_list", {
        teamRunId: fixture.teamRunId,
        status: "completed",
        owner: "lead",
      }),
    )
    const fetchedAfter = JSON.parse(await run(host, "team_task_get", { teamRunId: fixture.teamRunId, taskId: "1" }))
    const v1FetchedAfter = JSON.parse(
      await createTeamTaskGetTool(teamConfig, undefined).execute(
        { teamRunId: fixture.teamRunId, taskId: "1" },
        legacyContext(directory),
      ),
    )
    const statusAfter = JSON.parse(await run(host, "team_status", { teamRunId: fixture.teamRunId }))

    //#then
    expect(claimed.task).toMatchObject({ status: "claimed", owner: "lead" })
    expect(claimed.task.claimedAt).toBeGreaterThan(0)
    expect(crossOwnerV2).toBe("cross-owner updates are not allowed")
    expect(crossOwnerV2).toBe(crossOwnerV1)
    expect(deniedInProgress).toBe(
      `team-mode tool team_task_update denied: not a participant of team ${fixture.teamRunId}`,
    )
    expect(inProgress.task).toMatchObject({ status: "in_progress", owner: "lead" })
    expect(completed.task).toMatchObject({ status: "completed", owner: "lead" })
    expect(claimedSecond.task).toMatchObject({ status: "claimed", owner: "lead" })
    expect(completedFilter).toEqual({ tasks: [completed.task] })
    expect(fetchedAfter).toEqual({ task: completed.task })
    expect(fetchedAfter).toEqual(v1FetchedAfter)
    expect(statusAfter.tasks).toEqual({
      pending: 0,
      claimed: 1,
      in_progress: 0,
      completed: 1,
      deleted: 0,
      total: 2,
    })
    expect(existsSync(join(tasksDir, ".lock"))).toBe(false)
  })

  test("denies non-participants and cross-team calls while keeping team_list available", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-gating-")
    const fixture = writeTeamFixture(directory)
    const config = enabledConfig(fixture.baseDir)
    const { host } = await setupTeamTools({ directory, config })
    const stateFile = join(fixture.baseDir, "runtime", fixture.teamRunId, "state.json")
    const otherRunId = randomUUID()
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>
    writeJson(join(fixture.baseDir, "runtime", otherRunId, "state.json"), {
      ...state,
      teamRunId: otherRunId,
      leadSessionId: "other-lead-session",
    })
    const created = JSON.parse(
      await run(host, "team_task_create", {
        teamRunId: fixture.teamRunId,
        subject: "Protected task",
        description: "Must not be deleted by outsiders",
      }),
    )

    //#when
    const deniedCreate = await rejectionMessage(() =>
      run(
        host,
        "team_task_create",
        {
          teamRunId: fixture.teamRunId,
          subject: "Intruder task",
          description: "Should not be written",
        },
        "unknown-session",
      ),
    )
    const deniedDelete = await rejectionMessage(() =>
      run(
        host,
        "team_task_update",
        {
          teamRunId: fixture.teamRunId,
          taskId: created.taskId,
          status: "deleted",
        },
        "unknown-session",
      ),
    )
    const deniedClaim = await rejectionMessage(() =>
      run(
        host,
        "team_task_update",
        {
          teamRunId: fixture.teamRunId,
          taskId: created.taskId,
          status: "claimed",
        },
        "unknown-session",
      ),
    )
    const deniedOtherTeam = await rejectionMessage(() =>
      run(host, "team_status", { teamRunId: otherRunId }, "lead-session"),
    )
    const deniedOtherTeamCreate = await rejectionMessage(() =>
      run(
        host,
        "team_task_create",
        {
          teamRunId: otherRunId,
          subject: "Cross-team task",
          description: "Should not target another team",
        },
        "lead-session",
      ),
    )
    const deniedMissingRun = await rejectionMessage(() => run(host, "team_task_list", {}))
    const listed = JSON.parse(await run(host, "team_list", {}, "unknown-session")) as unknown[]
    const fetched = JSON.parse(
      await run(host, "team_task_get", { teamRunId: fixture.teamRunId, taskId: created.taskId }),
    )

    //#then
    expect(deniedCreate).toBe(`team-mode tool team_task_create denied: not a participant of team ${fixture.teamRunId}`)
    expect(deniedDelete).toBe(`team-mode tool team_task_update denied: not a participant of team ${fixture.teamRunId}`)
    expect(deniedClaim).toBe(`team-mode tool team_task_update denied: not a participant of team ${fixture.teamRunId}`)
    expect(deniedOtherTeam).toBe(`team-mode tool team_status denied: not a participant of team ${otherRunId}`)
    expect(deniedOtherTeamCreate).toBe(
      `team-mode tool team_task_create denied: not a participant of team ${otherRunId}`,
    )
    expect(deniedMissingRun).toBe("team-mode tool team_task_list requires teamRunId argument")
    expect(listed.length).toBeGreaterThan(0)
    expect(fetched.task.status).toBe("pending")
    expect(existsSync(join(fixture.baseDir, "runtime", otherRunId, "tasks"))).toBe(false)
    expect(existsSync(join(fixture.baseDir, "runtime", fixture.teamRunId, "tasks", "2.json"))).toBe(false)
    expect(existsSync(join(fixture.baseDir, "runtime", fixture.teamRunId, "tasks", ".lock"))).toBe(false)
  })

  test("honors disabled_hooks team-tool-gating opt-out", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-gating-disabled-")
    const fixture = writeTeamFixture(directory)
    const config = OhMyOpenCodeConfigSchema.parse({
      team_mode: { enabled: true, base_dir: fixture.baseDir },
      disabled_hooks: ["team-tool-gating"],
    })
    const { host } = await setupTeamTools({ directory, config })

    //#when
    const created = JSON.parse(
      await run(
        host,
        "team_task_create",
        {
          teamRunId: fixture.teamRunId,
          subject: "Explicitly unguarded task",
          description: "Hook opt-out matches V1",
        },
        "unknown-session",
      ),
    )

    //#then
    expect(created.task.subject).toBe("Explicitly unguarded task")
    const sent = JSON.parse(
      await run(
        host,
        "team_send_message",
        { teamRunId: fixture.teamRunId, to: "lead", body: "Unguarded message" },
        "unknown-session",
      ),
    )
    expect(sent.deliveredTo).toEqual(["lead"])
    expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "lead").messages).toEqual([
      expect.objectContaining({ from: "unknown", to: "lead", body: "Unguarded message" }),
    ])
    const unguardedShutdown = await rejectionMessage(() =>
      run(host, "team_shutdown_request", { teamRunId: fixture.teamRunId, targetMemberName: "lead" }, "unknown-session"),
    )
    expect(unguardedShutdown).toBe("team_shutdown_request is lead-only")
    const unguardedDelete = await rejectionMessage(() =>
      run(host, "team_delete", { teamRunId: fixture.teamRunId }, "unknown-session"),
    )
    expect(unguardedDelete).toBe("team_delete is lead-only")
  })
})

describe("OpenCode 2 preview team messaging and shutdown tools", () => {
  test("sends mailbox messages without a client and the team mailbox injector delivers them on the next turn", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-message-send-")
    const fixture = writeMessagingTeamFixture(directory)
    const config = enabledConfig(fixture.baseDir)
    const { host } = await setupTeamTools({ directory, config })

    //#when
    const sent = JSON.parse(
      await run(host, "team_send_message", {
        teamRunId: fixture.teamRunId,
        to: "member-a",
        body: "hello member-a",
        summary: "greeting",
      }),
    ) as { messageId: string; deliveredTo: string[] }
    const broadcast = JSON.parse(
      await run(host, "team_send_message", { teamRunId: fixture.teamRunId, to: "*", body: "hello all" }),
    ) as { messageId: string; deliveredTo: string[] }
    const memberDenied = await rejectionMessage(() =>
      run(host, "team_send_message", { teamRunId: fixture.teamRunId, to: "*", body: "nope" }, "member-a-session"),
    )

    //#then
    expect(sent.messageId).toEqual(expect.any(String))
    expect(sent.deliveredTo).toEqual(["member-a"])
    const memberInbox = readInboxMessages(fixture.baseDir, fixture.teamRunId, "member-a")
    expect(memberInbox.entries).toEqual([`${sent.messageId}.json`, `${broadcast.messageId}.json`].sort())
    expect(memberInbox.messages.find((message) => message.messageId === sent.messageId)).toEqual({
      version: 1,
      messageId: sent.messageId,
      from: "lead",
      to: "member-a",
      body: "hello member-a",
      kind: "message",
      timestamp: expect.any(Number),
      summary: "greeting",
    })
    expect(broadcast.deliveredTo).toEqual(["member-a", "member-b"])
    expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "member-b").messages).toEqual([
      expect.objectContaining({ from: "lead", to: "*", body: "hello all", kind: "message" }),
    ])
    expect(memberDenied).toBe("broadcast requires lead role")

    //#when: the batch-4 mailbox injector runs on the member's next turn
    const hooks = createSessionHookTestHost()
    const cleanupInjectors = await registerTeamInjectors(
      {
        location: { directory },
        session: hooks.session,
        event: {
          async *subscribe() {
            yield* []
          },
        },
      } as unknown as Pick<Plugin.Context, "location" | "session" | "event">,
      config,
    )
    onTestFinished(() => cleanupInjectors?.())
    const event = unsafeTestValue<SessionContext>({
      sessionID: "member-a-session",
      agent: "build",
      model: { providerID: "openai", id: "gpt-5.4" },
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "next turn" }] }],
      options: {},
      tools: {},
    })
    await hooks.dispatch("context", event)

    //#then
    expect(event.messages).toHaveLength(2)
    const injected = event.messages[0]
    const injectedText =
      injected && injected.role === "user"
        ? injected.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        : ""
    expect(injectedText).toContain('<peer_message from="lead"')
    expect(injectedText).toContain("hello member-a")
    expect(injectedText).toContain("hello all")
    const afterInjection = readRuntimeState(fixture.baseDir, fixture.teamRunId)
    expect(afterInjection.members.find((member) => member.name === "member-a")).toMatchObject({
      lastInjectedTurnMarker: "member-a-session#1",
      pendingInjectedMessageIds: [sent.messageId, broadcast.messageId],
    })
  })

  test("wakes an already-idle recipient through the public synthetic API without changing the send result or mailbox", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-live-wake-tool-")
    const fixture = writeMessagingTeamFixture(directory)
    setRuntimeMember(fixture.baseDir, fixture.teamRunId, "member-a", { status: "idle" })
    const config = enabledConfig(fixture.baseDir)
    const wakeHost = createWakeSessionHost()
    const { host } = await setupTeamTools({ directory, config, ...wakeHost.wake })

    //#when
    const sent = JSON.parse(
      await run(host, "team_send_message", {
        teamRunId: fixture.teamRunId,
        to: "member-a",
        body: "wake me",
        summary: "greeting",
      }),
    ) as { messageId: string; deliveredTo: string[] }

    //#then
    expect(sent.messageId).toEqual(expect.any(String))
    expect(sent.deliveredTo).toEqual(["member-a"])
    expect(wakeHost.getCalls).toEqual(["member-a-session"])
    expect(wakeHost.syntheticCalls).toEqual([
      {
        sessionID: "member-a-session",
        text: buildTeamIdleWakeHint(1),
        description: "Team idle wake hint",
        metadata: {
          source: "omo-team-live-wake",
          teamRunId: fixture.teamRunId,
          memberName: "member-a",
          unreadCount: 1,
        },
        delivery: "queue",
        resume: true,
      },
    ])
    expect(
      readRuntimeState(fixture.baseDir, fixture.teamRunId).members.find((member) => member.name === "member-a"),
    ).toMatchObject({
      status: "running",
      pendingInjectedMessageIds: [],
    })
    expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "member-a").entries).toEqual([
      `${sent.messageId}.json`,
    ])
  })

  test("broadcast wakes only idle recipients and leaves active members for their next turn", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-live-wake-broadcast-")
    const fixture = writeMessagingTeamFixture(directory)
    setRuntimeMember(fixture.baseDir, fixture.teamRunId, "member-a", { status: "idle" })
    const config = enabledConfig(fixture.baseDir)
    const wakeHost = createWakeSessionHost()
    const { host } = await setupTeamTools({ directory, config, ...wakeHost.wake })

    //#when
    const broadcast = JSON.parse(
      await run(host, "team_send_message", { teamRunId: fixture.teamRunId, to: "*", body: "hello all" }),
    ) as { messageId: string; deliveredTo: string[] }

    //#then
    expect(broadcast.deliveredTo).toEqual(["member-a", "member-b"])
    expect(wakeHost.syntheticCalls.map((call) => call.sessionID)).toEqual(["member-a-session"])
    const state = readRuntimeState(fixture.baseDir, fixture.teamRunId)
    expect(state.members.find((member) => member.name === "member-a")?.status).toBe("running")
    expect(state.members.find((member) => member.name === "member-b")?.status).toBe("running")
    expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "member-a").entries).toEqual([
      `${broadcast.messageId}.json`,
    ])
    expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "member-b").entries).toEqual([
      `${broadcast.messageId}.json`,
    ])
  })

  test.each(["running", "errored", "completed", "shutdown_approved"] as const)(
    "does not wake a %s recipient through the send tool",
    async (status) => {
      //#given
      const directory = tempDirectory("omo-v2-team-live-wake-skip-")
      const fixture = writeMessagingTeamFixture(directory)
      setRuntimeMember(fixture.baseDir, fixture.teamRunId, "member-a", { status })
      const config = enabledConfig(fixture.baseDir)
      const wakeHost = createWakeSessionHost()
      const { host } = await setupTeamTools({ directory, config, ...wakeHost.wake })

      //#when
      const sent = JSON.parse(
        await run(host, "team_send_message", { teamRunId: fixture.teamRunId, to: "member-a", body: "no wake" }),
      ) as { messageId: string; deliveredTo: string[] }

      //#then
      expect(sent.deliveredTo).toEqual(["member-a"])
      expect(wakeHost.syntheticCalls).toEqual([])
      expect(wakeHost.getCalls).toEqual([])
      expect(
        readRuntimeState(fixture.baseDir, fixture.teamRunId).members.find((member) => member.name === "member-a")
          ?.status,
      ).toBe(status)
      expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "member-a").entries).toEqual([
        `${sent.messageId}.json`,
      ])
    },
  )

  test("keeps the send result successful when public wake admission fails and restores the member idle", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-live-wake-fail-")
    const fixture = writeMessagingTeamFixture(directory)
    setRuntimeMember(fixture.baseDir, fixture.teamRunId, "member-a", { status: "idle" })
    const config = enabledConfig(fixture.baseDir)
    const wakeHost = createWakeSessionHost()
    wakeHost.setSyntheticError(new Error("admission denied"))
    const { host } = await setupTeamTools({ directory, config, ...wakeHost.wake })

    //#when
    const sent = JSON.parse(
      await run(host, "team_send_message", { teamRunId: fixture.teamRunId, to: "member-a", body: "still sent" }),
    ) as { messageId: string; deliveredTo: string[] }

    //#then
    expect(sent.deliveredTo).toEqual(["member-a"])
    expect(wakeHost.syntheticCalls).toHaveLength(1)
    expect(
      readRuntimeState(fixture.baseDir, fixture.teamRunId).members.find((member) => member.name === "member-a")?.status,
    ).toBe("idle")
    expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "member-a").entries).toEqual([
      `${sent.messageId}.json`,
    ])
  })

  test("skips live wake when the public session API lacks synthetic and honors workspace and disabled-tool gates", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-live-wake-gates-")
    const fixture = writeMessagingTeamFixture(directory)
    setRuntimeMember(fixture.baseDir, fixture.teamRunId, "member-a", { status: "idle" })
    const config = enabledConfig(fixture.baseDir)
    const hooks = createSessionHookTestHost()
    const legacyApi = await setupTeamTools({
      directory,
      config,
      session: unsafeTestValue<Plugin.Context["session"]>(hooks.session),
    })

    //#when
    const sent = JSON.parse(
      await run(legacyApi.host, "team_send_message", { teamRunId: fixture.teamRunId, to: "member-a", body: "no api" }),
    ) as { messageId: string; deliveredTo: string[] }

    //#then
    expect(sent.deliveredTo).toEqual(["member-a"])
    expect(
      readRuntimeState(fixture.baseDir, fixture.teamRunId).members.find((member) => member.name === "member-a")?.status,
    ).toBe("idle")

    //#when: non-local workspace
    const wakeHost = createWakeSessionHost()
    const workspace = await setupTeamTools({
      directory,
      config,
      workspaceID: "wrk_fixture",
      ...wakeHost.wake,
    })

    //#then
    expect(workspace.cleanup).toBeUndefined()
    expect(wakeHost.syntheticCalls).toEqual([])

    //#when: team_send_message disabled
    const disabledHost = createToolHookTestHost()
    const disabledCleanup = await registerTeamTools(
      {
        location: { directory },
        tool: disabledHost.tool,
        ...wakeHost.wake,
      } as Pick<Plugin.Context, "location" | "tool"> & Partial<Pick<Plugin.Context, "session" | "agent" | "model">>,
      OhMyOpenCodeConfigSchema.parse({
        team_mode: { enabled: true, base_dir: fixture.baseDir },
        disabled_tools: ["team_send_message"],
      }),
    )
    onTestFinished(async () => {
      await disabledCleanup?.()
    })

    //#then
    expect(snapshotToolNames(disabledHost)).not.toContain("team_send_message")
    expect(wakeHost.syntheticCalls).toEqual([])
  })

  test("wakes idle recipients even when team-tool-gating is disabled", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-live-wake-ungated-")
    const fixture = writeMessagingTeamFixture(directory)
    setRuntimeMember(fixture.baseDir, fixture.teamRunId, "member-a", { status: "idle" })
    const config = OhMyOpenCodeConfigSchema.parse({
      team_mode: { enabled: true, base_dir: fixture.baseDir },
      disabled_hooks: ["team-tool-gating"],
    })
    const wakeHost = createWakeSessionHost()
    const { host } = await setupTeamTools({ directory, config, ...wakeHost.wake })

    //#when
    const sent = JSON.parse(
      await run(
        host,
        "team_send_message",
        { teamRunId: fixture.teamRunId, to: "member-a", body: "ungated wake" },
        "unknown-session",
      ),
    ) as { deliveredTo: string[] }

    //#then
    expect(sent.deliveredTo).toEqual(["member-a"])
    expect(wakeHost.syntheticCalls.map((call) => call.sessionID)).toEqual(["member-a-session"])
  })

  test("gates messaging and shutdown tools for non-participants and preserves V1 shutdown JSON and error shapes", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-shutdown-")
    const fixture = writeMessagingTeamFixture(directory)
    const config = enabledConfig(fixture.baseDir)
    const teamConfig = teamConfigOf(config)
    const { host } = await setupTeamTools({ directory, config })

    //#when: non-participants and non-target members are denied
    const deniedSend = await rejectionMessage(() =>
      run(
        host,
        "team_send_message",
        { teamRunId: fixture.teamRunId, to: "member-a", body: "intruder" },
        "unknown-session",
      ),
    )
    const deniedRequest = await rejectionMessage(() =>
      run(
        host,
        "team_shutdown_request",
        { teamRunId: fixture.teamRunId, targetMemberName: "member-a" },
        "unknown-session",
      ),
    )
    const memberRequest = await rejectionMessage(() =>
      run(
        host,
        "team_shutdown_request",
        { teamRunId: fixture.teamRunId, targetMemberName: "member-a" },
        "member-a-session",
      ),
    )
    const deniedApprove = await rejectionMessage(() =>
      run(host, "team_approve_shutdown", { teamRunId: fixture.teamRunId, memberName: "member-a" }, "member-b-session"),
    )
    const deniedReject = await rejectionMessage(() =>
      run(
        host,
        "team_reject_shutdown",
        { teamRunId: fixture.teamRunId, memberName: "member-a", reason: "no" },
        "member-b-session",
      ),
    )
    const missingRequest = await rejectionMessage(() =>
      run(host, "team_approve_shutdown", { teamRunId: fixture.teamRunId, memberName: "member-a" }, "lead-session"),
    )
    const v1DeniedRequest = await rejectionMessage(() =>
      createTeamShutdownRequestTool(teamConfig, undefined).execute(
        { teamRunId: fixture.teamRunId, targetMemberName: "member-a" },
        legacyContext(directory, "unknown-session"),
      ),
    )
    const v1DeniedApprove = await rejectionMessage(() =>
      createTeamApproveShutdownTool(teamConfig, undefined).execute(
        { teamRunId: fixture.teamRunId, memberName: "member-a" },
        legacyContext(directory, "member-b-session"),
      ),
    )

    //#then
    expect(deniedSend).toBe(`team-mode tool team_send_message denied: not a participant of team ${fixture.teamRunId}`)
    expect(deniedRequest).toBe("team_shutdown_request is lead-only")
    expect(memberRequest).toBe("team_shutdown_request is lead-only")
    expect(deniedApprove).toBe("team_approve_shutdown: caller must be target member or team lead")
    expect(deniedReject).toBe("team_reject_shutdown: caller must be target member or team lead")
    expect(missingRequest).toBe("shutdown request missing for 'member-a'")
    expect(deniedRequest).toBe(v1DeniedRequest)
    expect(deniedApprove).toBe(v1DeniedApprove)
    expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "member-a").entries).toEqual([])
    expect(readRuntimeState(fixture.baseDir, fixture.teamRunId).shutdownRequests).toEqual([])

    //#when: request then lead approve
    const requested = JSON.parse(
      await run(host, "team_shutdown_request", { teamRunId: fixture.teamRunId, targetMemberName: "member-a" }),
    )

    //#then
    expect(requested).toEqual({
      teamRunId: fixture.teamRunId,
      targetMemberName: "member-a",
      requesterName: "lead",
      status: "shutdown_requested",
    })
    expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "member-a").messages).toEqual([
      expect.objectContaining({ from: "lead", to: "member-a", kind: "shutdown_request", body: "" }),
    ])
    expect(readRuntimeState(fixture.baseDir, fixture.teamRunId).shutdownRequests).toEqual([
      { memberId: "member-a", requesterName: "lead", requestedAt: expect.any(Number) },
    ])

    //#when
    const approved = JSON.parse(
      await run(
        host,
        "team_approve_shutdown",
        { teamRunId: fixture.teamRunId, memberName: "member-a" },
        "lead-session",
      ),
    )

    //#then
    expect(approved).toEqual({
      teamRunId: fixture.teamRunId,
      memberName: "member-a",
      approverName: "lead",
      status: "shutdown_approved",
    })
    const afterApprove = readRuntimeState(fixture.baseDir, fixture.teamRunId)
    expect(afterApprove.members.find((member) => member.name === "member-a")).toMatchObject({
      status: "shutdown_approved",
    })
    expect(afterApprove.shutdownRequests[0]).toMatchObject({ approvedAt: expect.any(Number) })
    expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "lead").messages).toEqual([
      expect.objectContaining({ from: "lead", to: "lead", kind: "shutdown_approved", body: "member-a" }),
    ])

    //#when: request then target member reject
    await run(host, "team_shutdown_request", { teamRunId: fixture.teamRunId, targetMemberName: "member-b" })
    const rejected = JSON.parse(
      await run(
        host,
        "team_reject_shutdown",
        { teamRunId: fixture.teamRunId, memberName: "member-b", reason: "still working" },
        "member-b-session",
      ),
    )

    //#then
    expect(rejected).toEqual({
      teamRunId: fixture.teamRunId,
      memberName: "member-b",
      rejectedBy: "member-b",
      reason: "still working",
      status: "shutdown_rejected",
    })
    const afterReject = readRuntimeState(fixture.baseDir, fixture.teamRunId)
    expect(afterReject.shutdownRequests.at(-1)).toMatchObject({
      memberId: "member-b",
      rejectedReason: "still working",
      rejectedAt: expect.any(Number),
    })
    expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "lead").messages).toContainEqual(
      expect.objectContaining({
        from: "member-b",
        to: "lead",
        kind: "shutdown_rejected",
        body: "still working",
      }),
    )
  })
})

describe("OpenCode 2 preview team tool server wiring", () => {
  test("does not register team tools when the preview is off", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-preview-off-")
    writeProjectConfig(directory, { team_mode: { enabled: true, base_dir: join(directory, "state") } })
    const restoreHome = isolateHome(directory)
    onTestFinished(restoreHome)
    const { context, tools } = serverHost(directory, { preview: false })

    //#when
    const cleanup = await opencodeV2Server.setup(context)

    //#then
    expect(cleanup).toBeUndefined()
    expect(snapshotToolNames(tools)).toEqual([])
    expect(tools.registeredTransforms()).toBe(0)
  })

  test("requires team_mode.enabled and a valid config before registering team tools", async () => {
    //#given
    const disabledDir = tempDirectory("omo-v2-team-gate-off-")
    writeProjectConfig(disabledDir, {})
    const restoreDisabledHome = isolateHome(disabledDir)
    onTestFinished(restoreDisabledHome)
    const disabledHost = serverHost(disabledDir)
    const disabledCleanup = await opencodeV2Server.setup(disabledHost.context)

    //#when
    try {
      //#then
      expect(teamToolNames(disabledHost.tools)).toEqual([])
      expect(disabledHost.tools.registeredTransforms()).toBeGreaterThan(0)
    } finally {
      await disabledCleanup?.()
    }
    expect(disabledHost.tools.registeredTransforms()).toBe(0)

    const invalidDir = tempDirectory("omo-v2-team-gate-invalid-")
    writeProjectConfig(invalidDir, {
      team_mode: { enabled: true, max_members: 99, base_dir: join(invalidDir, "state") },
    })
    const restoreInvalidHome = isolateHome(invalidDir)
    onTestFinished(restoreInvalidHome)
    const invalidHost = serverHost(invalidDir)
    const invalidCleanup = await opencodeV2Server.setup(invalidHost.context)
    try {
      //#when / then
      expect(teamToolNames(invalidHost.tools)).toEqual([])
      expect(invalidHost.tools.registeredTransforms()).toBe(0)
    } finally {
      await invalidCleanup?.()
    }
  })

  test("honors exact disabled_tools and skips non-local workspaces through the server entry", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-server-disabled-")
    writeProjectConfig(directory, {
      team_mode: { enabled: true, base_dir: join(directory, "state") },
      disabled_tools: ["team_status", "team_task_get"],
    })
    const restoreHome = isolateHome(directory)
    onTestFinished(restoreHome)
    const { context, tools } = serverHost(directory)
    const cleanup = await opencodeV2Server.setup(context)
    try {
      //#when / then
      expect(teamToolNames(tools)).toEqual(
        [
          "team_list",
          "team_create",
          "team_delete",
          "team_task_create",
          "team_task_list",
          "team_task_update",
          "team_send_message",
          "team_shutdown_request",
          "team_approve_shutdown",
          "team_reject_shutdown",
        ].sort(),
      )
    } finally {
      await cleanup?.()
    }
    expect(teamToolNames(tools)).toEqual([])

    const workspaceDir = tempDirectory("omo-v2-team-server-workspace-")
    writeProjectConfig(workspaceDir, { team_mode: { enabled: true, base_dir: join(workspaceDir, "state") } })
    const restoreWorkspaceHome = isolateHome(workspaceDir)
    onTestFinished(restoreWorkspaceHome)
    const workspaceHost = serverHost(workspaceDir, { workspaceID: "wrk_fixture" })
    const workspaceCleanup = await opencodeV2Server.setup(workspaceHost.context)
    try {
      expect(teamToolNames(workspaceHost.tools)).toEqual([])
    } finally {
      await workspaceCleanup?.()
    }
  })

  test("registers team tools end-to-end and removes them on cleanup", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-server-")
    const fixture = writeTeamFixture(directory)
    writeProjectConfig(directory, {
      team_mode: { enabled: true, base_dir: fixture.baseDir },
    })
    const restoreHome = isolateHome(directory)
    onTestFinished(restoreHome)
    const { context, tools } = serverHost(directory)

    //#when
    const cleanup = await opencodeV2Server.setup(context)
    try {
      //#then
      expect(teamToolNames(tools)).toEqual([...TEAM_TOOL_NAMES].sort())
      const listed = JSON.parse(await run(tools, "team_list", { scope: "user" }))
      expect(listed).toEqual([
        { name: "deck", scope: "user", status: "active", teamRunId: fixture.teamRunId, memberCount: 1 },
      ])
      const created = JSON.parse(
        await run(tools, "team_task_create", {
          teamRunId: fixture.teamRunId,
          subject: "Server task",
          description: "Created through server entry",
        }),
      )
      expect(created.taskId).toBe("1")
      expect(existsSync(join(fixture.baseDir, "runtime", fixture.teamRunId, "tasks", "1.json"))).toBe(true)
    } finally {
      await cleanup?.()
    }
    expect(snapshotToolNames(tools)).toEqual([])
    expect(tools.registeredTransforms()).toBe(0)
  })

  test("registers messaging and shutdown tools through the server entry and removes them on cleanup", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-server-messaging-")
    const fixture = writeMessagingTeamFixture(directory)
    writeProjectConfig(directory, {
      team_mode: { enabled: true, base_dir: fixture.baseDir },
    })
    const restoreHome = isolateHome(directory)
    onTestFinished(restoreHome)
    const { context, tools } = serverHost(directory)

    //#when
    const cleanup = await opencodeV2Server.setup(context)
    try {
      //#then
      expect(teamToolNames(tools)).toEqual([...TEAM_TOOL_NAMES].sort())
      const sent = JSON.parse(
        await run(tools, "team_send_message", {
          teamRunId: fixture.teamRunId,
          to: "member-a",
          body: "Server message",
        }),
      ) as { messageId: string; deliveredTo: string[] }
      expect(sent.deliveredTo).toEqual(["member-a"])
      expect(readInboxMessages(fixture.baseDir, fixture.teamRunId, "member-a").entries).toEqual([
        `${sent.messageId}.json`,
      ])
      const denied = await rejectionMessage(() =>
        run(
          tools,
          "team_shutdown_request",
          { teamRunId: fixture.teamRunId, targetMemberName: "member-a" },
          "unknown-session",
        ),
      )
      expect(denied).toBe("team_shutdown_request is lead-only")
    } finally {
      await cleanup?.()
    }
    expect(snapshotToolNames(tools)).toEqual([])
    expect(tools.registeredTransforms()).toBe(0)
  })
})
