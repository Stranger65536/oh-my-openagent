import { describe, expect, onTestFinished, test } from "bun:test"
import { resolve } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { createEventBusTestHost } from "./event-bus-test-host"
import { readNativeTodos } from "./native-todos"
import { registerNativeTodoSnapshots } from "./native-todo-snapshots"
import { createToolHookTestHost } from "./tool-hook-test-host"

const directory = resolve("omo-v2-todo-snapshot-fixture")
const STORAGE_PREFIX = "native-todo-snapshot:"
const sessionA = "ses_snapshot_a"
const sessionB = "ses_snapshot_b"
type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>

let callSequence = 0

function compactionMessage(id = "msg_compaction"): unknown {
  return { id, type: "compaction", status: "completed", summary: "Summary without todo history", time: { created: 2 } }
}

function completedTodoEvent(
  sessionID: string,
  todos: unknown,
  options: { messageID?: string; input?: unknown; result?: unknown } = {},
): ToolHooks["execute.after"] {
  return unsafeTestValue<ToolHooks["execute.after"]>({
    tool: "todowrite",
    input: options.input ?? { todos },
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID,
    messageID: options.messageID ?? "msg_todo",
    id: CallID.make(`call_todo_${++callSequence}`),
    status: "completed",
    result: options.result ?? {
      output: { todos },
      content: [{ type: "text", text: "Todos updated" }],
      metadata: { todos, truncated: false },
    },
  })
}

function erroredTodoEvent(sessionID: string, todos: unknown, messageID = "msg_todo_error"): ToolHooks["execute.after"] {
  return unsafeTestValue<ToolHooks["execute.after"]>({
    tool: "todowrite",
    input: { todos },
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID,
    messageID,
    id: CallID.make(`call_todo_${++callSequence}`),
    status: "error",
    error: new ToolError({ message: "Invalid arguments for tool todowrite" }),
  })
}

function createStorage(options: { failGet?: boolean; failSet?: boolean; failRemove?: boolean } = {}) {
  const data = new Map<string, unknown>()
  const calls = {
    get: [] as string[],
    set: [] as Array<{ key: string; value: unknown }>,
    remove: [] as string[],
  }
  const storage = {
    async get(key: string) {
      calls.get.push(key)
      if (options.failGet) throw new Error("storage get failed")
      return data.has(key) ? structuredClone(data.get(key)) : undefined
    },
    async set(key: string, value: Parameters<Plugin.Context["storage"]["set"]>[1]) {
      calls.set.push({ key, value: structuredClone(value) })
      if (options.failSet) throw new Error("storage set failed")
      data.set(key, structuredClone(value))
    },
    async remove(key: string) {
      calls.remove.push(key)
      if (options.failRemove) throw new Error("storage remove failed")
      data.delete(key)
    },
    async scan() {
      return {
        entries: [...data.entries()].map(([key, value]) => ({
          key,
          value: structuredClone(value) as Parameters<Plugin.Context["storage"]["set"]>[1],
        })),
      }
    },
  }
  return { storage: unsafeTestValue<Plugin.Context["storage"]>(storage), data, calls }
}

function fixture(
  options: {
    storage?: Plugin.Context["storage"] | null
    workspaceID?: string
  } = {},
) {
  const tools = createToolHookTestHost()
  const events = createEventBusTestHost({ directory })
  const messages = new Map<string, unknown[]>()
  const infos = new Map<string, unknown>()
  const contextCalls: Array<{ sessionID: string; signal?: AbortSignal }> = []
  const getCalls: Array<{ sessionID: string; signal?: AbortSignal }> = []
  const session = {
    async context(input: { sessionID: string }, request?: { signal?: AbortSignal }) {
      contextCalls.push({ sessionID: input.sessionID, ...(request?.signal ? { signal: request.signal } : {}) })
      return unsafeTestValue<Stored[]>(messages.get(input.sessionID) ?? [])
    },
    async get(input: { sessionID: string }, request?: { signal?: AbortSignal }) {
      getCalls.push({ sessionID: input.sessionID, ...(request?.signal ? { signal: request.signal } : {}) })
      return unsafeTestValue<SessionInfo>(infos.get(input.sessionID) ?? { id: input.sessionID })
    },
  }
  const storage = options.storage === undefined || options.storage === null ? undefined : options.storage
  const ctx = unsafeTestValue<Parameters<typeof registerNativeTodoSnapshots>[0]>({
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session,
    event: events.event,
    storage,
  })
  return {
    ctx,
    tools,
    events,
    session: unsafeTestValue<Pick<Plugin.Context["session"], "context" | "get">>(session),
    messages,
    infos,
    contextCalls,
    getCalls,
    register: (...args: [Parameters<typeof registerNativeTodoSnapshots>[1]?]) =>
      registerNativeTodoSnapshots(ctx, args.length === 0 ? {} : args[0]),
  }
}

describe("OpenCode 2 native todo snapshot observer", () => {
  test("#given completed todowrite input #when context loses todo history #then normalized snapshot restores and active context wins", async () => {
    const host = fixture()
    const cleanup = await host.register()
    onTestFinished(async () => {
      await cleanup?.()
    })

    await host.tools.dispatch(
      "execute.after",
      completedTodoEvent(
        sessionA,
        [
          { content: "  A \t\u0000  B  ", status: "in_progress", priority: "high" },
          { content: "x".repeat(410), status: "pending", priority: "HIGH!!" },
        ],
        { messageID: "msg_origin" },
      ),
    )
    host.messages.set(sessionA, [compactionMessage()])
    const failures: string[] = []
    const restored = await readNativeTodos(host.session, sessionA, (stage) => failures.push(stage))
    expect(restored).toEqual([
      { content: "A \\u0009\\u0000 B", status: "in_progress", priority: "high" },
      { content: `${"x".repeat(400)}...`, status: "pending" },
    ])
    expect(failures).toEqual([])

    host.messages.set(sessionA, [
      {
        id: "msg_active",
        type: "assistant",
        content: [
          {
            id: "part_active",
            type: "tool",
            name: "todowrite",
            state: { status: "completed", input: { todos: [{ content: "Active latest", status: "pending" }] } },
          },
        ],
      },
    ])
    expect(await readNativeTodos(host.session, sessionA, (stage) => failures.push(stage))).toEqual([
      { content: "Active latest", status: "pending" },
    ])
    expect(failures).toEqual([])
  })

  test("#given an existing snapshot #when failed, invalid or unrelated tool calls finish #then it stays until a valid empty list clears it", async () => {
    const host = fixture()
    const cleanup = await host.register()
    onTestFinished(async () => {
      await cleanup?.()
    })
    const failures: string[] = []

    await host.tools.dispatch(
      "execute.after",
      completedTodoEvent(sessionA, [{ content: "Original pending", status: "pending" }], { messageID: "msg_original" }),
    )
    await host.tools.dispatch(
      "execute.after",
      erroredTodoEvent(sessionA, [{ content: "Failed todo", status: "pending" }]),
    )
    await host.tools.dispatch("execute.after", completedTodoEvent(sessionA, [], { input: { todos: "not-an-array" } }))
    await host.tools.dispatch("execute.after", completedTodoEvent(sessionA, [{ content: "  ", status: "pending" }]))
    await host.tools.dispatch("execute.after", completedTodoEvent(sessionA, [], { result: "invalid-result" }))
    await host.tools.dispatch("execute.after", {
      ...completedTodoEvent(sessionA, [{ content: "Other tool todo", status: "pending" }]),
      tool: "read",
    })
    host.messages.set(sessionA, [compactionMessage()])
    expect(await readNativeTodos(host.session, sessionA, (stage) => failures.push(stage))).toEqual([
      { content: "Original pending", status: "pending" },
    ])
    expect(failures).toEqual([])

    await host.tools.dispatch("execute.after", completedTodoEvent(sessionA, [], { messageID: "msg_cleared" }))
    expect(await readNativeTodos(host.session, sessionA, (stage) => failures.push(stage))).toEqual([])
    await host.tools.dispatch("execute.after", completedTodoEvent(sessionA, [{ content: " ", status: "pending" }]))
    expect(await readNativeTodos(host.session, sessionA, (stage) => failures.push(stage))).toEqual([])
    expect(failures).toEqual([])
  })

  test("#when a session is deleted #then only that session snapshot is removed from memory and storage", async () => {
    const store = createStorage()
    const host = fixture({ storage: store.storage })
    const cleanup = await host.register()
    onTestFinished(async () => {
      await cleanup?.()
    })
    const failures: string[] = []

    await host.tools.dispatch(
      "execute.after",
      completedTodoEvent(sessionA, [{ content: "Session A todo", status: "pending" }]),
    )
    await host.tools.dispatch(
      "execute.after",
      completedTodoEvent(sessionB, [{ content: "Session B todo", status: "pending" }]),
    )
    expect(store.data.has(`${STORAGE_PREFIX}${sessionA}`)).toBe(true)
    expect(store.data.has(`${STORAGE_PREFIX}${sessionB}`)).toBe(true)

    await host.events.emitAndWait({
      type: "session.deleted",
      data: { sessionID: sessionA },
      location: { directory: "another-directory" },
    })
    expect(store.data.has(`${STORAGE_PREFIX}${sessionA}`)).toBe(true)

    await host.events.emitAndWait({ type: "session.deleted", data: { sessionID: sessionA } })
    expect(store.data.has(`${STORAGE_PREFIX}${sessionA}`)).toBe(false)
    expect(store.calls.remove).toContain(`${STORAGE_PREFIX}${sessionA}`)

    host.messages.set(sessionA, [compactionMessage()])
    host.messages.set(sessionB, [compactionMessage()])
    expect(await readNativeTodos(host.session, sessionA, (stage) => failures.push(stage))).toBeUndefined()
    expect(await readNativeTodos(host.session, sessionB, (stage) => failures.push(stage))).toEqual([
      { content: "Session B todo", status: "pending" },
    ])
    expect(failures).toEqual([])
  })

  test("#given persisted snapshot #when the host restarts #then a new registration restores it and malformed storage fails closed", async () => {
    const store = createStorage()
    const first = fixture({ storage: store.storage })
    const firstCleanup = await first.register()
    await first.tools.dispatch(
      "execute.after",
      completedTodoEvent(sessionA, [{ content: "Persisted pending", status: "pending", priority: "low" }], {
        messageID: "msg_persisted",
      }),
    )
    expect(store.data.has(`${STORAGE_PREFIX}${sessionA}`)).toBe(true)
    await firstCleanup?.()
    expect(store.data.has(`${STORAGE_PREFIX}${sessionA}`)).toBe(true)

    const second = fixture({ storage: store.storage })
    const secondCleanup = await second.register()
    onTestFinished(async () => {
      await secondCleanup?.()
    })
    const failures: string[] = []
    second.messages.set(sessionA, [compactionMessage()])
    expect(await readNativeTodos(second.session, sessionA, (stage) => failures.push(stage))).toEqual([
      { content: "Persisted pending", status: "pending", priority: "low" },
    ])
    expect(second.getCalls.map((call) => call.sessionID)).toEqual([sessionA])
    expect(failures).toEqual([])

    store.data.set(`${STORAGE_PREFIX}${sessionB}`, { todos: "not-an-array" })
    second.messages.set(sessionB, [compactionMessage()])
    expect(await readNativeTodos(second.session, sessionB, (stage) => failures.push(stage))).toBeUndefined()
    expect(failures).toEqual([])

    const invalidItemSession = "ses_snapshot_invalid_item"
    store.data.set(`${STORAGE_PREFIX}${invalidItemSession}`, { todos: [{ content: " ", status: "pending" }] })
    second.messages.set(invalidItemSession, [compactionMessage()])
    expect(await readNativeTodos(second.session, invalidItemSession, (stage) => failures.push(stage))).toBeUndefined()
    expect(failures).toEqual([])
  })

  test("#given storage failures #when tool calls and deletion run #then hooks resolve and the memory snapshot still restores", async () => {
    const store = createStorage({ failGet: true, failSet: true, failRemove: true })
    const host = fixture({ storage: store.storage })
    const cleanup = await host.register()
    onTestFinished(async () => {
      await cleanup?.()
    })
    const failures: string[] = []

    await expect(
      host.tools.dispatch(
        "execute.after",
        completedTodoEvent(sessionA, [{ content: "Memory-only todo", status: "pending" }]),
      ),
    ).resolves.toBeUndefined()
    host.messages.set(sessionA, [compactionMessage()])
    expect(await readNativeTodos(host.session, sessionA, (stage) => failures.push(stage))).toEqual([
      { content: "Memory-only todo", status: "pending" },
    ])
    await expect(
      host.events.emitAndWait({ type: "session.deleted", data: { sessionID: sessionA } }),
    ).resolves.toBeUndefined()
    expect(await readNativeTodos(host.session, sessionA, (stage) => failures.push(stage))).toBeUndefined()
    expect(failures).toEqual([])

    const fresh = fixture({ storage: store.storage })
    const freshCleanup = await fresh.register()
    onTestFinished(async () => {
      await freshCleanup?.()
    })
    fresh.messages.set(sessionA, [compactionMessage()])
    expect(await readNativeTodos(fresh.session, sessionA, (stage) => failures.push(stage))).toBeUndefined()
    expect(failures).toEqual([])
  })

  test("#given 257 sessions #when snapshots are recorded #then the oldest in-memory snapshot is evicted", async () => {
    const host = fixture()
    const cleanup = await host.register()
    onTestFinished(async () => {
      await cleanup?.()
    })
    const failures: string[] = []
    for (let index = 0; index < 257; index++) {
      await host.tools.dispatch(
        "execute.after",
        completedTodoEvent(`ses_lru_${index}`, [{ content: `Todo ${index}`, status: "pending" }], {
          messageID: `msg_lru_${index}`,
        }),
      )
    }
    expect(await readNativeTodos(host.session, "ses_lru_0", (stage) => failures.push(stage))).toBeUndefined()
    expect(await readNativeTodos(host.session, "ses_lru_1", (stage) => failures.push(stage))).toEqual([
      { content: "Todo 1", status: "pending" },
    ])
    expect(await readNativeTodos(host.session, "ses_lru_256", (stage) => failures.push(stage))).toEqual([
      { content: "Todo 256", status: "pending" },
    ])
    expect(failures).toEqual([])
  })

  test("#given missing config or non-local workspace #when registered #then no hooks or subscribers are created", async () => {
    const missing = fixture()
    expect(await missing.register(undefined)).toBeUndefined()
    expect(missing.tools.registered("execute.after")).toBe(0)
    expect(missing.events.subscriberCount()).toBe(0)

    const workspace = fixture({ workspaceID: "wrk_fixture" })
    expect(await workspace.register()).toBeUndefined()
    expect(workspace.tools.registered("execute.after")).toBe(0)
    expect(workspace.events.subscriberCount()).toBe(0)
  })

  test("#when the observer disposes or setup fails #then hooks, watchers and stored session links are cleared", async () => {
    const host = fixture()
    const cleanup = await host.register()
    expect(host.tools.registered("execute.after")).toBe(1)
    expect(host.events.subscriberCount()).toBe(1)
    await host.tools.dispatch(
      "execute.after",
      completedTodoEvent(sessionA, [{ content: "Disposed todo", status: "pending" }]),
    )
    await expect(cleanup?.()).resolves.toBeUndefined()
    expect(host.tools.registered("execute.after")).toBe(0)
    expect(host.events.subscriberCount()).toBe(0)
    host.messages.set(sessionA, [compactionMessage()])
    const failures: string[] = []
    await host.tools.dispatch(
      "execute.after",
      completedTodoEvent(sessionA, [{ content: "Late todo", status: "pending" }]),
    )
    expect(await readNativeTodos(host.session, sessionA, (stage) => failures.push(stage))).toBeUndefined()
    expect(failures).toEqual([])

    const failing = fixture()
    const failingCtx = {
      ...failing.ctx,
      tool: {
        ...failing.ctx.tool,
        async hook() {
          throw new Error("fixture execute.after registration failed")
        },
      },
    }
    await expect(registerNativeTodoSnapshots(failingCtx, {})).rejects.toThrow(
      "fixture execute.after registration failed",
    )
    expect(failing.events.subscriberCount()).toBe(0)
    expect(failing.tools.registered("execute.after")).toBe(0)
  })
})
