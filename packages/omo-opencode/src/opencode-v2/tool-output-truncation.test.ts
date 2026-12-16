import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/plugin"
import { CallID, Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { createToolHookTestHost } from "./tool-hook-test-host"
import { registerToolOutputTruncation } from "./tool-output-truncation"

type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>

const invocation = {
  tool: "webfetch",
  codemode: false,
  agent: Agent.ID.make("build"),
  sessionID: "session-fixture" as AfterEvent["sessionID"],
  messageID: "message-fixture" as AfterEvent["messageID"],
  id: CallID.make("call-fixture"),
  input: { url: "https://fixture.invalid/" },
}
const notice = "\n\n[Output truncated due to context window limit]"
const large = "x".repeat(40_001)
const file = Object.freeze({ type: "file", uri: "file:///fixture.png", mime: "image/png" } as const)

function completed(content: Completed["result"]["content"], tool = invocation.tool): Completed {
  return { ...invocation, tool, status: "completed", result: { content } }
}

async function dispatchWith(config: OhMyOpenCodeConfig = {}) {
  const host = createToolHookTestHost()
  await registerToolOutputTruncation(host, config)
  return (event: AfterEvent) => host.dispatch("execute.after", event)
}

describe("OpenCode 2 completed tool output truncation", () => {
  test("keeps the webfetch cap without splitting an emoji or rewriting the same result twice", async () => {
    // given
    const prefix = "界".repeat(40_000 - notice.length - 1)
    const event = completed(`${prefix}😀${large}`, "WebFetch")
    const dispatch = await dispatchWith()

    // when
    await dispatch(event)
    const first = event.result
    await dispatch(event)

    // then
    expect(first.content === `${prefix}${notice}`).toBe(true)
    expect(event.result).toBe(first)
  })

  test("shares one budget across text parts and preserves media, structured output, and call identity", async () => {
    // given
    const first = Object.freeze({ type: "text", text: "a".repeat(25_000) } as const)
    const second = Object.freeze({ type: "text", text: "b".repeat(20_000) } as const)
    const metadata = Object.freeze({ source: "fixture" })
    const output = Object.freeze({ checksum: 42 })
    const result = Object.freeze({
      content: Object.freeze([first, file, second, { type: "text", text: "past cut" } as const, file]),
      output,
      metadata,
    })
    const event = { ...completed(undefined), result }
    const dispatch = await dispatchWith()

    // when
    await dispatch(event)

    // then
    expect(event).toMatchObject({ ...invocation, status: "completed" })
    expect(event.input).toBe(invocation.input)
    expect(event.result.output).toBe(output)
    expect(event.result.metadata).toBe(metadata)
    expect(event.result.content?.[0]).toBe(first)
    expect(event.result.content?.[1]).toBe(file)
    expect(event.result.content?.[2]).toEqual({ type: "text", text: `${"b".repeat(15_000 - notice.length)}${notice}` })
    expect(event.result.content?.[3]).toBe(file)
    expect(event.result.content).toHaveLength(4)
  })

  test("bounds the retained header when a first line alone exceeds the webfetch cap", async () => {
    // given
    const event = completed(`${large}\nsecond line\nthird line\nfourth line`)
    const dispatch = await dispatchWith()

    // when
    await dispatch(event)

    // then
    const text = event.result.content
    expect(text?.length).toBeLessThanOrEqual(40_000)
    expect(typeof text === "string" && text.startsWith("x") && !text.includes("fourth line")).toBe(true)
  })

  test.each([
    { label: "at the webfetch threshold", event: completed("x".repeat(40_000)) },
    { label: "under the default cap", event: completed(large, "grep") },
    { label: "ineligible by default", event: completed(large.repeat(6), "custom") },
    { label: "nested Code Mode", event: { ...completed(large), codemode: true } },
    { label: "media only", event: completed([file]) },
    { label: "V1 notice already present", event: completed(`${large}\n\n[2 more lines truncated due to context window limit]`) },
    { label: "native truncation already reported", event: { ...completed(large), result: { content: large, metadata: { truncated: true } } } },
  ])("passes through completed results $label", async ({ event }) => {
    const result = event.result
    await (await dispatchWith())(event)
    expect(event.result).toBe(result)
  })

  test("truncates oversized text that quotes a legacy notice before the end", async () => {
    // given
    const header = `Troubleshooting: the following notice can appear.${notice}`
    const event = completed(`${header}\n${large}\nEnd of document`)

    // when
    await (await dispatchWith())(event)

    // then
    expect(event.result.content?.length).toBeLessThanOrEqual(40_000)
    expect(event.result.content).toBe(`${header}\n\n[2 more lines truncated due to context window limit]`)
  })

  test("includes otherwise unlisted direct tools only when truncate_all_tool_outputs is set", async () => {
    const event = completed(large.repeat(6), "toString")
    await (await dispatchWith({ experimental: { truncate_all_tool_outputs: true } }))(event)
    expect(event.result.content?.length).toBe(200_000)
  })

  test("preserves error status and the original error cause", async () => {
    const cause = new Error(large)
    const error = new ToolError({ message: large, error: cause })
    const event: AfterEvent = { ...invocation, status: "error", error }
    await (await dispatchWith())(event)
    expect(event.status).toBe("error")
    expect(event.error).toBe(error)
    expect(event.error.error).toBe(cause)
  })
})
