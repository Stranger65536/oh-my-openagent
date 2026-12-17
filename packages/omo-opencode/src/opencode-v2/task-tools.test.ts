import { describe, expect, onTestFinished, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { CallID, type ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { OhMyOpenCodeConfig } from "../config"
import { acquireLock } from "../features/claude-tasks/storage"
import { createTaskCreateTool, createTaskGetTool, createTaskList, createTaskUpdateTool } from "../tools/task"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { registerTaskTools } from "./task-tools"
import { createToolHookTestHost } from "./tool-hook-test-host"

const TEST_SESSION_ID = "session-preview-1"
const TASK_TOOL_NAMES = ["task_create", "task_get", "task_list", "task_update"] as const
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

async function run(host: ReturnType<typeof createToolHookTestHost>, name: string, input: unknown, sessionID?: string): Promise<string> {
  const tool = host.snapshot().get(name)
  if (!tool) throw new Error(`Missing tool ${name}`)
  const result = await tool.execute(input as Record<string, unknown>, toolContext(sessionID))
  if (typeof result.content !== "string") throw new Error(`Expected text result from ${name}`)
  return result.content
}

function snapshotToolNames(host: ReturnType<typeof createToolHookTestHost>): string[] {
  return [...host.snapshot().keys()].sort()
}

function taskToolNames(host: ReturnType<typeof createToolHookTestHost>): string[] {
  return snapshotToolNames(host).filter((name) => (TASK_TOOL_NAMES as readonly string[]).includes(name))
}

function tempDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

async function setupTools(storage: string, extra: Record<string, unknown> = {}) {
  const directory = tempDirectory("omo-v2-task-tools-")
  const host = createToolHookTestHost()
  const config = {
    experimental: { task_system: true },
    sisyphus: { tasks: { storage_path: storage } },
    ...extra,
  } as OhMyOpenCodeConfig
  writeProjectConfig(directory, config)
  const cleanup = await registerTaskTools(
    { location: { directory }, tool: host.tool } as Pick<Plugin.Context, "location" | "tool">,
    config,
  )
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { config, directory, host }
}

function writeProjectConfig(directory: string, opencode: Record<string, unknown>) {
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": opencode }))
}

function serverHost(directory: string, experimentalV2 = true) {
  const tools = createToolHookTestHost()
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2 },
    location: { directory },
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

describe("OpenCode 2 preview task tools", () => {
  test("registers the four V1 task schemas only while task_system is enabled", async () => {
    //#given
    const directory = tempDirectory("omo-v2-task-schema-")
    const host = createToolHookTestHost()
    const ctx = { location: { directory }, tool: host.tool } as Pick<Plugin.Context, "location" | "tool">
    const config = { experimental: { task_system: true } } as OhMyOpenCodeConfig

    //#when
    writeProjectConfig(directory, { experimental: { task_system: false } })
    expect(await registerTaskTools(ctx, undefined)).toBeUndefined()
    for (const disabledConfig of [{}, { experimental: {} }, { experimental: { task_system: false } }]) {
      const disabledCleanup = await registerTaskTools(ctx, disabledConfig as OhMyOpenCodeConfig)
      expect(disabledCleanup).toBeDefined()
      expect(snapshotToolNames(host)).toEqual([])
      await disabledCleanup?.()
    }
    expect(host.registeredTransforms()).toBe(0)

    writeProjectConfig(directory, { experimental: { task_system: true } })
    const cleanup = await registerTaskTools(ctx, config)
    const v1 = [
      ["task_create", createTaskCreateTool(config)],
      ["task_get", createTaskGetTool(config)],
      ["task_list", createTaskList(config)],
      ["task_update", createTaskUpdateTool(config)],
    ] as const

    //#then
    expect(snapshotToolNames(host)).toEqual([...TASK_TOOL_NAMES].sort())
    expect(host.registeredTransforms()).toBe(1)
    for (const [name, definition] of v1) {
      const preview = host.snapshot().get(name)!
      expect(preview.options?.codemode).toBe(false)
      expect(z.toJSONSchema(preview.input as z.ZodType)).toEqual(z.toJSONSchema(z.object(definition.args)))
    }
    await cleanup?.()
    expect(snapshotToolNames(host)).toEqual([])
    expect(host.registeredTransforms()).toBe(0)
  })

  test("honors disabled_tools exactly like the V1 registry", async () => {
    //#given
    const directory = tempDirectory("omo-v2-task-disabled-")
    const host = createToolHookTestHost()
    const ctx = { location: { directory }, tool: host.tool } as Pick<Plugin.Context, "location" | "tool">

    //#when
    writeProjectConfig(directory, {
      experimental: { task_system: true },
      disabled_tools: ["task_create", "task_update"],
    })
    const cleanup = await registerTaskTools(ctx, {
      experimental: { task_system: true },
      disabled_tools: ["task_create", "task_update"],
    } as OhMyOpenCodeConfig)

    //#then
    expect(snapshotToolNames(host)).toEqual(["task_get", "task_list"])
    await cleanup?.()
    expect(snapshotToolNames(host)).toEqual([])

    writeProjectConfig(directory, {
      experimental: { task_system: true },
      disabled_tools: [...TASK_TOOL_NAMES],
    })
    const allDisabled = await registerTaskTools(ctx, {
      experimental: { task_system: true },
      disabled_tools: [...TASK_TOOL_NAMES],
    } as OhMyOpenCodeConfig)
    expect(allDisabled).toBeDefined()
    expect(snapshotToolNames(host)).toEqual([])
    await allDisabled?.()
  })

  test("does not register task tools for non-local workspaces", async () => {
    const directory = tempDirectory("omo-v2-task-workspace-")
    const host = createToolHookTestHost()
    const ctx = {
      location: { directory, workspaceID: "wrk_fixture" },
      tool: host.tool,
    } as Pick<Plugin.Context, "location" | "tool">
    const cleanup = await registerTaskTools(ctx, { experimental: { task_system: true } } as OhMyOpenCodeConfig)
    expect(cleanup).toBeUndefined()
    expect(snapshotToolNames(host)).toEqual([])
    expect(host.registeredTransforms()).toBe(0)
  })

  test("creates tasks with V2 threadID binding, defaults and configured storage_path", async () => {
    //#given
    const storage = join(tempDirectory("omo-v2-task-create-"), "tasks")
    const { host } = await setupTools(storage)

    //#when
    const created = JSON.parse(
      await run(host, "task_create", {
        subject: "Ship preview tasks",
        description: "Description",
        activeForm: "Shipping preview tasks",
        metadata: { priority: "high", nested: { ok: true } },
        blockedBy: ["T-blocker-1"],
        blocks: ["T-blocked-1"],
        repoURL: "https://example.com/repo",
        parentID: "T-parent-1",
      }, "session-preview-thread"),
    )

    //#then
    expect(created).toEqual({ task: { id: expect.stringMatching(/^T-[a-f0-9-]{36}$/), subject: "Ship preview tasks" } })
    const taskId = created.task.id as string
    const saved = JSON.parse(readFileSync(join(storage, `${taskId}.json`), "utf8"))
    expect(saved).toEqual({
      id: taskId,
      subject: "Ship preview tasks",
      description: "Description",
      status: "pending",
      activeForm: "Shipping preview tasks",
      metadata: { priority: "high", nested: { ok: true } },
      blockedBy: ["T-blocker-1"],
      blocks: ["T-blocked-1"],
      repoURL: "https://example.com/repo",
      parentID: "T-parent-1",
      threadID: "session-preview-thread",
    })
    expect(existsSync(join(storage, ".lock"))).toBe(false)
  })

  test("gets full tasks and lists active summaries with unresolved blockers", async () => {
    //#given
    const storage = join(tempDirectory("omo-v2-task-list-"), "tasks")
    const { host } = await setupTools(storage)
    const pendingBlocker = JSON.parse(await run(host, "task_create", { subject: "Pending blocker" })).task.id as string
    const completedBlocker = JSON.parse(await run(host, "task_create", { subject: "Completed blocker" })).task.id as string
    const mainId = JSON.parse(
      await run(host, "task_create", {
        subject: "Main task",
        description: "Full description",
        blockedBy: [pendingBlocker, completedBlocker],
      }),
    ).task.id as string
    await run(host, "task_update", { id: completedBlocker, status: "completed" })
    await run(host, "task_update", { id: mainId, owner: "sisyphus" })

    //#when
    const fetched = JSON.parse(await run(host, "task_get", { id: mainId }))
    const listed = JSON.parse(await run(host, "task_list", {}))

    //#then
    expect(fetched.task).toMatchObject({
      id: mainId,
      subject: "Main task",
      description: "Full description",
      status: "pending",
      owner: "sisyphus",
      blockedBy: [pendingBlocker, completedBlocker],
      blocks: [],
      threadID: TEST_SESSION_ID,
    })
    expect(listed.tasks).toHaveLength(2)
    expect(listed.tasks.find((task: { id: string }) => task.id === mainId)).toEqual({
      id: mainId,
      subject: "Main task",
      status: "pending",
      owner: "sisyphus",
      blockedBy: [pendingBlocker],
    })
    expect(listed.tasks.find((task: { id: string }) => task.id === pendingBlocker)).toEqual({
      id: pendingBlocker,
      subject: "Pending blocker",
      status: "pending",
      blockedBy: [],
    })
    expect(JSON.parse(await run(host, "task_get", { id: "invalid-id" }))).toEqual({ error: "invalid_task_id" })
    expect(JSON.parse(await run(host, "task_get", { id: "T-missing" }))).toEqual({ task: null })
  })

  test("updates tasks additively with metadata merge/delete and status transitions", async () => {
    //#given
    const storage = join(tempDirectory("omo-v2-task-update-"), "tasks")
    const { host } = await setupTools(storage)
    const id = JSON.parse(
      await run(host, "task_create", {
        subject: "Original",
        description: "Old description",
        metadata: { priority: "high", keep: "yes", drop: "me" },
        blocks: ["T-existing-block"],
        blockedBy: ["T-existing-blocker"],
      }),
    ).task.id as string

    //#when
    const updated = JSON.parse(
      await run(host, "task_update", {
        id,
        subject: "Updated",
        status: "in_progress",
        owner: "sisyphus",
        addBlocks: ["T-existing-block", "T-new-block"],
        addBlockedBy: ["T-existing-blocker", "T-new-blocker"],
        metadata: { priority: "low", drop: null, extra: 1 },
      }),
    )
    const savedAfterUpdate = JSON.parse(readFileSync(join(storage, `${id}.json`), "utf8"))
    const completed = JSON.parse(await run(host, "task_update", { id, status: "completed" }))
    const listed = JSON.parse(await run(host, "task_list", {}))

    //#then
    expect(updated.task).toMatchObject({
      id,
      subject: "Updated",
      description: "Old description",
      status: "in_progress",
      owner: "sisyphus",
      blocks: ["T-existing-block", "T-new-block"],
      blockedBy: ["T-existing-blocker", "T-new-blocker"],
      metadata: { priority: "low", keep: "yes", extra: 1 },
    })
    expect(savedAfterUpdate).toEqual(updated.task)
    expect(completed.task.status).toBe("completed")
    expect(listed.tasks).toEqual([])
    expect(JSON.parse(await run(host, "task_update", { id: "invalid-id" }))).toEqual({ error: "invalid_task_id" })
    expect(JSON.parse(await run(host, "task_update", { id: "T-missing" }))).toEqual({ error: "task_not_found" })
  })

  test("preserves V1 validation payloads and lock-unavailable responses", async () => {
    //#given
    const storage = join(tempDirectory("omo-v2-task-lock-"), "tasks")
    const { host, config } = await setupTools(storage)
    const legacyContext = {
      sessionID: TEST_SESSION_ID,
      messageID: "message-fixture",
      agent: "test-agent",
      directory: storage,
      worktree: storage,
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => {},
    }

    //#when / then: direct handler validation matches V1 for missing required fields
    expect(JSON.parse(await run(host, "task_create", {}))).toEqual(
      JSON.parse(await createTaskCreateTool(config).execute({}, legacyContext)),
    )
    expect(JSON.parse(await run(host, "task_get", {}))).toEqual(
      JSON.parse(await createTaskGetTool(config).execute({}, legacyContext)),
    )
    expect(JSON.parse(await run(host, "task_update", {}))).toEqual(
      JSON.parse(await createTaskUpdateTool(config).execute({}, legacyContext)),
    )

    const originalWaitTimeout = process.env.OMO_TASK_LOCK_WAIT_TIMEOUT_MS
    try {
      process.env.OMO_TASK_LOCK_WAIT_TIMEOUT_MS = "50"
      const holder = await acquireLock(storage, { waitTimeoutMs: 0 })
      expect(holder.acquired).toBe(true)
      try {
        const createBlocked = JSON.parse(await run(host, "task_create", { subject: "Blocked" }))
        const updateBlocked = JSON.parse(await run(host, "task_update", { id: "T-seeded", subject: "Blocked" }))
        expect(createBlocked).toEqual({ error: "task_lock_unavailable", retryable: true })
        expect(updateBlocked).toEqual({ error: "task_lock_unavailable", retryable: true })
      } finally {
        holder.release()
      }
    } finally {
      if (originalWaitTimeout === undefined) delete process.env.OMO_TASK_LOCK_WAIT_TIMEOUT_MS
      else process.env.OMO_TASK_LOCK_WAIT_TIMEOUT_MS = originalWaitTimeout
    }
  })

  test("persists concurrent V2 task_create and task_update calls through the shared lock", async () => {
    //#given
    const storage = join(tempDirectory("omo-v2-task-concurrent-"), "tasks")
    const { host } = await setupTools(storage)
    const seedId = "T-seeded-task"
    const seeded = {
      id: seedId,
      subject: "Seeded",
      description: "",
      status: "pending",
      blocks: [],
      blockedBy: [],
      threadID: TEST_SESSION_ID,
    }
    await Bun.write(join(storage, `${seedId}.json`), JSON.stringify(seeded))

    //#when
    const results = await Promise.all([
      ...Array.from({ length: 4 }, (_, index) => run(host, "task_create", { subject: `Concurrent ${index}` })),
      ...Array.from({ length: 4 }, (_, index) => run(host, "task_update", { id: seedId, description: `Update ${index}` })),
    ])

    //#then
    const parsed = results.map((result) => JSON.parse(result))
    expect(parsed.filter((result) => result.error !== undefined)).toEqual([])
    expect(parsed.slice(4).every((result) => result.task.id === seedId)).toBe(true)
    expect(new Set(parsed.slice(0, 4).map((result) => result.task.id)).size).toBe(4)
  })

  test("uses the configured task_list_id under the OpenCode config directory", async () => {
    //#given
    const root = tempDirectory("omo-v2-task-list-id-")
    const configDir = join(root, "config")
    const projectDir = join(root, "project")
    mkdirSync(projectDir, { recursive: true })
    const originalConfigDir = process.env.OPENCODE_CONFIG_DIR
    const originalUltraworkId = process.env.ULTRAWORK_TASK_LIST_ID
    const originalClaudeId = process.env.CLAUDE_CODE_TASK_LIST_ID
    process.env.OPENCODE_CONFIG_DIR = configDir
    delete process.env.ULTRAWORK_TASK_LIST_ID
    delete process.env.CLAUDE_CODE_TASK_LIST_ID

    try {
      const host = createToolHookTestHost()
      const config = {
        experimental: { task_system: true },
        sisyphus: { tasks: { task_list_id: "Sprint List 7" } },
      } as OhMyOpenCodeConfig
      writeProjectConfig(projectDir, config)
      const cleanup = await registerTaskTools(
        { location: { directory: projectDir }, tool: host.tool } as Pick<Plugin.Context, "location" | "tool">,
        config,
      )
      onTestFinished(async () => {
        await cleanup?.()
      })

      //#when
      const created = JSON.parse(await run(host, "task_create", { subject: "List ID task" }))

      //#then
      const taskPath = join(configDir, "tasks", "Sprint-List-7", `${created.task.id}.json`)
      expect(existsSync(taskPath)).toBe(true)
      expect(JSON.parse(readFileSync(taskPath, "utf8"))).toMatchObject({ threadID: TEST_SESSION_ID })
    } finally {
      if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = originalConfigDir
      if (originalUltraworkId === undefined) delete process.env.ULTRAWORK_TASK_LIST_ID
      else process.env.ULTRAWORK_TASK_LIST_ID = originalUltraworkId
      if (originalClaudeId === undefined) delete process.env.CLAUDE_CODE_TASK_LIST_ID
      else process.env.CLAUDE_CODE_TASK_LIST_ID = originalClaudeId
    }
  })
})

function createContext(directory: string) {
  const host = createToolHookTestHost()
  return { location: { directory }, tool: host.tool } as Pick<Plugin.Context, "location" | "tool">
}

describe("OpenCode 2 preview task tool server wiring", () => {
  test("does not register task tools when the preview is off", async () => {
    //#given
    const directory = tempDirectory("omo-v2-task-preview-off-")
    const storage = join(directory, "tasks")
    writeProjectConfig(directory, {
      experimental: { task_system: true },
      sisyphus: { tasks: { storage_path: storage } },
    })
    const { context, tools } = serverHost(directory, false)

    //#when
    const cleanup = await opencodeV2Server.setup(context)

    //#then
    expect(cleanup).toBeUndefined()
    expect(snapshotToolNames(tools)).toEqual([])
    expect(tools.registeredTransforms()).toBe(0)
  })

  test("requires experimental.task_system and a valid config before registering task tools", async () => {
    //#given
    const disabledDir = tempDirectory("omo-v2-task-gate-off-")
    writeProjectConfig(disabledDir, {})
    const disabledHost = serverHost(disabledDir)
    const disabledCleanup = await opencodeV2Server.setup(disabledHost.context)

    //#when
    try {
      //#then
      expect(taskToolNames(disabledHost.tools)).toEqual([])
      expect(disabledHost.tools.registeredTransforms()).toBeGreaterThan(0)
    } finally {
      await disabledCleanup?.()
    }
    expect(disabledHost.tools.registeredTransforms()).toBe(0)

    const invalidDir = tempDirectory("omo-v2-task-gate-invalid-")
    writeProjectConfig(invalidDir, { experimental: { task_system: true }, disabled_tools: "grep" })
    const invalidHost = serverHost(invalidDir)
    const invalidCleanup = await opencodeV2Server.setup(invalidHost.context)
    try {
      //#when / then
      expect(snapshotToolNames(invalidHost.tools)).toEqual([])
      expect(invalidHost.tools.registeredTransforms()).toBe(0)
    } finally {
      await invalidCleanup?.()
    }
  })

  test("registers task tools end-to-end and removes them on cleanup", async () => {
    //#given
    const directory = tempDirectory("omo-v2-task-server-")
    const storage = join(directory, "tasks")
    writeProjectConfig(directory, {
      experimental: { task_system: true },
      sisyphus: { tasks: { storage_path: storage } },
    })
    const { context, tools } = serverHost(directory)

    //#when
    const cleanup = await opencodeV2Server.setup(context)
    try {
      //#then
      expect(taskToolNames(tools)).toEqual([...TASK_TOOL_NAMES].sort())
      const created = JSON.parse(await run(tools, "task_create", { subject: "Server task" }))
      expect(existsSync(join(storage, `${created.task.id}.json`))).toBe(true)
    } finally {
      await cleanup?.()
    }
    expect(snapshotToolNames(tools)).toEqual([])
    expect(tools.registeredTransforms()).toBe(0)
  })
})
