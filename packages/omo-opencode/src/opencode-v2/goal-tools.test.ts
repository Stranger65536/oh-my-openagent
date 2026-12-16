import { describe, expect, onTestFinished, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { InvalidObjectiveError } from "../hooks/goal/validation"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

const goalToolNames = ["create_goal", "update_goal", "get_goal"]
const defaultConfig = { "[opencode]": { goal: { enabled: true } } }

function project(options: {
  config?: unknown
  experimentalV2?: boolean
  workspaceID?: string
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-goal-tools-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? defaultConfig))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const tools = createToolHookTestHost()
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.experimentalV2 ?? true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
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
  return { directory, tools, context }
}

function toolContext(sessionID?: string): ToolContext {
  return {
    sessionID: sessionID as ToolContext["sessionID"],
    signal: new AbortController().signal,
  } as ToolContext
}

function contentText(result: unknown): string {
  const content = (result as { content?: unknown }).content
  return typeof content === "string" ? content : JSON.stringify(content)
}

async function mounted(options: Parameters<typeof project>[0] = {}) {
  const fixture = project(options)
  let cleanup = await opencodeV2Server.setup(fixture.context)
  onTestFinished(async () => {
    const current = cleanup
    cleanup = undefined
    await current?.()
  })
  const goalTools = () => [...fixture.tools.snapshot().entries()].filter(([name]) => goalToolNames.includes(name))
  const tool = (name: string) => fixture.tools.snapshot().get(name)!
  const run = async (name: string, input: Record<string, unknown>, sessionID?: string) => {
    const definition = tool(name)
    const schema = definition.input as z.ZodType
    const result = await definition.execute(schema.parse(input), toolContext(sessionID))
    return { definition, result, content: contentText(result) }
  }
  return {
    ...fixture,
    cleanup: async () => {
      const current = cleanup
      cleanup = undefined
      await current?.()
    },
    goalTools,
    tool,
    run,
  }
}

describe("OpenCode 2 preview goal tools", () => {
  test("#when the preview loads with goal.enabled #then it adds the V1 goal tools through the public tool transform", async () => {
    const host = await mounted()

    expect(host.goalTools().map(([name]) => name)).toEqual(goalToolNames)
    expect(host.tools.registeredTransforms()).toBeGreaterThan(0)
    const createSchema = z.toJSONSchema(host.tool("create_goal").input as z.ZodType)
    expect(createSchema.required).toEqual(["objective"])
    expect(Object.keys(createSchema.properties ?? {}).sort()).toEqual(["objective", "session_id"])
    const updateSchema = z.toJSONSchema(host.tool("update_goal").input as z.ZodType)
    expect(Object.keys(updateSchema.properties ?? {}).sort()).toEqual(["objective", "session_id", "status"])
    expect((updateSchema.properties?.status as { enum?: string[] }).enum).toEqual(["active", "paused", "complete"])
    const getSchema = z.toJSONSchema(host.tool("get_goal").input as z.ZodType)
    expect(Object.keys(getSchema.properties ?? {})).toEqual(["session_id"])
    for (const name of goalToolNames) {
      expect(host.tool(name).options?.codemode).toBe(false)
    }
  })

  test.each([
    { label: "preview off", experimentalV2: false, config: defaultConfig, active: [] },
    { label: "goal enabled", config: defaultConfig, active: goalToolNames },
    { label: "goal disabled", config: { "[opencode]": { goal: { enabled: false } } }, active: [] },
    { label: "goal absent", config: { "[opencode]": {} }, active: [] },
    { label: "invalid config", config: { "[opencode]": { goal: { enabled: true }, disabled_tools: "get_goal" } }, active: [] },
    {
      label: "some tools disabled",
      config: { "[opencode]": { goal: { enabled: true }, disabled_tools: ["update_goal", "get_goal"] } },
      active: ["create_goal"],
    },
    {
      label: "all tools disabled",
      config: { "[opencode]": { goal: { enabled: true }, disabled_tools: goalToolNames } },
      active: [],
    },
    { label: "non-local workspace", workspaceID: "wrk_fixture", config: defaultConfig, active: [] },
  ])("registers only permitted goal tools and removes them on cleanup: $label", async ({ label, ...options }) => {
    const host = await mounted(options)

    expect(host.goalTools().map(([name]) => name), label).toEqual(options.active ?? [])
    await host.cleanup()
    expect(host.goalTools()).toEqual([])
  })

  test("#given current and explicit sessions #when goals are created and read #then store files and TUI mirrors stay isolated", async () => {
    const host = await mounted()

    const absent = await host.run("get_goal", {}, "session-a")
    expect(JSON.parse(absent.content)).toEqual({ goal: null })

    const createdA = await host.run("create_goal", { objective: "  Ship session A  " }, "session-a")
    const parsedA = JSON.parse(createdA.content)
    expect(parsedA.goal).toMatchObject({
      sessionID: "session-a",
      objective: "Ship session A",
      status: "active",
      tokensUsed: 0,
      timeUsedSeconds: 0,
    })
    const storeA = JSON.parse(readFileSync(join(host.directory, ".omo", "goal", "session-a.json"), "utf8"))
    expect(storeA).toMatchObject({ version: 1, goal: { sessionID: "session-a", objective: "Ship session A", status: "active" } })
    const mirrorA = JSON.parse(readFileSync(join(host.directory, ".omo", "ulw-loop", "session-a", "goals.json"), "utf8"))
    expect(mirrorA).toMatchObject({
      version: 1,
      activeGoalId: storeA.goal.id,
      goals: [{ id: storeA.goal.id, title: "Ship session A", status: "in_progress", successCriteria: [] }],
    })

    const createdB = await host.run("create_goal", { objective: "Ship session B", session_id: "session-b" }, "session-a")
    expect(JSON.parse(createdB.content).goal).toMatchObject({ sessionID: "session-b", objective: "Ship session B" })
    expect(JSON.parse((await host.run("get_goal", {}, "session-a")).content).goal.objective).toBe("Ship session A")
    expect(JSON.parse((await host.run("get_goal", { session_id: "session-b" }, "session-a")).content).goal.objective)
      .toBe("Ship session B")
    expect(readFileSync(join(host.directory, ".omo", "ulw-loop", "session-b", "goals.json"), "utf8"))
      .toContain("Ship session B")

    await host.run("update_goal", { objective: "Ship B v2", status: "paused" }, "session-b")
    expect(JSON.parse((await host.run("get_goal", {}, "session-a")).content).goal.objective).toBe("Ship session A")
    expect(JSON.parse((await host.run("get_goal", {}, "session-b")).content).goal)
      .toMatchObject({ objective: "Ship B v2", status: "paused" })
  })

  test("#when update_goal changes status or objective #then V1 transitions and ordering are preserved", async () => {
    const host = await mounted()
    const created = await host.run("create_goal", { objective: "First objective" }, "session-a")
    const initialId = JSON.parse(readFileSync(join(host.directory, ".omo", "goal", "session-a.json"), "utf8")).goal.id

    expect(JSON.parse((await host.run("update_goal", { status: "paused" }, "session-a")).content).goal.status).toBe("paused")
    expect(JSON.parse((await host.run("update_goal", { status: "active" }, "session-a")).content).goal.status).toBe("active")
    const completed = await host.run("update_goal", { status: "complete" }, "session-a")
    expect(JSON.parse(completed.content).goal.status).toBe("complete")
    const completedStore = JSON.parse(readFileSync(join(host.directory, ".omo", "goal", "session-a.json"), "utf8"))
    expect(completedStore.goal.completedAt).toBeGreaterThan(0)
    expect(JSON.parse(readFileSync(join(host.directory, ".omo", "ulw-loop", "session-a", "goals.json"), "utf8")))
      .toMatchObject({ activeGoalId: completedStore.goal.id, goals: [{ status: "complete" }] })

    const replaced = await host.run("update_goal", { objective: "Second objective", status: "paused" }, "session-a")
    const replacedStore = JSON.parse(readFileSync(join(host.directory, ".omo", "goal", "session-a.json"), "utf8"))
    expect(JSON.parse(replaced.content).goal).toMatchObject({ objective: "Second objective", status: "paused" })
    expect(replacedStore.goal.id).not.toBe(initialId)
    expect(JSON.parse(readFileSync(join(host.directory, ".omo", "ulw-loop", "session-a", "goals.json"), "utf8")))
      .toMatchObject({
        activeGoalId: replacedStore.goal.id,
        goals: [{ id: replacedStore.goal.id, title: "Second objective", status: "in_progress" }],
      })
    expect(JSON.parse(created.content).goal).toMatchObject({ objective: "First objective", status: "active" })

    const missing = await host.run("update_goal", { status: "complete" }, "missing-session")
    expect(JSON.parse(missing.content)).toEqual({ goal: null })
    expect(existsSync(join(host.directory, ".omo", "goal", "missing-session.json"))).toBe(false)
  })

  test("#when an objective violates V1 validation #then the tool rejects without changing state", async () => {
    const host = await mounted()

    for (const objective of ["   ", "x".repeat(2001)]) {
      await expect(host.run("create_goal", { objective }, "session-a")).rejects.toBeInstanceOf(InvalidObjectiveError)
    }
    expect(existsSync(join(host.directory, ".omo", "goal", "session-a.json"))).toBe(false)
    expect(existsSync(join(host.directory, ".omo", "ulw-loop", "session-a", "goals.json"))).toBe(false)

    await host.run("create_goal", { objective: "Keep me" }, "session-a")
    await expect(host.run("update_goal", { objective: "x".repeat(2001) }, "session-a"))
      .rejects.toThrow("Objective exceeds maximum length of 2000 characters")
    expect(JSON.parse((await host.run("get_goal", {}, "session-a")).content).goal.objective).toBe("Keep me")

    const boundary = await host.run("create_goal", { objective: "y".repeat(2000) }, "session-boundary")
    expect(JSON.parse(boundary.content).goal.objective).toHaveLength(2000)
  })

  test("#given a traversal session_id #when a goal tool is invoked #then the schema and executor reject it without writing outside the project", async () => {
    const host = await mounted()
    const outside = join(host.directory, "..", "goal-escape")
    for (const name of goalToolNames) {
      const definition = host.tool(name)
      const input = name === "create_goal" ? { objective: "Escape", session_id: "../goal-escape" } : { session_id: "../goal-escape" }
      expect(() => (definition.input as z.ZodType).parse(input)).toThrow()
      const direct = await definition.execute(
        (name === "create_goal" ? { objective: "Escape", session_id: "../goal-escape" } : { session_id: "../goal-escape" }) as never,
        toolContext("session-a"),
      )
      expect(contentText(direct)).toBe("Error: invalid session_id")
    }
    expect(existsSync(outside)).toBe(false)
    expect(existsSync(join(host.directory, ".omo", "goal"))).toBe(false)
    expect(existsSync(join(host.directory, ".omo", "ulw-loop"))).toBe(false)
  })

  test("#given no explicit or calling session #when a goal tool runs #then it returns the V1 no-session error", async () => {
    const host = await mounted()
    const context = {} as ToolContext

    for (const [name, input] of [
      ["create_goal", { objective: "Ship" }],
      ["update_goal", { status: "paused" }],
      ["get_goal", {}],
    ] as const) {
      const definition = host.tool(name)
      const result = await definition.execute((definition.input as z.ZodType).parse(input), context)
      expect(contentText(result)).toBe("Error: no session_id available")
    }
    expect(existsSync(join(host.directory, ".omo", "goal"))).toBe(false)
  })
})
