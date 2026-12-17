import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { extractNativeTodos, formatTodoLines, readNativeTodos } from "./native-todos"

type ContextCall = { sessionID: string; signal?: AbortSignal }
type GetCall = { sessionID: string; signal?: AbortSignal }

function todoMessage(id: string, todos: unknown[], options: { status?: string; agent?: string } = {}) {
  return {
    id,
    type: "assistant",
    agent: options.agent ?? "build",
    content: [{
      id: `${id}:todos`,
      type: "tool",
      name: "todowrite",
      state: {
        status: options.status ?? "completed",
        input: { todos },
        content: [{ type: "text", text: "Todos updated" }],
      },
    }],
    time: { created: 1, completed: 2 },
    finish: "tool-calls",
  }
}

function session(
  messages: unknown,
  options: { info?: unknown; contextError?: unknown; getError?: unknown } = {},
) {
  const contextCalls: ContextCall[] = []
  const getCalls: GetCall[] = []
  const api = {
    async context(input: ContextCall, request?: { signal?: AbortSignal }) {
      contextCalls.push({ sessionID: input.sessionID, ...(request?.signal ? { signal: request.signal } : {}) })
      if (options.contextError !== undefined) throw options.contextError
      return messages
    },
    async get(input: GetCall, request?: { signal?: AbortSignal }) {
      getCalls.push({ sessionID: input.sessionID, ...(request?.signal ? { signal: request.signal } : {}) })
      if (options.getError !== undefined) throw options.getError
      return options.info ?? { id: input.sessionID }
    },
  } as unknown as Pick<Plugin.Context["session"], "context" | "get">
  return { api, contextCalls, getCalls }
}

const sessionID = "ses_todo_reader"

describe("OpenCode 2 native todo reader", () => {
  test("#given several completed and incomplete todowrite calls #when reading #then the latest completed normalized todos win", async () => {
    const failures: string[] = []
    const messages = [
      todoMessage("m1", [{ content: "Old task", status: "in_progress", priority: "low" }]),
      todoMessage("m2", [{ content: "Streaming task", status: "pending" }], { status: "streaming" }),
      {
        id: "m3",
        type: "assistant",
        content: [{
          id: "m3:todos",
          type: "tool",
          name: "todowrite",
          state: {
            status: "completed",
            input: {
              todos: [
                { content: "  A \t\u0000  B  ", status: "in_progress", priority: "high" },
                { content: "x".repeat(410), status: "pending", priority: "HIGH!!" },
              ],
            },
          },
        }],
        time: { created: 3 },
        finish: "tool-calls",
      },
      todoMessage("m4", [{ content: "Newer error todo", status: "pending" }], { status: "error" }),
    ]
    const { api, contextCalls, getCalls } = session(messages)

    const todos = await readNativeTodos(api, sessionID, (stage) => { failures.push(stage) })

    expect(todos).toEqual([
      { content: "A \\u0009\\u0000 B", status: "in_progress", priority: "high" },
      { content: `${"x".repeat(400)}...`, status: "pending" },
    ])
    expect(failures).toEqual([])
    expect(contextCalls.map((call) => call.sessionID)).toEqual([sessionID])
    expect(getCalls.map((call) => call.sessionID)).toEqual([sessionID])
  })

  test("#given a staged revert boundary #when reading #then reverted todos are skipped and earlier todos remain visible", async () => {
    const failures: string[] = []
    const messages = [
      todoMessage("m1", [{ content: "Before revert", status: "in_progress" }]),
      { id: "msg_revert", type: "user", text: "Reverted prompt", time: { created: 2 } },
      todoMessage("m3", [{ content: "After revert", status: "completed" }]),
    ]
    const { api } = session(messages, { info: { id: sessionID, revert: { messageID: "msg_revert" } } })

    const todos = await readNativeTodos(api, sessionID, (stage) => { failures.push(stage) })

    expect(todos).toEqual([{ content: "Before revert", status: "in_progress" }])
    expect(failures).toEqual([])
  })

  test("#given missing revert boundary or malformed state #when extracting #then it fails closed with stage names", () => {
    const stages: string[] = []
    const messages = [todoMessage("m1", [{ content: "Visible", status: "pending" }])]
    expect(extractNativeTodos(messages, "msg_missing", (stage) => { stages.push(stage) })).toBeUndefined()
    expect(stages).toEqual(["revert-boundary"])

    const malformedStages: string[] = []
    const malformed = [{ id: "m1", type: "assistant", content: [{ type: "tool", name: "todowrite", state: { status: "completed", input: { todos: "nope" } } }] }]
    expect(extractNativeTodos(malformed, undefined, (stage) => { malformedStages.push(stage) })).toBeUndefined()
    expect(malformedStages).toEqual(["invalid-todos"])

    const invalidTodoStages: string[] = []
    const invalidTodo = [todoMessage("m1", [{ content: "  ", status: "pending" }])]
    expect(extractNativeTodos(invalidTodo, undefined, (stage) => { invalidTodoStages.push(stage) })).toBeUndefined()
    expect(invalidTodoStages).toEqual(["invalid-todos"])
  })

  test("#given no completed todowrite #when reading #then no failure is reported and no session lookup is needed", async () => {
    const failures: string[] = []
    const messages = [
      { id: "m1", type: "user", text: "Hello", time: { created: 1 } },
      todoMessage("m2", [{ content: "Not finished", status: "pending" }], { status: "running" }),
    ]
    const { api, getCalls } = session(messages)

    const todos = await readNativeTodos(api, sessionID, (stage) => { failures.push(stage) })

    expect(todos).toBeUndefined()
    expect(failures).toEqual([])
    expect(getCalls).toEqual([])
  })

  test("#given session API failures or abort signals #when reading #then failures are typed and signals are forwarded", async () => {
    const signal = new AbortController().signal
    const contextFailures: string[] = []
    const contextError = new TypeError("context down")
    const contextHost = session(undefined, { contextError })
    expect(await readNativeTodos(contextHost.api, sessionID, (stage, type) => {
      contextFailures.push(`${stage}:${type}`)
    }, { signal })).toBeUndefined()
    expect(contextFailures).toEqual(["context-read:TypeError"])
    expect(contextHost.contextCalls[0]?.signal).toBe(signal)

    const getFailures: string[] = []
    const getHost = session([todoMessage("m1", [{ content: "Task", status: "pending" }])], {
      getError: new RangeError("session down"),
    })
    expect(await readNativeTodos(getHost.api, sessionID, (stage, type) => {
      getFailures.push(`${stage}:${type}`)
    }, { signal })).toBeUndefined()
    expect(getFailures).toEqual(["session-read:RangeError"])
    expect(getHost.getCalls[0]?.signal).toBe(signal)

    const invalidFailures: string[] = []
    const nonArray = session("not-an-array")
    expect(await readNativeTodos(nonArray.api, sessionID, (stage) => { invalidFailures.push(stage) })).toBeUndefined()
    expect(invalidFailures).toEqual(["invalid-transcript"])

    const invalidSessionFailures: string[] = []
    const invalidSession = session([todoMessage("m1", [{ content: "Task", status: "pending" }])], { info: "nope" })
    expect(await readNativeTodos(invalidSession.api, sessionID, (stage) => {
      invalidSessionFailures.push(stage)
    })).toBeUndefined()
    expect(invalidSessionFailures).toEqual(["invalid-session"])
  })

  test("#given no completed todowrite and a snapshot #when extracting #then fallback restores while active context and malformed state take precedence", () => {
    const failures: string[] = []
    const snapshot = {
      todos: [{ content: "Restored task", status: "pending" as const, priority: "high" }],
      messageID: "msg_origin",
    }
    const compaction = [{ id: "msg_compact", type: "compaction", status: "completed", summary: "No todo history" }]
    expect(extractNativeTodos(compaction, undefined, (stage) => { failures.push(stage) }, snapshot)).toEqual([
      { content: "Restored task", status: "pending", priority: "high" },
    ])
    expect(failures).toEqual([])

    const active = [todoMessage("msg_new", [{ content: "Active task", status: "in_progress" }])]
    expect(extractNativeTodos(active, undefined, (stage) => { failures.push(stage) }, snapshot)).toEqual([
      { content: "Active task", status: "in_progress" },
    ])
    expect(failures).toEqual([])

    const malformedStages: string[] = []
    const malformed = [
      { id: "msg_bad", type: "assistant", content: [{ type: "tool", name: "todowrite", state: { status: "completed", input: { todos: "nope" } } }] },
    ]
    expect(extractNativeTodos(malformed, undefined, (stage) => { malformedStages.push(stage) }, snapshot)).toBeUndefined()
    expect(malformedStages).toEqual(["invalid-todos"])

    expect(extractNativeTodos(compaction, undefined, (stage) => { failures.push(stage) }, { ...snapshot, todos: [] })).toEqual([])
    expect(failures).toEqual([])
  })

  test("#given a fallback snapshot and a staged revert boundary #when extracting #then only snapshots anchored before the boundary restore", () => {
    const snapshot = {
      todos: [{ content: "Snapshot task", status: "pending" as const }],
      messageID: "msg_origin",
    }
    const visible = [
      { id: "msg_origin", type: "user", text: "origin" },
      { id: "msg_revert", type: "user", text: "reverted" },
    ]
    const failures: string[] = []
    expect(extractNativeTodos(visible, "msg_revert", (stage) => { failures.push(stage) }, snapshot)).toEqual([
      { content: "Snapshot task", status: "pending" },
    ])
    expect(failures).toEqual([])

    const revertedMessages = [
      { id: "msg_revert", type: "user", text: "reverted" },
      { id: "msg_origin", type: "user", text: "origin" },
    ]
    expect(extractNativeTodos(revertedMessages, "msg_revert", (stage) => { failures.push(stage) }, snapshot)).toBeUndefined()
    expect(failures).toEqual([])

    const missingBoundaryStages: string[] = []
    expect(extractNativeTodos(
      [{ id: "msg_origin", type: "user", text: "origin" }],
      "msg_missing",
      (stage) => { missingBoundaryStages.push(stage) },
      snapshot,
    )).toBeUndefined()
    expect(missingBoundaryStages).toEqual(["revert-boundary"])

    const missingOriginStages: string[] = []
    expect(extractNativeTodos(
      [{ id: "msg_revert", type: "user", text: "reverted" }],
      "msg_revert",
      (stage) => { missingOriginStages.push(stage) },
      snapshot,
    )).toBeUndefined()
    expect(missingOriginStages).toEqual(["revert-boundary"])

    const missingAnchorStages: string[] = []
    expect(extractNativeTodos(
      visible,
      "msg_revert",
      (stage) => { missingAnchorStages.push(stage) },
      { todos: snapshot.todos },
    )).toBeUndefined()
    expect(missingAnchorStages).toEqual(["revert-boundary"])
  })

  test("#given many or long todos #when formatting lines #then item and character caps report omitted counts", () => {
    const many = Array.from({ length: 55 }, (_, index) => ({ content: `todo-${index}`, status: "pending" as const }))
    const manyLines = formatTodoLines(many, { includePriority: true })
    expect(manyLines.lines).toHaveLength(50)
    expect(manyLines.lines[0]).toBe("- [pending] todo-0")
    expect(manyLines.omitted).toBe(5)

    const long = Array.from({ length: 40 }, (_, index) => ({
      content: `${`todo-${index}-`}${"y".repeat(300)}`,
      status: "pending" as const,
      priority: "high",
    }))
    const longLines = formatTodoLines(long, { includePriority: true })
    expect(longLines.lines.length).toBeLessThan(40)
    expect(longLines.omitted).toBeGreaterThan(0)
    expect(longLines.lines[0]).toBe(`- [pending] (priority: high) ${long[0]?.content}`)

    const plainLines = formatTodoLines([{ content: "Plain", status: "in_progress", priority: "high" }], {
      includePriority: false,
    })
    expect(plainLines.lines).toEqual(["- [in_progress] Plain"])
    expect(plainLines.omitted).toBe(0)
  })
})
