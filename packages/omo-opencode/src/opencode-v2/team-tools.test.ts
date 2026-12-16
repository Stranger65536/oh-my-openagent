import { describe, expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { CallID, type ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { OhMyOpenCodeConfigSchema, type OhMyOpenCodeConfig, type TeamModeConfig } from "../config"
import { createTeamListTool, createTeamStatusTool } from "../features/team-mode/tools/query"
import {
  createTeamTaskCreateTool,
  createTeamTaskGetTool,
  createTeamTaskListTool,
  createTeamTaskUpdateTool,
} from "../features/team-mode/tools/tasks"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { registerTeamTools } from "./team-tools"
import { createToolHookTestHost } from "./tool-hook-test-host"

const TEST_SESSION_ID = "lead-session"
const TEAM_TOOL_NAMES = [
  "team_list",
  "team_status",
  "team_task_create",
  "team_task_get",
  "team_task_list",
  "team_task_update",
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

async function setupTeamTools(options: { directory: string; config: OhMyOpenCodeConfig; workspaceID?: string }) {
  const host = createToolHookTestHost()
  const cleanup = await registerTeamTools(
    {
      location: {
        directory: options.directory,
        ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}),
      },
      tool: host.tool,
    } as Pick<Plugin.Context, "location" | "tool">,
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
  test("registers the six V1 team query/task schemas only while team_mode is enabled", async () => {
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
      ["team_list", createTeamListTool(teamConfig, undefined)],
      ["team_status", createTeamStatusTool(teamConfig, undefined)],
      ["team_task_create", createTeamTaskCreateTool(teamConfig, undefined)],
      ["team_task_get", createTeamTaskGetTool(teamConfig, undefined)],
      ["team_task_list", createTeamTaskListTool(teamConfig, undefined)],
      ["team_task_update", createTeamTaskUpdateTool(teamConfig, undefined)],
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
    for (const deferredName of ["team_create", "team_delete", "team_send_message", "team_shutdown_request"]) {
      expect(host.snapshot().has(deferredName)).toBe(false)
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
      ["team_status", "team_task_create", "team_task_get", "team_task_list"].sort(),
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
        ["team_list", "team_task_create", "team_task_list", "team_task_update"].sort(),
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
})
