import { afterEach, describe, expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { CallID, type ToolContext } from "@opencode/plugin/promise/tool"
import { OhMyOpenCodeConfigSchema, type OhMyOpenCodeConfig } from "../config"
import { _resetMemCacheForTesting as clearConnectedProvidersCacheForTesting } from "../shared/connected-providers-cache"
import { TeamRunCreateError } from "../features/team-mode/team-runtime/create"
import { clearSessionTeamRunCleanupRegistry } from "../features/team-mode/team-runtime/session-team-run-registry"
import { clearTeamSessionRegistry, lookupTeamSession } from "../features/team-mode/team-session-registry"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { createToolHookTestHost } from "./tool-hook-test-host"
import { createTeamBackgroundManager } from "./team-create-background"
import { createTeamCreateClient, readTeamCreateAvailableModels } from "./team-create-client"
import { TEAM_MEMBER_SYSTEM_KEY } from "./team-member-system"
import { registerTeamTools } from "./team-tools"

type SessionCreateInput = Parameters<Plugin.Context["session"]["create"]>[0]
type SessionPromptInput = Parameters<Plugin.Context["session"]["prompt"]>[0]

type HostAgentFixture = {
  id: string
  mode?: "subagent" | "primary" | "all"
  hidden?: boolean
  model?: { providerID: string; id: string; variant?: string }
}

type HostModelFixture = { providerID: string; id: string; enabled?: boolean }

const DEFAULT_AGENTS: HostAgentFixture[] = [
  { id: "build", mode: "primary" },
  { id: "prometheus", mode: "primary" },
  { id: "sisyphus", mode: "primary", model: { providerID: "openai", id: "gpt-6.3-astra" } },
  { id: "atlas", mode: "subagent", model: { providerID: "openai", id: "gpt-6.3-astra" } },
  { id: "sisyphus-junior", mode: "subagent", model: { providerID: "openai", id: "gpt-6-luna-fast" } },
]

const DEFAULT_MODELS: HostModelFixture[] = [
  { providerID: "openai", id: "gpt-6-luna-fast", enabled: true },
  { providerID: "openai", id: "gpt-6.3-astra", enabled: true },
]

let callSequence = 0

function tempDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function configFor(directory: string, teamOverrides: Record<string, unknown> = {}, top: Record<string, unknown> = {}) {
  return OhMyOpenCodeConfigSchema.parse({
    team_mode: { enabled: true, base_dir: join(directory, "team-state"), ...teamOverrides },
    ...top,
  })
}

function toolContext(sessionID = "lead-session", agent = "build"): ToolContext {
  return {
    sessionID: sessionID as ToolContext["sessionID"],
    agent: agent as ToolContext["agent"],
    messageID: "message-fixture" as ToolContext["messageID"],
    id: CallID.make(`call-${++callSequence}`),
    signal: new AbortController().signal,
    progress: async () => {},
  } as ToolContext
}

function createSessionHost(options: { failCreateOn?: number; failPromptOn?: number } = {}) {
  const createCalls: SessionCreateInput[] = []
  const promptCalls: SessionPromptInput[] = []
  const interruptCalls: string[] = []
  const removeCalls: string[] = []
  let createCount = 0
  let promptCount = 0
  const session = unsafeTestValue<Plugin.Context["session"]>({
    async create(input: SessionCreateInput) {
      createCalls.push(input)
      const call = ++createCount
      if (options.failCreateOn === call) throw new Error(`create failed ${call}`)
      return { id: `ses_member_${call}` }
    },
    async prompt(input: SessionPromptInput) {
      promptCalls.push(input)
      const call = ++promptCount
      if (options.failPromptOn === call) throw new Error(`prompt failed ${call}`)
      return { id: `msg_${call}` }
    },
    async interrupt(input: { sessionID: string }) {
      interruptCalls.push(input.sessionID)
      return { interrupted: true }
    },
    async remove(input: { sessionID: string }) {
      removeCalls.push(input.sessionID)
    },
  })
  return { session, createCalls, promptCalls, interruptCalls, removeCalls }
}

function createAgentHost(agents: HostAgentFixture[] = DEFAULT_AGENTS) {
  const listCalls: unknown[] = []
  const agent = unsafeTestValue<Plugin.Context["agent"]>({
    async list(input?: unknown) {
      listCalls.push(input)
      return {
        data: agents.map((entry) => ({
          id: entry.id,
          name: entry.id,
          mode: entry.mode ?? "subagent",
          hidden: entry.hidden ?? false,
          ...(entry.model === undefined ? {} : { model: entry.model }),
          permissions: [],
          request: {},
        })),
      }
    },
  })
  return { agent, listCalls }
}

function createModelHost(models: HostModelFixture[] = DEFAULT_MODELS) {
  const listCalls: unknown[] = []
  const model = unsafeTestValue<Plugin.Context["model"]>({
    async list(input?: unknown) {
      listCalls.push(input)
      return {
        data: models.map((entry) => ({
          providerID: entry.providerID,
          id: entry.id,
          modelID: entry.id,
          enabled: entry.enabled ?? true,
          variants: [],
        })),
      }
    },
  })
  return { model, listCalls }
}

async function setupTeamCreate(options: {
  directory: string
  config: OhMyOpenCodeConfig
  session: Plugin.Context["session"]
  agent?: Plugin.Context["agent"]
  model?: Plugin.Context["model"]
}) {
  const host = createToolHookTestHost()
  const cleanup = await registerTeamTools(
    {
      location: { directory: options.directory },
      tool: host.tool,
      session: options.session,
      ...(options.agent === undefined ? {} : { agent: options.agent }),
      ...(options.model === undefined ? {} : { model: options.model }),
    } as Pick<Plugin.Context, "location" | "tool"> & Partial<Pick<Plugin.Context, "session" | "agent" | "model">>,
    options.config,
  )
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { host, cleanup }
}

async function runTeamCreate(
  host: ReturnType<typeof createToolHookTestHost>,
  input: unknown,
  options: { sessionID?: string; agent?: string } = {},
): Promise<string> {
  const preview = host.snapshot().get("team_create")
  if (!preview) throw new Error("Missing team_create")
  const result = await preview.execute(
    input as Record<string, unknown>,
    toolContext(options.sessionID ?? "lead-session", options.agent ?? "build"),
  )
  if (typeof result.content !== "string") throw new Error("Expected text result from team_create")
  return result.content
}

async function rejectionMessage(runTool: () => Promise<unknown>): Promise<{ message: string; error?: unknown }> {
  try {
    await runTool()
    return { message: "resolved" }
  } catch (error) {
    return { message: error instanceof Error ? error.message : String(error), error }
  }
}

function parseCreated(content: string): {
  teamRunId: string
  runtimeState: {
    status: string
    teamName: string
    specSource: string
    tmuxLayout?: unknown
    members: Array<{
      name: string
      sessionId?: string
      status: string
      subagent_type?: string
      category?: string
      model?: { providerID: string; modelID: string; variant?: string }
    }>
  }
} {
  return JSON.parse(content) as ReturnType<typeof parseCreated>
}

function readRuntimeStates(baseDir: string): Array<Record<string, unknown>> {
  const runtimeRoot = join(baseDir, "runtime")
  if (!existsSync(runtimeRoot)) return []
  return readdirSync(runtimeRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const stateFile = join(runtimeRoot, entry.name, "state.json")
      return existsSync(stateFile) ? [JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>] : []
    })
}

function writeProjectSpec(directory: string, name: string, spec: unknown): void {
  const specFile = join(directory, ".omo", "teams", name, "config.json")
  mkdirSync(dirname(specFile), { recursive: true })
  writeFileSync(specFile, `${JSON.stringify(spec, null, 2)}\n`)
}

afterEach(() => {
  clearTeamSessionRegistry()
  clearSessionTeamRunCleanupRegistry()
  clearConnectedProvidersCacheForTesting()
})

describe("OpenCode 2 preview team_create adapter", () => {
  test("inline team_create resolves category and subagent members from the public host catalog without V1 provider caches", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-create-inline-")
    const config = configFor(directory)
    const sessionHost = createSessionHost()
    const agentHost = createAgentHost()
    const modelHost = createModelHost()
    clearConnectedProvidersCacheForTesting()
    const { host } = await setupTeamCreate({
      directory,
      config,
      session: sessionHost.session,
      agent: agentHost.agent,
      model: modelHost.model,
    })

    //#when
    const content = await runTeamCreate(host, {
      inline_spec: {
        name: "inline-crew",
        leadAgentId: "lead",
        members: [
          { name: "lead", kind: "subagent_type", subagent_type: "sisyphus" },
          { name: "worker", kind: "category", category: "quick", prompt: "Run the quick assignment." },
          { name: "planner", kind: "category", category: "deep", prompt: "Analyze the deep assignment." },
        ],
      },
    })
    const created = parseCreated(content)
    const baseDir = join(directory, "team-state")

    //#then
    expect(created.runtimeState.status).toBe("active")
    expect(created.runtimeState.teamName).toBe("inline-crew")
    expect(created.runtimeState.specSource).toBe("project")
    expect(created.runtimeState.tmuxLayout).toBeUndefined()
    expect(existsSync(join(baseDir, "runtime", created.teamRunId, "state.json"))).toBe(true)
    expect(readRuntimeStates(baseDir)).toHaveLength(1)
    expect(sessionHost.createCalls).toHaveLength(3)
    expect(sessionHost.promptCalls).toHaveLength(3)
    expect(modelHost.listCalls).toContainEqual({ location: { directory }, types: ["chat"] })
    expect(agentHost.listCalls).toContainEqual({ location: { directory } })

    const byMember = new Map(created.runtimeState.members.map((member) => [member.name, member]))
    const lead = byMember.get("lead")
    const worker = byMember.get("worker")
    const planner = byMember.get("planner")
    expect(lead?.subagent_type).toBe("sisyphus")
    expect(worker?.model).toMatchObject({ providerID: "openai", modelID: "gpt-6-luna-fast" })
    expect(planner?.model).toMatchObject({ providerID: "openai", modelID: "gpt-6.3-astra" })
    for (const member of [lead, worker, planner]) {
      expect(member?.status).toBe("running")
      expect(member?.sessionId).toMatch(/^ses_member_/)
      expect(lookupTeamSession(member?.sessionId ?? "")).toEqual({
        teamRunId: created.teamRunId,
        memberName: member?.name,
        role: member?.name === "lead" ? "lead" : "member",
      })
    }

    const createsByAgent = new Map(
      sessionHost.createCalls.map((call) => [`${call.agent}:${call.model?.id ?? "none"}`, call]),
    )
    const leadCreate = createsByAgent.get("sisyphus:gpt-6.3-astra")
    const workerCreate = createsByAgent.get("sisyphus-junior:gpt-6-luna-fast")
    const plannerCreate = createsByAgent.get("sisyphus-junior:gpt-6.3-astra")
    expect(leadCreate).toMatchObject({
      parentID: "lead-session",
      agent: "sisyphus",
      model: { id: "gpt-6.3-astra", providerID: "openai" },
      location: { directory },
      permissions: [{ action: "question", resource: "*", effect: "deny" }],
      title: "Create team member inline-crew/lead",
    })
    expect(workerCreate).toMatchObject({
      parentID: "lead-session",
      agent: "sisyphus-junior",
      model: { id: "gpt-6-luna-fast", providerID: "openai", variant: "low" },
      location: { directory },
      permissions: [{ action: "question", resource: "*", effect: "deny" }],
      title: "Create team member inline-crew/worker",
    })
    expect(plannerCreate).toMatchObject({
      parentID: "lead-session",
      agent: "sisyphus-junior",
      model: { id: "gpt-6.3-astra", providerID: "openai", variant: "medium" },
      location: { directory },
      permissions: [{ action: "question", resource: "*", effect: "deny" }],
      title: "Create team member inline-crew/planner",
    })

    const promptsByText = new Map(sessionHost.promptCalls.map((call) => [call.sessionID, call.text]))
    for (const member of [lead, worker, planner]) {
      const text = promptsByText.get(member?.sessionId ?? "")
      expect(text).toContain(`Team: inline-crew`)
      expect(text).toContain(`TeamRunId: ${created.teamRunId}`)
      expect(text).toContain(`Member: ${member?.name}`)
    }
    const promptMetadata = (sessionId: string | undefined) =>
      sessionHost.promptCalls.find((call) => call.sessionID === sessionId)?.metadata
    expect(promptMetadata(lead?.sessionId)).toBeUndefined()
    expect(promptMetadata(worker?.sessionId)?.[TEAM_MEMBER_SYSTEM_KEY]).toContain("<Category_Context")
    expect(promptMetadata(planner?.sessionId)?.[TEAM_MEMBER_SYSTEM_KEY]).toContain("<Category_Context")
  })

  test("named team_create loads the project spec, is idempotent for the same lead, and persists runtime state", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-create-named-")
    writeProjectSpec(directory, "project-crew", {
      version: 1,
      name: "project-crew",
      leadAgentId: "lead",
      members: [
        { kind: "subagent_type", name: "lead", subagent_type: "sisyphus" },
        { kind: "category", name: "worker", category: "quick", prompt: "Do the named team work." },
      ],
    })
    const config = configFor(directory, {}, { disabled_hooks: ["team-tool-gating"] })
    const sessionHost = createSessionHost()
    const agentHost = createAgentHost()
    const modelHost = createModelHost()
    const { host } = await setupTeamCreate({
      directory,
      config,
      session: sessionHost.session,
      agent: agentHost.agent,
      model: modelHost.model,
    })

    //#when
    const first = parseCreated(await runTeamCreate(host, { teamName: "project-crew" }))
    const second = parseCreated(await runTeamCreate(host, { teamName: "project-crew" }))

    //#then
    expect(first.teamRunId).toBe(second.teamRunId)
    expect(first.runtimeState.specSource).toBe("project")
    expect(first.runtimeState.members.map((member) => member.name)).toEqual(["lead", "worker"])
    expect(sessionHost.createCalls).toHaveLength(2)
    expect(sessionHost.promptCalls).toHaveLength(2)
    const states = readRuntimeStates(join(directory, "team-state"))
    expect(states).toHaveLength(1)
    expect(states[0]).toMatchObject({
      teamRunId: first.teamRunId,
      teamName: "project-crew",
      specSource: "project",
      status: "active",
    })
  })

  test("reuses the caller lead session for an eligible sisyphus caller", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-create-reuse-lead-")
    const config = configFor(directory)
    const sessionHost = createSessionHost()
    const agentHost = createAgentHost()
    const modelHost = createModelHost()
    const { host } = await setupTeamCreate({
      directory,
      config,
      session: sessionHost.session,
      agent: agentHost.agent,
      model: modelHost.model,
    })

    //#when
    const created = parseCreated(
      await runTeamCreate(
        host,
        {
          inline_spec: {
            name: "reuse-crew",
            members: [{ name: "worker", kind: "category", category: "quick", prompt: "Do the worker task." }],
          },
        },
        { sessionID: "lead-session", agent: "sisyphus" },
      ),
    )

    //#then
    const lead = created.runtimeState.members.find((member) => member.name === "lead")
    const worker = created.runtimeState.members.find((member) => member.name === "worker")
    expect(lead).toMatchObject({ sessionId: "lead-session", status: "running", subagent_type: "sisyphus" })
    expect(worker?.sessionId).toBe("ses_member_1")
    expect(sessionHost.createCalls).toHaveLength(1)
    expect(sessionHost.createCalls[0]?.title).toBe("Create team member reuse-crew/worker")
    expect(sessionHost.promptCalls).toHaveLength(1)
    expect(lookupTeamSession("lead-session")).toEqual({
      teamRunId: created.teamRunId,
      memberName: "lead",
      role: "lead",
    })
  })

  test("denies a hard-reject caller before creating runtime state or sessions", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-create-hard-reject-")
    const config = configFor(directory)
    const sessionHost = createSessionHost()
    const agentHost = createAgentHost()
    const modelHost = createModelHost()
    const { host } = await setupTeamCreate({
      directory,
      config,
      session: sessionHost.session,
      agent: agentHost.agent,
      model: modelHost.model,
    })

    //#when
    const rejected = await rejectionMessage(() =>
      runTeamCreate(
        host,
        {
          inline_spec: {
            name: "prometheus-team",
            lead: { kind: "subagent_type", subagent_type: "sisyphus" },
            members: [{ name: "worker", kind: "category", category: "quick", prompt: "Do the assigned work." }],
          },
        },
        { agent: "prometheus" },
      ),
    )

    //#then
    expect(rejected.message).toContain("team_create denied")
    expect(rejected.message).toContain("prometheus")
    expect(rejected.message).toContain("hard-reject")
    expect(sessionHost.createCalls).toEqual([])
    expect(readRuntimeStates(join(directory, "team-state"))).toEqual([])
  })

  test("denies team_create from an existing team participant when team-tool-gating is enabled", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-create-gating-")
    const baseDir = join(directory, "team-state")
    const teamRunId = randomUUID()
    const stateFile = join(baseDir, "runtime", teamRunId, "state.json")
    mkdirSync(dirname(stateFile), { recursive: true })
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        teamRunId,
        teamName: "active-crew",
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
            name: "worker",
            sessionId: "member-session",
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
      }),
    )
    const config = configFor(directory)
    const sessionHost = createSessionHost()
    const agentHost = createAgentHost()
    const modelHost = createModelHost()
    const { host } = await setupTeamCreate({
      directory,
      config,
      session: sessionHost.session,
      agent: agentHost.agent,
      model: modelHost.model,
    })

    //#when
    const rejected = await rejectionMessage(() =>
      runTeamCreate(
        host,
        {
          inline_spec: {
            name: "second-crew",
            leadAgentId: "lead",
            members: [{ name: "lead", kind: "subagent_type", subagent_type: "sisyphus" }],
          },
        },
        { sessionID: "member-session" },
      ),
    )

    //#then
    expect(rejected.message).toBe(`team_create denied: session is already a participant of team ${teamRunId}`)
    expect(sessionHost.createCalls).toEqual([])
  })

  test("fails a gated category member when the public host catalog lacks its model and leaves no sessions", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-create-missing-model-")
    const config = configFor(directory, { max_parallel_members: 1 })
    const sessionHost = createSessionHost()
    const agentHost = createAgentHost()
    const modelHost = createModelHost([{ providerID: "openai", id: "gpt-6-luna-fast", enabled: true }])
    const { host } = await setupTeamCreate({
      directory,
      config,
      session: sessionHost.session,
      agent: agentHost.agent,
      model: modelHost.model,
    })

    //#when
    const rejected = await rejectionMessage(() =>
      runTeamCreate(host, {
        inline_spec: {
          name: "deep-missing",
          leadAgentId: "planner",
          members: [{ name: "planner", kind: "category", category: "deep", prompt: "Analyze deeply." }],
        },
      }),
    )

    //#then
    expect(rejected.message).toContain("requires model")
    expect(rejected.message).toContain("gpt-6.3-astra")
    expect(sessionHost.createCalls).toEqual([])
    expect(sessionHost.promptCalls).toEqual([])
    const states = readRuntimeStates(join(directory, "team-state"))
    expect(states).toHaveLength(1)
    expect(states[0]).toMatchObject({ teamName: "deep-missing", status: "failed" })
  })

  test("preserves mixed-case resolved agent ids when launching member sessions", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-create-case-")
    const sessionHost = createSessionHost()
    const manager = createTeamBackgroundManager({ location: { directory }, session: sessionHost.session }, directory)

    //#when
    await manager.launch({
      description: "Case member",
      prompt: "Run the case member.",
      agent: "MyAgent",
      parentSessionId: "lead-session",
      parentMessageId: "parent-message",
      teamRunId: "case-team",
    })

    //#then
    expect(sessionHost.createCalls[0]?.agent).toBe("MyAgent")
  })

  test("host catalog and V1 client fallback both exclude disabled providers and disabled models", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-create-disabled-provider-")
    const config = configFor(directory, {}, { disabled_providers: ["blocked"] })
    const modelHost = createModelHost([
      { providerID: "openai", id: "gpt-6-luna-fast", enabled: true },
      { providerID: "blocked", id: "blocked-model", enabled: true },
      { providerID: "openai", id: "disabled-model", enabled: false },
    ])
    const ctx = unsafeTestValue<Pick<Plugin.Context, "location"> & Partial<Pick<Plugin.Context, "model">>>({
      location: { directory },
      model: modelHost.model,
    })

    //#when
    const catalog = await readTeamCreateAvailableModels(ctx, config)
    const client = createTeamCreateClient(ctx, config, directory)
    const fallback = await client.model?.list?.()

    //#then
    expect(catalog).toEqual(new Set(["openai/gpt-6-luna-fast"]))
    expect(fallback).toEqual({ data: [{ provider: "openai", id: "gpt-6-luna-fast" }] })
  })

  test("rolls back launched member sessions when a later member launch fails", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-create-rollback-")
    const config = configFor(directory, { max_parallel_members: 1 })
    const sessionHost = createSessionHost({ failCreateOn: 2 })
    const agentHost = createAgentHost()
    const modelHost = createModelHost()
    const { host } = await setupTeamCreate({
      directory,
      config,
      session: sessionHost.session,
      agent: agentHost.agent,
      model: modelHost.model,
    })

    //#when
    const rejected = await rejectionMessage(() =>
      runTeamCreate(host, {
        inline_spec: {
          name: "rollback-crew",
          leadAgentId: "lead",
          members: [
            { name: "lead", kind: "subagent_type", subagent_type: "sisyphus" },
            { name: "worker", kind: "category", category: "quick", prompt: "Run the worker assignment." },
          ],
        },
      }),
    )

    //#then
    expect(rejected.message).toContain("Failed to create team run 'rollback-crew'")
    expect(rejected.message).toContain("create failed 2")
    expect(rejected.error).toBeInstanceOf(TeamRunCreateError)
    const createError = rejected.error as TeamRunCreateError
    expect(createError.cleanupReport.cancelledTaskIds).toHaveLength(1)
    expect(createError.cleanupReport.removedLayout).toBe(false)
    expect(createError.cleanupReport.errors).toEqual([])
    expect(sessionHost.createCalls).toHaveLength(2)
    expect(sessionHost.promptCalls).toHaveLength(1)
    expect(sessionHost.interruptCalls).toEqual(["ses_member_1"])
    expect(sessionHost.removeCalls).toEqual(["ses_member_1"])
    expect(lookupTeamSession("ses_member_1")).toBeUndefined()
    const states = readRuntimeStates(join(directory, "team-state"))
    expect(states).toHaveLength(1)
    expect(states[0]).toMatchObject({ teamName: "rollback-crew", status: "failed" })
  })

  test("rolls back its own session when prompt admission fails after session creation", async () => {
    //#given
    const directory = tempDirectory("omo-v2-team-create-prompt-rollback-")
    const config = configFor(directory)
    const sessionHost = createSessionHost({ failPromptOn: 1 })
    const agentHost = createAgentHost()
    const modelHost = createModelHost()
    const { host } = await setupTeamCreate({
      directory,
      config,
      session: sessionHost.session,
      agent: agentHost.agent,
      model: modelHost.model,
    })

    //#when
    const rejected = await rejectionMessage(() =>
      runTeamCreate(host, {
        inline_spec: {
          name: "prompt-rollback",
          leadAgentId: "lead",
          members: [{ name: "lead", kind: "subagent_type", subagent_type: "sisyphus" }],
        },
      }),
    )

    //#then
    expect(rejected.message).toContain("prompt failed 1")
    expect(sessionHost.createCalls).toHaveLength(1)
    expect(sessionHost.promptCalls).toHaveLength(1)
    expect(sessionHost.interruptCalls).toEqual(["ses_member_1"])
    expect(sessionHost.removeCalls).toEqual(["ses_member_1"])
    expect(lookupTeamSession("ses_member_1")).toBeUndefined()
    const states = readRuntimeStates(join(directory, "team-state"))
    expect(states).toHaveLength(1)
    expect(states[0]).toMatchObject({ teamName: "prompt-rollback", status: "failed" })
  })
})
