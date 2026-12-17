import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { Agent } from "@opencode/plugin"
import { CallID, type Info, type ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { REPLACEMENT_MESSAGE } from "../hooks/tasks-todowrite-disabler/constants"
import { TODOWRITE_DESCRIPTION } from "../hooks/todo-description-override/description"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"
import { registerTodoToolPolicy } from "./todo-tool-policy"

const STOCK_TODOWRITE_DESCRIPTION = "stock todowrite description"
const STOCK_TODOREAD_DESCRIPTION = "stock todoread description"
const OTHER_DESCRIPTION = "stock read description"
let callSequence = 0

function nativeTodoTools(): Info[] {
  return [
    {
      name: "todowrite",
      description: STOCK_TODOWRITE_DESCRIPTION,
      options: { codemode: false },
      input: { type: "object" },
      execute: async () => ({ content: "Todos updated" }),
    },
    {
      name: "todoread",
      description: STOCK_TODOREAD_DESCRIPTION,
      options: { codemode: false },
      input: { type: "object" },
      execute: async () => ({ content: "Todos read" }),
    },
    {
      name: "read",
      description: OTHER_DESCRIPTION,
      options: { codemode: false },
      input: { type: "object" },
      execute: async () => ({ content: "read" }),
    },
  ]
}

function tempDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function writeProjectConfig(directory: string, opencode: unknown): void {
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": opencode }))
}

type ConfigEvent = { type: "config.updated"; location: { directory: string; workspaceID?: string } }

function createConfigEventHost() {
  type Subscriber = {
    types: readonly string[]
    queue: Array<{ event: ConfigEvent; delivered: PromiseWithResolvers<void> }>
    wake?: () => void
    closed: boolean
  }
  const subscribers = new Set<Subscriber>()
  const wake = (subscriber: Subscriber) => {
    const resolve = subscriber.wake
    subscriber.wake = undefined
    resolve?.()
  }
  return {
    event: {
      subscribe({ types = [], signal }: { types?: readonly string[]; signal?: AbortSignal }) {
        const subscriber: Subscriber = { types, queue: [], closed: false }
        subscribers.add(subscriber)
        const abort = () => {
          subscriber.closed = true
          wake(subscriber)
        }
        if (signal?.aborted) subscriber.closed = true
        else signal?.addEventListener("abort", abort, { once: true })
        return (async function* () {
          try {
            while (!subscriber.closed) {
              if (subscriber.queue.length === 0) {
                await new Promise<void>((resolve) => {
                  subscriber.wake = resolve
                  if (subscriber.closed) resolve()
                })
              }
              while (subscriber.queue.length > 0 && !subscriber.closed) {
                const item = subscriber.queue.shift()
                if (!item) break
                yield item.event
                item.delivered.resolve()
              }
            }
          } finally {
            signal?.removeEventListener("abort", abort)
            subscribers.delete(subscriber)
          }
        })()
      },
    },
    async emitAndWait(locationDirectory: string) {
      const event: ConfigEvent = { type: "config.updated", location: { directory: locationDirectory } }
      const deliveries: Promise<void>[] = []
      for (const subscriber of subscribers) {
        if (subscriber.types.length > 0 && !subscriber.types.includes("config.updated")) continue
        const delivered = Promise.withResolvers<void>()
        subscriber.queue.push({ event, delivered })
        wake(subscriber)
        deliveries.push(delivered.promise)
      }
      if (deliveries.length === 0) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all(deliveries),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`waited 2s for config.updated at ${locationDirectory}`)),
              2_000,
            )
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    },
    subscriberCount: () => subscribers.size,
  }
}

function toolEvent(tool: string): ToolHooks["execute.before"] {
  return {
    tool,
    input: {},
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID: "session-fixture" as ToolHooks["execute.before"]["sessionID"],
    messageID: "message-fixture" as ToolHooks["execute.before"]["messageID"],
    id: CallID.make(`call-${++callSequence}`),
  }
}

function fixture(
  options: {
    native?: Info[]
    workspaceID?: string
  } = {},
) {
  const directory = tempDirectory("omo-v2-todo-policy-")
  const host = createToolHookTestHost(options.native ?? nativeTodoTools())
  const events = createConfigEventHost()
  let reloads = 0
  const tool = {
    ...host.tool,
    reload: async () => {
      reloads += 1
    },
  }
  const ctx = {
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool,
    event: events.event,
  } as Pick<Plugin.Context, "location" | "tool" | "event">
  return {
    directory,
    host,
    events,
    ctx,
    reloads: () => reloads,
  }
}

function serverContext(directory: string, options: { preview?: boolean; workspaceID?: string } = {}) {
  const tools = createToolHookTestHost(nativeTodoTools())
  const events = createConfigEventHost()
  const sessions = createSessionHookTestHost()
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.preview ?? true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: { ...tools.tool, reload: async () => {} },
    session: sessions.session,
    mcp: createMcpTestHost().mcp,
    event: events.event,
    agent: {
      async transform() {
        return { async dispose() {} }
      },
      async reload() {},
    },
    model: {
      async list() {
        return { data: [] }
      },
      async default() {
        return { data: undefined }
      },
    },
  } as Plugin.Context
  return { context, tools, events }
}

describe("OpenCode 2 preview todo tool policy", () => {
  test("#when task_system is off #then todowrite description is overridden and cleanup restores stock tools", async () => {
    // given
    const { ctx, host, events } = fixture()
    const config = {} as OhMyOpenCodeConfig

    // when
    const cleanup = await registerTodoToolPolicy(ctx, config)

    // then
    expect(host.snapshot().get("todowrite")?.description).toBe(TODOWRITE_DESCRIPTION)
    expect(host.snapshot().get("todoread")?.description).toBe(STOCK_TODOREAD_DESCRIPTION)
    expect(host.snapshot().get("read")?.description).toBe(OTHER_DESCRIPTION)
    expect(events.subscriberCount()).toBe(1)
    await host.dispatch("execute.before", toolEvent("todoread"))
    await expect(cleanup?.()).resolves.toBeUndefined()
    expect(host.snapshot().get("todowrite")?.description).toBe(STOCK_TODOWRITE_DESCRIPTION)
    expect(host.snapshot().get("todoread")?.description).toBe(STOCK_TODOREAD_DESCRIPTION)
    expect(host.registeredTransforms()).toBe(0)
    expect(host.registered("execute.before")).toBe(0)
    expect(events.subscriberCount()).toBe(0)
  })

  test("#when task_system is on #then native todo tools are removed while other tools stay and TodoRead is blocked", async () => {
    // given
    const { ctx, host } = fixture()
    const config = { experimental: { task_system: true } } as OhMyOpenCodeConfig

    // when
    const cleanup = await registerTodoToolPolicy(ctx, config)

    // then
    expect(host.snapshot().has("todowrite")).toBe(false)
    expect(host.snapshot().has("todoread")).toBe(false)
    expect(host.snapshot().get("read")?.description).toBe(OTHER_DESCRIPTION)
    await expect(host.dispatch("execute.before", toolEvent("todowrite"))).resolves.toBeUndefined()
    await expect(host.dispatch("execute.before", toolEvent("TodoWrite"))).resolves.toBeUndefined()
    await expect(host.dispatch("execute.before", toolEvent("read"))).resolves.toBeUndefined()
    for (const name of ["todoread", "TodoRead", "TODOREAD"]) {
      await expect(host.dispatch("execute.before", toolEvent(name))).rejects.toThrow(REPLACEMENT_MESSAGE)
    }
    await cleanup?.()
    expect(host.snapshot().get("todowrite")?.description).toBe(STOCK_TODOWRITE_DESCRIPTION)
    expect(host.snapshot().get("todoread")?.description).toBe(STOCK_TODOREAD_DESCRIPTION)
    expect(host.registeredTransforms()).toBe(0)
    expect(host.registered("execute.before")).toBe(0)
  })

  test("#when tasks-todowrite-disabler is disabled #then task_system still hides native todos but TodoRead is not blocked", async () => {
    // given
    const { ctx, host } = fixture()
    const config = {
      experimental: { task_system: true },
      disabled_hooks: ["tasks-todowrite-disabler"],
    } as OhMyOpenCodeConfig

    // when
    const cleanup = await registerTodoToolPolicy(ctx, config)

    // then
    expect(host.snapshot().has("todowrite")).toBe(false)
    expect(host.snapshot().has("todoread")).toBe(false)
    expect(host.registered("execute.before")).toBe(1)
    await expect(host.dispatch("execute.before", toolEvent("todoread"))).resolves.toBeUndefined()
    await cleanup?.()
    expect(host.registered("execute.before")).toBe(0)
    expect(host.snapshot().has("todowrite")).toBe(true)
  })

  test("#when todo-description-override is disabled #then task_system still removes native todos and TodoRead stays blocked", async () => {
    // given
    const { ctx, host } = fixture()
    const onConfig = {
      experimental: { task_system: true },
      disabled_hooks: ["todo-description-override"],
    } as OhMyOpenCodeConfig
    const cleanupOn = await registerTodoToolPolicy(ctx, onConfig)

    // then
    expect(host.snapshot().has("todowrite")).toBe(false)
    await expect(host.dispatch("execute.before", toolEvent("todoread"))).rejects.toThrow(REPLACEMENT_MESSAGE)
    await cleanupOn?.()

    // when
    const offFixture = fixture()
    const cleanupOff = await registerTodoToolPolicy(offFixture.ctx, {
      disabled_hooks: ["todo-description-override"],
    } as OhMyOpenCodeConfig)

    // then
    expect(offFixture.host.snapshot().get("todowrite")?.description).toBe(STOCK_TODOWRITE_DESCRIPTION)
    await cleanupOff?.()
  })

  test.each([
    { label: "both hooks disabled", config: { disabled_hooks: ["tasks-todowrite-disabler", "todo-description-override"] } },
    { label: "differently cased override hook", config: { disabled_hooks: ["TODO-DESCRIPTION-OVERRIDE"] } },
  ])(
    "#when $label #then disabled_hooks match exact hook names",
    async ({ config }) => {
      // given
      const { ctx, host } = fixture()

      // when
      const cleanup = await registerTodoToolPolicy(ctx, config as OhMyOpenCodeConfig)

      // then
      if (config.disabled_hooks?.length === 2) {
        expect(cleanup).toBeDefined()
        expect(host.registeredTransforms()).toBe(1)
        expect(host.snapshot().get("todowrite")?.description).toBe(STOCK_TODOWRITE_DESCRIPTION)
        await cleanup?.()
        expect(host.registeredTransforms()).toBe(0)
        expect(host.registered("execute.before")).toBe(0)
      } else {
        expect(host.snapshot().get("todowrite")?.description).toBe(TODOWRITE_DESCRIPTION)
        await cleanup?.()
      }
    },
  )

  test("#when disabled_tools names todowrite #then the V1 description override still applies unless task_system hides it", async () => {
    // given
    const offFixture = fixture()

    // when
    const cleanupOff = await registerTodoToolPolicy(offFixture.ctx, {
      disabled_tools: ["todowrite"],
    } as OhMyOpenCodeConfig)

    // then
    expect(offFixture.host.snapshot().get("todowrite")?.description).toBe(TODOWRITE_DESCRIPTION)
    await cleanupOff?.()

    // given
    const onFixture = fixture()

    // when
    const cleanupOn = await registerTodoToolPolicy(onFixture.ctx, {
      experimental: { task_system: true },
      disabled_tools: ["todowrite", "todoread"],
    } as OhMyOpenCodeConfig)

    // then
    expect(onFixture.host.snapshot().has("todowrite")).toBe(false)
    expect(onFixture.host.snapshot().has("todoread")).toBe(false)
    await cleanupOn?.()
  })

  test("#when called for a non-local workspace or with no active policy #then no registration is left behind", async () => {
    // given
    const workspace = fixture({ workspaceID: "wrk_fixture" })

    // when / then
    expect(await registerTodoToolPolicy(workspace.ctx, {} as OhMyOpenCodeConfig)).toBeUndefined()
    expect(workspace.host.registeredTransforms()).toBe(0)
    expect(workspace.host.registered("execute.before")).toBe(0)
    expect(workspace.events.subscriberCount()).toBe(0)

    // given
    const inactive = fixture()

    // when / then
    expect(await registerTodoToolPolicy(inactive.ctx, undefined)).toBeUndefined()
    expect(inactive.host.registeredTransforms()).toBe(0)
    expect(inactive.events.subscriberCount()).toBe(0)
  })

  test("#when setup fails after the transform #then transform and event watcher roll back", async () => {
    // given
    const { ctx, host, events } = fixture()
    const failure = new Error("execute.before registration failed")
    const failingTool = {
      ...ctx.tool,
      async hook() {
        throw failure
      },
    }

    // when
    const setup = registerTodoToolPolicy({ ...ctx, tool: failingTool }, {} as OhMyOpenCodeConfig)

    // then
    await expect(setup).rejects.toBe(failure)
    expect(host.registeredTransforms()).toBe(0)
    expect(events.subscriberCount()).toBe(0)
    expect(host.snapshot().get("todowrite")?.description).toBe(STOCK_TODOWRITE_DESCRIPTION)
  })

  test("#when config.updated arrives #then the live config is re-read and the tool transform reloads", async () => {
    // given
    const { ctx, host, events, reloads } = fixture()
    const config = {} as OhMyOpenCodeConfig
    writeProjectConfig(ctx.location.directory, {})
    const cleanup = await registerTodoToolPolicy(ctx, config)
    expect(host.snapshot().get("todowrite")?.description).toBe(TODOWRITE_DESCRIPTION)

    // when
    writeProjectConfig(ctx.location.directory, { experimental: { task_system: true } })
    await events.emitAndWait(ctx.location.directory)

    // then
    expect(reloads()).toBe(1)
    expect(host.snapshot().has("todowrite")).toBe(false)
    expect(host.snapshot().has("todoread")).toBe(false)
    await expect(host.dispatch("execute.before", toolEvent("todoread"))).rejects.toThrow(REPLACEMENT_MESSAGE)
    await cleanup?.()
    expect(events.subscriberCount()).toBe(0)
  })

  test("#when config.updated enables a previously disabled TodoRead guard #then the live guard activates", async () => {
    // given
    const { ctx, host, events } = fixture()
    writeProjectConfig(ctx.location.directory, {
      experimental: { task_system: true },
      disabled_hooks: ["tasks-todowrite-disabler"],
    })
    const cleanup = await registerTodoToolPolicy(ctx, {
      experimental: { task_system: true },
      disabled_hooks: ["tasks-todowrite-disabler"],
    } as OhMyOpenCodeConfig)
    await expect(host.dispatch("execute.before", toolEvent("todoread"))).resolves.toBeUndefined()

    // when
    writeProjectConfig(ctx.location.directory, { experimental: { task_system: true } })
    await events.emitAndWait(ctx.location.directory)

    // then
    await expect(host.dispatch("execute.before", toolEvent("todoread"))).rejects.toThrow(REPLACEMENT_MESSAGE)
    await cleanup?.()
  })

  test("#when config.updated has an invalid config or another directory #then the last valid policy stays", async () => {
    // given
    const { ctx, host, events, reloads } = fixture()
    writeProjectConfig(ctx.location.directory, { experimental: { task_system: true } })
    const cleanup = await registerTodoToolPolicy(ctx, { experimental: { task_system: true } } as OhMyOpenCodeConfig)
    expect(host.snapshot().has("todowrite")).toBe(false)

    // when: another directory is ignored while the file still holds the old valid policy
    await events.emitAndWait(join(ctx.location.directory, "other-project"))
    expect(reloads()).toBe(0)
    expect(host.snapshot().has("todowrite")).toBe(false)

    // when: an invalid config keeps the last valid policy
    writeProjectConfig(ctx.location.directory, { disabled_tools: "grep" })
    await events.emitAndWait(ctx.location.directory)
    expect(reloads()).toBe(0)
    expect(host.snapshot().has("todowrite")).toBe(false)

    // when: a valid config applies
    writeProjectConfig(ctx.location.directory, {})
    await events.emitAndWait(ctx.location.directory)

    // then
    expect(reloads()).toBe(1)
    expect(host.snapshot().get("todowrite")?.description).toBe(TODOWRITE_DESCRIPTION)
    expect(host.snapshot().has("todowrite")).toBe(true)
    await expect(host.dispatch("execute.before", toolEvent("todoread"))).resolves.toBeUndefined()
    await cleanup?.()
  })
})

describe("OpenCode 2 preview todo tool policy server wiring", () => {
  test("#when preview is off #then native todo tools stay stock", async () => {
    // given
    const directory = tempDirectory("omo-v2-todo-policy-preview-off-")
    writeProjectConfig(directory, {})
    const { context, tools, events } = serverContext(directory, { preview: false })

    // when
    const cleanup = await opencodeV2Server.setup(context)

    // then
    expect(cleanup).toBeUndefined()
    expect(tools.snapshot().get("todowrite")?.description).toBe(STOCK_TODOWRITE_DESCRIPTION)
    expect(tools.snapshot().has("todoread")).toBe(true)
    expect(tools.registeredTransforms()).toBe(0)
    expect(events.subscriberCount()).toBe(0)
  })

  test("#when a valid preview config is active #then the policy applies and cleanup restores all stock tools", async () => {
    // given
    const directory = tempDirectory("omo-v2-todo-policy-server-")
    writeProjectConfig(directory, {})
    const { context, tools, events } = serverContext(directory)

    // when
    const cleanup = await opencodeV2Server.setup(context)
    try {
      // then
      expect(tools.snapshot().get("todowrite")?.description).toBe(TODOWRITE_DESCRIPTION)
      expect(tools.snapshot().get("todoread")?.description).toBe(STOCK_TODOREAD_DESCRIPTION)
      expect(tools.registeredTransforms()).toBeGreaterThan(0)
    } finally {
      await cleanup?.()
    }
    expect(tools.snapshot().get("todowrite")?.description).toBe(STOCK_TODOWRITE_DESCRIPTION)
    expect(tools.registeredTransforms()).toBe(0)
    expect(tools.registered("execute.before")).toBe(0)
    expect(events.subscriberCount()).toBe(0)
  })

  test("#when task_system is enabled #then task tools coexist with hidden native todo tools and blocked TodoRead", async () => {
    // given
    const directory = tempDirectory("omo-v2-todo-policy-task-system-")
    writeProjectConfig(directory, {
      experimental: { task_system: true },
      sisyphus: { tasks: { storage_path: join(directory, "tasks") } },
    })
    const { context, tools } = serverContext(directory)

    // when
    const cleanup = await opencodeV2Server.setup(context)
    try {
      // then
      const names = [...tools.snapshot().keys()]
      expect(names).toEqual(expect.arrayContaining(["task_create", "task_get", "task_list", "task_update"]))
      expect(names).not.toContain("todowrite")
      expect(names).not.toContain("todoread")
      expect(names).toContain("read")
      await expect(tools.dispatch("execute.before", toolEvent("todoread"))).rejects.toThrow(REPLACEMENT_MESSAGE)
    } finally {
      await cleanup?.()
    }
    expect(tools.snapshot().get("todowrite")?.description).toBe(STOCK_TODOWRITE_DESCRIPTION)
    expect(tools.snapshot().has("todoread")).toBe(true)
    expect([...tools.snapshot().keys()].filter((name) => name.startsWith("task_"))).toEqual([])
  })

  test("#when config.updated toggles task_system #then task tools and native todo tools swap consistently", async () => {
    // given
    const directory = tempDirectory("omo-v2-todo-policy-live-toggle-")
    writeProjectConfig(directory, {})
    const { context, tools, events } = serverContext(directory)
    const cleanup = await opencodeV2Server.setup(context)
    onTestFinished(async () => {
      await cleanup?.()
    })
    expect(tools.snapshot().has("todowrite")).toBe(true)
    expect([...tools.snapshot().keys()].filter((name) => name.startsWith("task_"))).toEqual([])

    // when: task system turns on
    writeProjectConfig(directory, {
      experimental: { task_system: true },
      sisyphus: { tasks: { storage_path: join(directory, "tasks") } },
    })
    await events.emitAndWait(directory)

    // then: task tools appear and native todo tools are hidden
    expect([...tools.snapshot().keys()].filter((name) => name.startsWith("task_")).sort()).toEqual([
      "task_create",
      "task_get",
      "task_list",
      "task_update",
    ])
    expect(tools.snapshot().has("todowrite")).toBe(false)
    expect(tools.snapshot().has("todoread")).toBe(false)

    // when: task system turns off again
    writeProjectConfig(directory, {})
    await events.emitAndWait(directory)

    // then: task tools disappear and the stock todo description override returns
    expect([...tools.snapshot().keys()].filter((name) => name.startsWith("task_"))).toEqual([])
    expect(tools.snapshot().has("todowrite")).toBe(true)
    expect(tools.snapshot().get("todowrite")?.description).toBe(TODOWRITE_DESCRIPTION)
  })

  test("#when config is invalid or the workspace is non-local #then the policy stays inactive", async () => {
    // given
    const invalidDirectory = tempDirectory("omo-v2-todo-policy-invalid-")
    writeProjectConfig(invalidDirectory, { experimental: { task_system: true }, disabled_tools: "grep" })
    const invalid = serverContext(invalidDirectory)

    // when
    const invalidCleanup = await opencodeV2Server.setup(invalid.context)

    // then
    try {
      expect(invalid.tools.snapshot().get("todowrite")?.description).toBe(STOCK_TODOWRITE_DESCRIPTION)
      expect(invalid.tools.snapshot().has("todowrite")).toBe(true)
      expect(invalid.tools.registeredTransforms()).toBe(0)
    } finally {
      await invalidCleanup?.()
    }

    // given
    const workspaceDirectory = tempDirectory("omo-v2-todo-policy-workspace-")
    writeProjectConfig(workspaceDirectory, { experimental: { task_system: true } })
    const workspace = serverContext(workspaceDirectory, { workspaceID: "wrk_fixture" })

    // when
    const workspaceCleanup = await opencodeV2Server.setup(workspace.context)

    // then
    try {
      expect(workspace.tools.snapshot().get("todowrite")?.description).toBe(STOCK_TODOWRITE_DESCRIPTION)
      expect(workspace.tools.snapshot().has("todowrite")).toBe(true)
      expect(workspace.tools.registeredTransforms()).toBe(0)
    } finally {
      await workspaceCleanup?.()
    }
  })
})
