import { describe, expect, jest, test } from "bun:test"
import { setImmediate } from "node:timers/promises"
import { Agent } from "@opencode/plugin"
import { CallID, Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool"
import type { HookInput } from "@oh-my-opencode/comment-checker-core"
import type { OhMyOpenCodeConfig } from "../config"
import { registerCommentChecker } from "./comment-checker"
import { createToolHookTestHost } from "./tool-hook-test-host"

type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>

const invocation = {
  agent: Agent.ID.make("build"),
  sessionID: "session-comments" as AfterEvent["sessionID"],
  messageID: "message-comments" as AfterEvent["messageID"],
  id: CallID.make("call-comments"),
  codemode: false,
}
const comment = "// synthetic comment"
const nativeText = "Created file successfully: fixture.ts"
const file = Object.freeze({ type: "file", uri: "file:///fixture.png", mime: "image/png" } as const)
const metadata = Object.freeze({ files: [{ file: "fixture.ts", status: "added", additions: 2 }] })
const patch = [
  "*** Begin Patch",
  "*** Delete File: discarded.ts",
  "*** Update File: before.ts",
  "*** Move to: after.ts",
  "@@",
  "-const a = 1",
  `+${comment}`,
  "+const a = 2",
  "*** Add File: created.ts",
  `+${comment}`,
  "*** End Patch",
].join("\n")

function completed(tool = "write", input: unknown = { path: "fixture.ts", content: comment }): Completed {
  return { ...invocation, tool, input, status: "completed", result: { content: nativeText, output: nativeText, metadata } }
}

function fixture() {
  const host = createToolHookTestHost()
  const checks: { input: HookInput; prompt: string | undefined }[] = []
  const ctx = { tool: host.tool, location: { directory: "/workspace" } }
  const checker = {
    async getCommentCheckerPath() { return "/fixture/checker" },
    async runCommentChecker(input: HookInput, _path?: string, prompt?: string) {
      checks.push({ input, prompt })
      return { hasComments: true, message: `finding:${input.tool_input.file_path}` }
    },
  }
  return { host, ctx, checks, checker }
}

describe("OpenCode 2 comment feedback after a successful mutation", () => {
  test.each([
    {
      tool: "write", args: { path: "fixture.ts", content: comment },
      checks: [{ tool_name: "Write", tool_input: { file_path: "fixture.ts", content: comment } }],
      feedback: "finding:fixture.ts",
    },
    {
      tool: "edit", args: { path: "fixture.ts", oldString: "const a = 1", newString: `const a = 1 ${comment}` },
      checks: [{
        tool_name: "Edit", tool_input: { file_path: "fixture.ts", old_string: "const a = 1", new_string: `const a = 1 ${comment}` },
      }],
      feedback: "finding:fixture.ts",
    },
    {
      tool: "patch", args: { patchText: patch },
      checks: [
        { tool_name: "Edit", tool_input: { file_path: "after.ts", old_string: "const a = 1\n", new_string: `${comment}\nconst a = 2\n` } },
        { tool_name: "Edit", tool_input: { file_path: "created.ts", old_string: "", new_string: `${comment}\n` } },
      ],
      feedback: "finding:after.ts\n\nfinding:created.ts",
    },
  ])("adds $tool findings to the original call result", async ({ tool, args, checks, feedback }) => {
    const { host, ctx, checker, checks: observed } = fixture()
    const event = completed(tool, args)
    const original = Object.freeze({ ...event.result, content: Object.freeze([file, { type: "text", text: nativeText } as const]) })
    event.result = original
    const custom = "fixture prompt: {{comments}}"
    await registerCommentChecker(ctx, { comment_checker: { custom_prompt: custom } }, checker)

    await host.dispatch("execute.after", event)

    expect(observed).toEqual(checks.map((check) => ({
      input: { ...check, session_id: invocation.sessionID, transcript_path: "", cwd: "/workspace", hook_event_name: "PostToolUse" },
      prompt: custom,
    })))
    expect(event).toMatchObject({ ...invocation, status: "completed", tool })
    expect(event.input).toBe(args)
    expect(event.result.output).toBe(original.output)
    expect(event.result.metadata).toBe(metadata)
    expect(event.result.content).toEqual([file, { type: "text", text: `${nativeText}\n\n${feedback}` }])
    expect(event.result.content?.[0]).toBe(file)
  })

  test.each([
    { label: "string", content: nativeText, expected: `${nativeText}\n\nfinding:fixture.ts` },
    { label: "output fallback", content: undefined, expected: `${nativeText}\n\nfinding:fixture.ts` },
    { label: "file part", content: [file], expected: [file, { type: "text", text: "finding:fixture.ts" }] },
  ] as const)("retains existing $label content when adding feedback", async ({ content, expected }) => {
    const { host, ctx, checker } = fixture()
    const event = completed()
    event.result = { ...event.result, content }
    await registerCommentChecker(ctx, {}, checker)

    await host.dispatch("execute.after", event)

    expect(event.result.content).toEqual(expected)
  })

  test("passes native errors, nested calls, malformed inputs, and unported names through", async () => {
    const { host, ctx, checker, checks } = fixture()
    const nativeError = new ToolError({ message: "Permission denied: edit", error: new Error("native denial") })
    const denied: AfterEvent = { ...invocation, tool: "write", input: completed().input, status: "error", error: nativeError }
    const ignored = [
      { ...completed(), codemode: true },
      completed("edit", { path: "fixture.ts", newString: comment }),
      completed("write", { path: 42, content: comment }),
      completed("patch", { patchText: "*** Begin Patch\n*** Delete File: fixture.ts\n*** End Patch" }),
      completed("apply_patch", { patchText: patch }),
      completed("multiedit", { path: "fixture.ts", edits: [] }),
      completed("read", { path: "fixture.ts", content: comment }),
    ]
    await registerCommentChecker(ctx, {}, checker)

    await host.dispatch("execute.after", denied)
    expect(denied.error).toBe(nativeError)
    for (const event of ignored) {
      const original = event.result
      await host.dispatch("execute.after", event)
      expect(event.result).toBe(original)
    }
    expect(checks).toHaveLength(0)
  })

  test.each([undefined, { disabled_hooks: ["comment-checker"] }] satisfies (OhMyOpenCodeConfig | undefined)[])(
    "does not register for config %j",
    async (config) => {
      const { host, ctx, checker, checks } = fixture()
      const event = completed()
      const original = event.result
      expect(await registerCommentChecker(ctx, config, checker)).toBeUndefined()

      await host.dispatch("execute.after", event)

      expect(event.result).toBe(original)
      expect(checks).toHaveLength(0)
    },
  )

  test("keeps the native result and checks a later call after a failed or clean check", async () => {
    const { host, ctx, checker } = fixture()
    const cases = [
      { ...checker, getCommentCheckerPath: async () => null },
      { ...checker, runCommentChecker: async () => { throw new Error("checker failed") } },
      { ...checker, runCommentChecker: async () => ({ hasComments: false, message: "ignored" }) },
    ]
    for (const firstCheck of cases) {
      let check = firstCheck
      const cleanup = await registerCommentChecker(ctx, {}, {
        getCommentCheckerPath: () => check.getCommentCheckerPath(),
        runCommentChecker: (...args) => check.runCommentChecker(...args),
      })
      const event = completed()
      const original = event.result

      await host.dispatch("execute.after", event)

      expect(event.result).toBe(original)
      check = checker
      const later = { ...completed(), id: CallID.make("retry") }
      await host.dispatch("execute.after", later)
      expect(later.result.content).toBe(`${nativeText}\n\nfinding:fixture.ts`)
      await cleanup?.()
    }
  })

  test("returns both native writes while their shared binary lookup is still pending", async () => {
    const { host, ctx, checker, checks } = fixture()
    const binary = Promise.withResolvers<string>()
    await registerCommentChecker(ctx, {}, { ...checker, getCommentCheckerPath: () => binary.promise })
    const events = [completed(), { ...completed(), id: CallID.make("concurrent-write") }]
    const originals = events.map(({ result }) => result)
    let settled = 0
    jest.useFakeTimers()
    try {
      const tasks = events.map((event) => host.dispatch("execute.after", event).then(() => { settled++ }))

      jest.advanceTimersByTime(2_000)
      await setImmediate()

      expect(settled, "both writes should settle before the resolver completes").toBe(2)
      expect(checks).toHaveLength(0)

      binary.resolve("/fixture/checker")
      await setImmediate()
      await Promise.all(tasks)
      for (const [index, event] of events.entries()) expect(event.result).toBe(originals[index])
      expect(checks).toHaveLength(0)
      const later = { ...completed(), id: CallID.make("after-provisioning") }
      await host.dispatch("execute.after", later)
      expect(later.result.content).toBe(`${nativeText}\n\nfinding:fixture.ts`)
    } finally {
      binary.resolve("/fixture/checker")
      jest.clearAllTimers()
      jest.useRealTimers()
    }
  })

  test("uses one deadline for a multi-file patch and discards partial feedback on timeout", async () => {
    const { host, ctx, checker, checks } = fixture()
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    await registerCommentChecker(ctx, {}, {
      ...checker,
      async runCommentChecker(...args) {
        const result = await checker.runCommentChecker(...args)
        if (checks.length === 1) await first.promise
        if (checks.length === 2) await second.promise
        return result
      },
    })
    const event = completed("patch", {
      patchText: patch.replace("*** End Patch", `*** Add File: third.ts\n+${comment}\n*** End Patch`),
    })
    const original = event.result
    let settled = false
    jest.useFakeTimers()
    try {
      const task = host.dispatch("execute.after", event).then(() => { settled = true })
      await setImmediate()
      expect(checks).toHaveLength(1)
      jest.advanceTimersByTime(1_100)
      first.resolve()
      await setImmediate()
      expect(checks).toHaveLength(2)

      jest.advanceTimersByTime(900)
      await setImmediate()

      expect(settled, "the second file should share the first file's deadline").toBe(true)
      expect(event.result).toBe(original)
      second.resolve()
      await setImmediate()
      await task
      expect(checks).toHaveLength(2)
      expect(event.result).toBe(original)
    } finally {
      first.resolve()
      second.resolve()
      jest.clearAllTimers()
      jest.useRealTimers()
    }
  })

  test("disposes the registration and suppresses feedback from an in-flight checker", async () => {
    const { host, ctx, checker, checks } = fixture()
    const started = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    const cleanup = await registerCommentChecker(ctx, {}, {
      ...checker,
      async runCommentChecker(...args) {
        const result = await checker.runCommentChecker(...args)
        started.resolve()
        await finished.promise
        return result
      },
    })
    const inFlight = completed()
    const original = inFlight.result
    const task = host.dispatch("execute.after", inFlight)
    await Promise.race([started.promise, task.then(() => { throw new Error("checker never started") })])

    await cleanup?.()
    finished.resolve()
    await task
    const next = completed()
    const originalNext = next.result
    await host.dispatch("execute.after", next)

    expect(inFlight.result).toBe(original)
    expect(next.result).toBe(originalNext)
    expect(checks).toHaveLength(1)
  })
})
