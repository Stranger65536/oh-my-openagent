import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { appendNativeTodoContext } from "./compaction-todos"

type SessionID = Parameters<Plugin.Context["session"]["context"]>[0]["sessionID"]
const sessionID = "ses_todo" as SessionID

function todoMessage(id: string, todos: unknown[]) {
  return {
    id,
    type: "assistant",
    content: [{
      id: `${id}:todos`,
      type: "tool",
      name: "todowrite",
      state: { status: "completed", input: { todos }, output: "", metadata: {}, time: { created: 1 } },
    }],
    time: { created: 1 },
  }
}

function session(messages: unknown[]) {
  return {
    async context() { return messages },
    async get() { return { id: sessionID } },
  } as unknown as Pick<Plugin.Context["session"], "context" | "get">
}

describe("OpenCode 2 compaction todo guidance", () => {
  test("#given control characters, long content, priorities and invalid todos #when formatting #then values are escaped, bounded and validated", async () => {
    const failures: string[] = []
    const output = await appendNativeTodoContext(session([todoMessage("m1", [
      { content: "  A \t\u0000  B  ", status: "in_progress", priority: "high" },
      { content: "x".repeat(410), status: "pending", priority: "HIGH!!" },
    ])]), sessionID, "BASE", (stage) => { failures.push(stage) })

    expect(output).toStartWith("BASE")
    expect(output).toContain("- [in_progress] (priority: high) A \\u0009\\u0000 B")
    expect(output).toContain(`- [pending] ${"x".repeat(400)}...`)
    expect(output).not.toContain("x".repeat(401))
    expect(output).not.toContain("(priority: HIGH!!)")
    expect(output).not.toContain("\u0000")
    expect(failures).toEqual([])
  })

  test("#given too many or too long todos #when formatting #then item and block caps add an omitted footer", async () => {
    const many = Array.from({ length: 60 }, (_, index) => ({ content: `todo-${index}`, status: "pending" }))
    const manyOutput = await appendNativeTodoContext(session([todoMessage("m1", many)]), sessionID, "BASE", () => {})
    expect(manyOutput).toContain("- [pending] todo-49")
    expect(manyOutput).not.toContain("todo-50")
    expect(manyOutput).toContain("(10 more todos omitted)")

    const long = Array.from({ length: 40 }, (_, index) => ({
      content: `${`todo-${index}-`}${"y".repeat(300)}`,
      status: "pending",
    }))
    const longOutput = await appendNativeTodoContext(session([todoMessage("m1", long)]), sessionID, "BASE", () => {})
    expect(longOutput).toContain("more todos omitted")
    expect(longOutput).not.toContain("todo-39")
    expect(longOutput.length).toBeLessThan(9_000)
  })

  test("#given malformed todo contents #when formatting #then it fails closed without changing the base guidance", async () => {
    const failures: string[] = []
    const output = await appendNativeTodoContext(session([todoMessage("m1", [
      { content: "  ", status: "pending" },
    ])]), sessionID, "BASE", (stage) => { failures.push(stage) })
    expect(output).toBe("BASE")
    expect(failures).toContain("invalid-todos")
  })
})
