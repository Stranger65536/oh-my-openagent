import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Info } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { LOW_PRIORITY_TOOL_ORDER, trimToolsToCap } from "../plugin/tool-registry-trimming"
import { registerMaxToolsTrimming } from "./max-tools-trimming"
import { OMO_V2_PLUGIN_TOOL_NAMES, normalizeMaxTools, selectToolIdsToRemove } from "./max-tools-trimming-policy"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type ToolCtx = Pick<Plugin.Context, "location" | "tool">

const NATIVE_TOOL_NAMES = [
  "edit",
  "glob",
  "grep",
  "patch",
  "question",
  "read",
  "shell",
  "skill",
  "subagent",
  "task",
  "webfetch",
  "websearch",
  "write",
] as const

const EXPECTED_REMOVED_LOW_PRIORITY = [
  "session_list",
  "session_read",
  "session_search",
  "session_info",
  "interactive_bash",
  "look_at",
  "task_create",
  "task_get",
  "task_list",
  "task_update",
  "skill_mcp",
] as const

const EXPECTED_REMAINING_SORTED = [
  "create_goal",
  "get_goal",
  "monitor_list",
  "monitor_output",
  "monitor_start",
  "monitor_stop",
  "team_approve_shutdown",
  "team_create",
  "team_delete",
  "team_list",
  "team_reject_shutdown",
  "team_send_message",
  "team_shutdown_request",
  "team_status",
  "team_task_create",
  "team_task_get",
  "team_task_list",
  "team_task_update",
  "update_goal",
] as const

function fakeTool(name: string): Info {
  return unsafeTestValue<Info>({
    name,
    description: `fixture ${name}`,
    input: { type: "object" },
    options: { codemode: false },
    execute: async () => ({ content: name }),
  })
}

function config(experimental: unknown = {}): OhMyOpenCodeConfig {
  return unsafeTestValue<OhMyOpenCodeConfig>({ experimental })
}

function toolContext(host: ReturnType<typeof createToolHookTestHost>, workspaceID?: string): ToolCtx {
  return unsafeTestValue<ToolCtx>({
    location: { directory: "/workspace", ...(workspaceID ? { workspaceID } : {}) },
    tool: host.tool,
  })
}

async function registerTools(host: ReturnType<typeof createToolHookTestHost>, names: readonly string[]) {
  for (const name of names) {
    await host.tool.transform((editor) => {
      editor.add(fakeTool(name))
    })
  }
}

function pluginNamesFrom(host: ReturnType<typeof createToolHookTestHost>): string[] {
  return [...host.snapshot().keys()].filter((name) => OMO_V2_PLUGIN_TOOL_NAMES.has(name)).sort()
}

function tempProject(opencodeConfig: unknown) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-max-tools-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": opencodeConfig }))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return directory
}

function serverHost(
  directory: string,
  options: {
    preview?: boolean
    workspaceID?: string
    nativeTools?: Info[]
    transform?: Plugin.Context["tool"]["transform"]
  } = {},
) {
  const tools = createToolHookTestHost(options.nativeTools ?? [])
  const tool = options.transform ? { ...tools.tool, transform: options.transform } : tools.tool
  const context = unsafeTestValue<Plugin.Context>({
    app: { version: "2.5.1" },
    options: options.preview === false ? { experimentalV2: false } : { experimentalV2: true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool,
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
  })
  return { context, tools }
}

describe("OpenCode 2 preview max_tools trimming policy", () => {
  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2", null, undefined])(
    "#given invalid max_tools %p #when normalized #then it is rejected",
    (value) => {
      expect(normalizeMaxTools(value)).toBeUndefined()
    },
  )

  test.each([1, 10, 27, 1000])("#given positive integer max_tools %p #when normalized #then it is kept", (value) => {
    expect(normalizeMaxTools(value)).toBe(value)
  })

  test("#given max_tools at or above the plugin tool count #when selecting removals #then nothing is removed", () => {
    const tools = [...NATIVE_TOOL_NAMES, ...OMO_V2_PLUGIN_TOOL_NAMES].map((name) => ({ id: name, name }))
    expect(selectToolIdsToRemove(tools, OMO_V2_PLUGIN_TOOL_NAMES.size)).toEqual([])
    expect(selectToolIdsToRemove(tools, OMO_V2_PLUGIN_TOOL_NAMES.size + 10)).toEqual([])
  })

  test("#given a cap below the plugin tool count #when selecting removals #then V1 low-priority order runs before remaining sorted tools", () => {
    const tools = [...NATIVE_TOOL_NAMES, ...OMO_V2_PLUGIN_TOOL_NAMES].map((name) => ({ id: name, name }))

    const cap17Removed = selectToolIdsToRemove(tools, 17)
    expect(cap17Removed).toEqual([...EXPECTED_REMOVED_LOW_PRIORITY, "create_goal", "get_goal"])

    const cap10Removed = selectToolIdsToRemove(tools, 10)
    expect(cap10Removed).toEqual([...EXPECTED_REMOVED_LOW_PRIORITY, ...EXPECTED_REMAINING_SORTED.slice(0, 9)])
    expect(new Set([...OMO_V2_PLUGIN_TOOL_NAMES].filter((name) => !cap10Removed.includes(name)))).toEqual(
      new Set(EXPECTED_REMAINING_SORTED.slice(9)),
    )
  })

  test("#given the full V1 priority list #when selecting removals #then removal order matches the V1 priority list then alphabetical", () => {
    const toolNames = [...LOW_PRIORITY_TOOL_ORDER, "zeta", "alpha"]
    const pluginNames = new Set(toolNames)
    const tools = toolNames.map((name) => ({ id: `id:${name}`, name })).reverse()

    expect(selectToolIdsToRemove(tools, 1, pluginNames)).toEqual([
      ...LOW_PRIORITY_TOOL_ORDER.map((name) => `id:${name}`),
      "id:alpha",
    ])
  })

  test.each([1, 5, 10, 17, 26, 27, 30])(
    "#given visible native and plugin tools #when capped at %p #then results match V1 trimToolsToCap and preserve native tools",
    (maxTools) => {
      const tools = [...NATIVE_TOOL_NAMES, ...OMO_V2_PLUGIN_TOOL_NAMES].map((name) => ({ id: name, name }))
      const removedIds = selectToolIdsToRemove(tools, maxTools)
      const remainingNames = tools.map(({ name }) => name).filter((name) => !removedIds.includes(name))
      const v1Tools = unsafeTestValue<Parameters<typeof trimToolsToCap>[0]>(
        Object.fromEntries([...OMO_V2_PLUGIN_TOOL_NAMES].map((name) => [name, fakeTool(name)])),
      )
      trimToolsToCap(v1Tools, maxTools)

      expect(remainingNames.filter((name) => OMO_V2_PLUGIN_TOOL_NAMES.has(name)).sort()).toEqual(
        Object.keys(v1Tools).sort(),
      )
      for (const native of NATIVE_TOOL_NAMES) expect(remainingNames).toContain(native)
    },
  )

  test("#given tools with different registry ids #when selecting removals #then removal uses ids and leaves non-plugin tools", () => {
    const tools = [
      { id: "host:glob", name: "glob" },
      { id: "omo:session_list", name: "session_list" },
      { id: "host:read", name: "read" },
      { id: "omo:look_at", name: "look_at" },
      { id: "omo:create_goal", name: "create_goal" },
    ]

    expect(selectToolIdsToRemove(tools, 1)).toEqual(["omo:session_list", "omo:look_at"])
  })

  test("#given colliding non-OmO and OmO tool names #when selecting removals #then matching is name-based and stops at the cap", () => {
    const tools = [
      { id: "third_party:look_at", name: "look_at" },
      { id: "omo:look_at", name: "look_at" },
      { id: "omo:session_list", name: "session_list" },
    ]

    expect(selectToolIdsToRemove(tools, 1)).toEqual(["omo:session_list", "third_party:look_at"])
    expect(selectToolIdsToRemove(tools, 2)).toEqual(["omo:session_list"])
  })

  test("#given different input orderings #when selecting removals #then the result is deterministic", () => {
    const names = [...NATIVE_TOOL_NAMES, ...OMO_V2_PLUGIN_TOOL_NAMES]
    const forward = names.map((name) => ({ id: name, name }))
    const reversed = [...forward].reverse()

    expect(selectToolIdsToRemove(reversed, 10)).toEqual(selectToolIdsToRemove(forward, 10))
  })
})

describe("OpenCode 2 preview max_tools trimming registration", () => {
  test("#given native and plugin tools with max_tools below plugin count #when registered #then native tools stay and plugins trim deterministically", async () => {
    const host = createToolHookTestHost(NATIVE_TOOL_NAMES.map(fakeTool))
    await registerTools(host, [...OMO_V2_PLUGIN_TOOL_NAMES])
    const cleanup = await registerMaxToolsTrimming(toolContext(host), config({ max_tools: 10 }))
    onTestFinished(() => cleanup?.())

    const first = host.snapshot()
    const second = host.snapshot()
    expect(first.get("session_list")).toBeUndefined()
    expect(first.get("look_at")).toBeUndefined()
    expect(first.get("create_goal")).toBeUndefined()
    expect(first.get("team_approve_shutdown")).toBeUndefined()
    for (const name of EXPECTED_REMAINING_SORTED.slice(9)) expect(first.has(name)).toBe(true)
    for (const name of NATIVE_TOOL_NAMES) expect(first.has(name)).toBe(true)
    expect(pluginNamesFrom(host)).toEqual([...EXPECTED_REMAINING_SORTED.slice(9)])
    expect([...second.keys()].sort()).toEqual([...first.keys()].sort())
  })

  test("#given max_tools at or above the plugin count #when registered #then all tools remain", async () => {
    const host = createToolHookTestHost(NATIVE_TOOL_NAMES.map(fakeTool))
    await registerTools(host, [...OMO_V2_PLUGIN_TOOL_NAMES])
    const cleanup = await registerMaxToolsTrimming(
      toolContext(host),
      config({ max_tools: OMO_V2_PLUGIN_TOOL_NAMES.size }),
    )
    onTestFinished(() => cleanup?.())

    expect(pluginNamesFrom(host)).toEqual([...OMO_V2_PLUGIN_TOOL_NAMES].sort())
    for (const name of NATIVE_TOOL_NAMES) expect(host.snapshot().has(name)).toBe(true)
  })

  test("#given disabled tools are absent #when max_tools applies #then the cap counts only remaining plugin tools", async () => {
    const disabled = ["update_goal", "team_status"] as const
    const present = [...OMO_V2_PLUGIN_TOOL_NAMES].filter((name) => !(disabled as readonly string[]).includes(name))
    const host = createToolHookTestHost(NATIVE_TOOL_NAMES.map(fakeTool))
    await registerTools(host, present)
    const cleanup = await registerMaxToolsTrimming(toolContext(host), config({ max_tools: 10 }))
    onTestFinished(() => cleanup?.())

    const names = pluginNamesFrom(host)
    expect(names).toHaveLength(10)
    for (const name of disabled) expect(host.snapshot().has(name)).toBe(false)
    expect(names).toEqual([
      "team_create",
      "team_delete",
      "team_list",
      "team_reject_shutdown",
      "team_send_message",
      "team_shutdown_request",
      "team_task_create",
      "team_task_get",
      "team_task_list",
      "team_task_update",
    ])
  })

  test("#given a plugin tool whose id differs from its name #when trimming #then remove is called with the editor id", async () => {
    const visible = [
      { id: "native:glob", name: "glob" },
      { id: "omo:session_list", name: "session_list" },
      { id: "omo:look_at", name: "look_at" },
      { id: "omo:create_goal", name: "create_goal" },
    ]
    const removed: string[] = []
    const ctx = unsafeTestValue<ToolCtx>({
      location: { directory: "/workspace" },
      tool: {
        async transform(callback: (editor: unknown) => void) {
          callback({
            list: () => visible,
            get: (id: string) => visible.find((tool) => tool.id === id),
            namespace: () => {},
            add: () => {},
            update: () => {},
            remove: (id: string) => removed.push(id),
          })
          return { async dispose() {} }
        },
      },
    })

    const cleanup = await registerMaxToolsTrimming(ctx, config({ max_tools: 1 }))

    expect(removed).toEqual(["omo:session_list", "omo:look_at"])
    await cleanup?.()
  })

  test.each([
    { label: "missing config", value: undefined, experimental: undefined },
    { label: "missing max_tools", value: config({}), experimental: undefined },
    { label: "zero", value: config({ max_tools: 0 }), experimental: 0 },
    { label: "negative", value: config({ max_tools: -3 }), experimental: -3 },
    { label: "fraction", value: config({ max_tools: 1.5 }), experimental: 1.5 },
    { label: "NaN", value: config({ max_tools: Number.NaN }), experimental: Number.NaN },
    { label: "string", value: config({ max_tools: "3" }), experimental: "3" },
    { label: "non-local workspace", value: config({ max_tools: 1 }), experimental: 1, workspaceID: "wrk_fixture" },
  ])(
    "#given $label #when registered #then no transform is registered and tools stay untouched",
    async ({ value, workspaceID }) => {
      const host = createToolHookTestHost(NATIVE_TOOL_NAMES.map(fakeTool))
      await registerTools(host, [...OMO_V2_PLUGIN_TOOL_NAMES])

      const cleanup = await registerMaxToolsTrimming(toolContext(host, workspaceID), value)

      expect(cleanup).toBeUndefined()
      expect(host.registeredTransforms()).toBe([...OMO_V2_PLUGIN_TOOL_NAMES].length)
      expect(pluginNamesFrom(host)).toEqual([...OMO_V2_PLUGIN_TOOL_NAMES].sort())
    },
  )

  test("#given cleanup runs #when invoked twice #then trimming is removed and disposal errors aggregate", async () => {
    const host = createToolHookTestHost(NATIVE_TOOL_NAMES.map(fakeTool))
    const pluginTools = ["session_list", "session_read", "session_search", "session_info"] as const
    await registerTools(host, pluginTools)
    const cleanup = await registerMaxToolsTrimming(toolContext(host), config({ max_tools: 2 }))
    expect(pluginNamesFrom(host)).toEqual(["session_info", "session_search"])

    await cleanup?.()
    const second = cleanup?.()
    expect(await second).toBeUndefined()
    expect(pluginNamesFrom(host)).toEqual([...pluginTools].sort())
    expect(host.registeredTransforms()).toBe(pluginTools.length)

    let disposeCalls = 0
    const failingCtx = unsafeTestValue<ToolCtx>({
      location: { directory: "/workspace" },
      tool: {
        async transform() {
          return {
            async dispose() {
              disposeCalls += 1
              throw new Error("dispose boom")
            },
          }
        },
      },
    })
    const failingCleanup = await registerMaxToolsTrimming(failingCtx, config({ max_tools: 1 }))
    await expect(failingCleanup?.()).rejects.toBeInstanceOf(AggregateError)
    expect(disposeCalls).toBe(1)
    expect(await failingCleanup?.()).toBeUndefined()
    expect(disposeCalls).toBe(1)
  })

  test("#given transform registration throws #when registered #then registration rejects", async () => {
    const ctx = unsafeTestValue<ToolCtx>({
      location: { directory: "/workspace" },
      tool: {
        async transform() {
          throw new Error("transform boom")
        },
      },
    })

    await expect(registerMaxToolsTrimming(ctx, config({ max_tools: 1 }))).rejects.toThrow("transform boom")
  })
})

describe("OpenCode 2 preview max_tools server wiring", () => {
  test("#given preview off or unset #when setup runs #then max_tools never registers a transform", async () => {
    const directory = tempProject({ experimental: { max_tools: 1 } })
    for (const preview of [false, undefined]) {
      const host = serverHost(directory, {
        ...(preview === false ? { preview: false } : {}),
        nativeTools: NATIVE_TOOL_NAMES.map(fakeTool),
      })
      const context =
        preview === undefined ? unsafeTestValue<Plugin.Context>({ ...host.context, options: {} }) : host.context
      const cleanup = await opencodeV2Server.setup(context)
      expect(cleanup).toBeUndefined()
      expect(host.tools.registeredTransforms()).toBe(0)
      expect([...host.tools.snapshot().keys()].sort()).toEqual([...NATIVE_TOOL_NAMES].sort())
    }
  })

  test("#given invalid max_tools config #when setup runs #then stock tools stay untouched", async () => {
    const directory = tempProject({ experimental: { max_tools: 0 } })
    const host = serverHost(directory, { nativeTools: NATIVE_TOOL_NAMES.map(fakeTool) })
    const cleanup = await opencodeV2Server.setup(host.context)
    onTestFinished(async () => {
      await cleanup?.()
    })

    expect(host.tools.registeredTransforms()).toBe(0)
    expect([...host.tools.snapshot().keys()].sort()).toEqual([...NATIVE_TOOL_NAMES].sort())
  })

  test("#given non-local workspace #when setup runs #then stock tools stay untouched", async () => {
    const directory = tempProject({ experimental: { max_tools: 1 } })
    const host = serverHost(directory, {
      workspaceID: "wrk_fixture",
      nativeTools: NATIVE_TOOL_NAMES.map(fakeTool),
    })
    const cleanup = await opencodeV2Server.setup(host.context)
    onTestFinished(async () => {
      await cleanup?.()
    })

    expect(host.tools.registeredTransforms()).toBe(0)
    expect([...host.tools.snapshot().keys()].sort()).toEqual([...NATIVE_TOOL_NAMES].sort())
  })

  test("#given disabled tools and max_tools #when setup runs #then trimming sees tools registered earlier and removes disabled tools from the count", async () => {
    const directory = tempProject({
      experimental: { max_tools: 1 },
      disabled_tools: ["session_list", "session_read", "interactive_bash"],
    })
    const host = serverHost(directory, { nativeTools: NATIVE_TOOL_NAMES.map(fakeTool) })
    const cleanup = await opencodeV2Server.setup(host.context)

    expect(pluginNamesFrom(host.tools)).toEqual(["skill_mcp"])
    for (const name of NATIVE_TOOL_NAMES) expect(host.tools.snapshot().has(name)).toBe(true)
    expect(host.tools.registeredTransforms()).toBeGreaterThan(0)

    await cleanup?.()
    expect(host.tools.registeredTransforms()).toBe(0)
    expect([...host.tools.snapshot().keys()].sort()).toEqual([...NATIVE_TOOL_NAMES].sort())
  })

  test("#given the max_tools transform registration fails #when setup runs #then earlier registrations roll back", async () => {
    const directory = tempProject({ experimental: { max_tools: 1 } })
    const probe = serverHost(directory)
    const probeCleanup = await opencodeV2Server.setup(probe.context)
    const expectedTransforms = probe.tools.registeredTransforms()
    await probeCleanup?.()
    expect(expectedTransforms).toBeGreaterThan(0)

    const failure = new Error("max_tools transform failed")
    let calls = 0
    const host = serverHost(directory, {
      nativeTools: NATIVE_TOOL_NAMES.map(fakeTool),
      transform: async (callback) => {
        calls += 1
        if (calls === expectedTransforms) throw failure
        return host.tools.tool.transform(callback)
      },
    })

    await expect(opencodeV2Server.setup(host.context)).rejects.toBe(failure)
    expect(calls).toBe(expectedTransforms)
    expect(host.tools.registeredTransforms()).toBe(0)
    expect(host.tools.registered("execute.before")).toBe(0)
    expect(host.tools.registered("execute.after")).toBe(0)
    expect([...host.tools.snapshot().keys()].sort()).toEqual([...NATIVE_TOOL_NAMES].sort())
  })
})
