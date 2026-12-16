import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/plugin"
import { CallID, Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { EDIT_ERROR_REMINDER } from "../hooks/edit-error-recovery"
import { registerEditErrorRecovery } from "./edit-error-recovery"
import { createToolHookTestHost } from "./tool-hook-test-host"

type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>
type Errored = Extract<AfterEvent, { status: "error" }>

const invocation = {
  tool: "edit",
  codemode: false,
  agent: Agent.ID.make("build"),
  sessionID: "session-edit" as AfterEvent["sessionID"],
  messageID: "message-edit" as AfterEvent["messageID"],
  id: CallID.make("call-edit"),
  input: { path: "fixture.ts", oldString: "before", newString: "after" },
}
const filePart = Object.freeze({ type: "file", uri: "file:///fixture.png", mime: "image/png" } as const)
const reminderMarker = "[EDIT ERROR - IMMEDIATE ACTION REQUIRED]"

function completed(content: Completed["result"]["content"], tool = invocation.tool): Completed {
  return { ...invocation, tool, status: "completed", result: { content } }
}

function errored(message: string, cause?: Error, tool = invocation.tool): Errored {
  return {
    ...invocation,
    tool,
    status: "error",
    error: cause === undefined ? new ToolError({ message }) : new ToolError({ message, error: cause }),
  }
}

async function dispatchWith(...args: [config?: OhMyOpenCodeConfig]) {
  const config = args.length === 0 ? {} : args[0]
  const host = createToolHookTestHost()
  const cleanup = await registerEditErrorRecovery({ tool: host.tool }, config)
  return {
    dispatch: (event: AfterEvent) => host.dispatch("execute.after", event),
    cleanup,
    host,
  }
}

describe("OpenCode 2 preview edit error recovery", () => {
  test.each([
    { label: "stock identical strings error", text: "No changes to apply: oldString and newString are identical." },
    {
      label: "stock missing oldString error",
      text: "Could not find oldString in existing.txt. It must match exactly, including whitespace and indentation.",
    },
    {
      label: "stock multiple matches error",
      text: "Found 2 matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.",
    },
    { label: "V1 different strings error", text: "Error: oldString and newString must be different" },
    { label: "V1 missing oldString error", text: "oldString not found in content" },
    { label: "V1 multiple matches error", text: "oldString found multiple times and requires more code context" },
  ])("#when completed edit output has $label #then it appends the exact V1 reminder once", async ({ text }) => {
    // given
    const event = completed(text)
    const original = event.result
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(event)
    const recovered = event.result.content
    await dispatch(event)

    // then
    expect(recovered).toBe(`${text}\n${EDIT_ERROR_REMINDER}`)
    expect(event.result.content).toBe(recovered)
    expect(event.result.output).toBe(original.output)
    expect(event.input).toBe(invocation.input)
    expect(recovered).toContain(reminderMarker)
    expect((recovered as string).split(reminderMarker)).toHaveLength(2)
    await cleanup?.()
  })

  test.each([
    "No changes to apply: oldString and newString are identical.",
    "Could not find oldString in existing.txt. It must match exactly, including whitespace and indentation.",
    "Found 2 matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.",
    "Error: oldString and newString must be different",
    "oldString not found in content",
    "oldString found multiple times and requires more code context",
  ])("#when stock edit error status message matches %s #then the reminder reaches the model error", async (message) => {
    // given
    const cause = new Error("native edit failure")
    const event = errored(message, cause)
    const originalError = event.error
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(event)
    await dispatch(event)

    // then
    expect(event.status).toBe("error")
    expect(event.error).toBe(originalError)
    expect(event.error.message).toBe(`${message}\n${EDIT_ERROR_REMINDER}`)
    expect(event.error.error).toBe(cause)
    await cleanup?.()
  })

  test("matches edit tool names case-insensitively like V1", async () => {
    // given
    const event = completed("Could not find oldString in fixture.ts.", "EDIT")
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(event)

    // then
    expect(event.result.content).toBe(`Could not find oldString in fixture.ts.\n${EDIT_ERROR_REMINDER}`)
    await cleanup?.()
  })

  test("appends to the matching text part while preserving media, structured output, and metadata", async () => {
    // given
    const first = Object.freeze({ type: "text", text: "Edit failed" } as const)
    const last = Object.freeze({ type: "text", text: "Could not find oldString in fixture.ts." } as const)
    const content = Object.freeze([first, filePart, last])
    const output = Object.freeze({ checksum: 42 })
    const metadata = Object.freeze({ status: "failed" })
    const result = Object.freeze({ content, output, metadata })
    const event = { ...completed(undefined), result }
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(event)
    const recovered = event.result

    // then
    expect(recovered.content).toEqual([
      first,
      filePart,
      { ...last, text: `${last.text}\n${EDIT_ERROR_REMINDER}` },
    ])
    expect(recovered.content?.[0]).toBe(first)
    expect(recovered.content?.[1]).toBe(filePart)
    expect(recovered.output).toBe(output)
    expect(recovered.metadata).toBe(metadata)
    expect(event.input).toBe(invocation.input)
    await cleanup?.()
  })

  test("keeps a reminder that already appears in another text part from being duplicated", async () => {
    // given
    const markerPart = Object.freeze({ type: "text", text: reminderMarker } as const)
    const result = Object.freeze({
      content: Object.freeze([{ type: "text", text: "Could not find oldString in fixture.ts." } as const, markerPart]),
    })
    const event = { ...completed(undefined), result }
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(event)

    // then
    expect(event.result).toBe(result)
    await cleanup?.()
  })

  test("uses the string output fallback when completed content is absent", async () => {
    // given
    const message = "oldString not found in content"
    const event = { ...completed(undefined), result: { output: message } }
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(event)

    // then
    expect(event.result.content).toBeUndefined()
    expect(event.result.output).toBe(`${message}\n${EDIT_ERROR_REMINDER}`)
    await cleanup?.()
  })

  test.each([
    { label: "non-edit tool", event: completed("oldString not found in content", "patch") },
    { label: "non-edit error tool", event: errored("oldString not found in content", undefined, "write") },
    { label: "successful edit", event: completed("Edited fixture.ts (1 replacement)") },
    { label: "undefined content", event: completed(undefined) },
    { label: "empty content", event: completed("") },
    { label: "empty array content", event: completed([]) },
    { label: "media-only content", event: completed([filePart]) },
    { label: "nonmatching tool error", event: errored("File is not writable") },
  ])("passes through $label without changing the result or error", async ({ event }) => {
    // given
    const originalResult = event.status === "completed" ? event.result : undefined
    const originalError = event.status === "error" ? event.error : undefined
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(event)

    // then
    if (event.status === "completed") expect(event.result).toBe(originalResult)
    else expect(event.error).toBe(originalError)
    await cleanup?.()
  })

  test.each([undefined, { disabled_hooks: ["edit-error-recovery"] }] satisfies (OhMyOpenCodeConfig | undefined)[])(
    "#when config is %j #then preview setup does not register the hook",
    async (config) => {
      // given
      const event = completed("oldString not found in content")
      const original = event.result
      const { dispatch, cleanup, host } = await dispatchWith(config)

      // when
      await dispatch(event)

      // then
      expect(cleanup).toBeUndefined()
      expect(host.registered("execute.after")).toBe(0)
      expect(event.result).toBe(original)
    },
  )

  test("treats disabled_hooks names case-sensitively and disposes on cleanup", async () => {
    // given
    const event = completed("oldString not found in content")
    const { dispatch, cleanup, host } = await dispatchWith(
      unsafeTestValue<OhMyOpenCodeConfig>({ disabled_hooks: ["EDIT-ERROR-RECOVERY"] }),
    )
    expect(host.registered("execute.after")).toBe(1)

    // when
    await dispatch(event)
    await cleanup?.()
    const afterCleanup = completed("oldString not found in content")
    const original = afterCleanup.result
    await dispatch(afterCleanup)

    // then
    expect(event.result.content).toBe(`oldString not found in content\n${EDIT_ERROR_REMINDER}`)
    expect(afterCleanup.result).toBe(original)
    expect(host.registered("execute.after")).toBe(0)
  })
})
