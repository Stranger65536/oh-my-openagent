import { describe, expect, test } from "bun:test"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool"
import { JSON_ERROR_REMINDER, JSON_ERROR_TOOL_EXCLUDE_LIST } from "../hooks/json-error-recovery"
import { applyJsonErrorRecovery, registerJsonErrorRecovery } from "./json-error-recovery"

type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>

const invocation = {
  tool: "edit",
  codemode: false,
  agent: Agent.ID.make("build"),
  sessionID: "session-fixture" as AfterEvent["sessionID"],
  messageID: "message-fixture" as AfterEvent["messageID"],
  id: CallID.make("call-fixture"),
  input: { path: "fixture.json" },
}
const parseError = "Invalid JSON: missing brace"
const filePart = { type: "file", uri: "file:///fixture.png", mime: "image/png", name: parseError } as const

function completed(content: Completed["result"]["content"], tool = invocation.tool): Completed {
  return { ...invocation, tool, status: "completed", result: { content } }
}

describe("OpenCode 2 JSON error recovery", () => {
  test.each([
    "JSON Parse Error",
    "Failed to Parse JSON",
    "Invalid JSON",
    "Malformed JSON",
    "Unexpected End of JSON Input",
    "SyntaxError: Unexpected Token ',' in JSON",
    "JSON body expected '}'",
    "JSON body encountered unexpected EOF",
  ])("appends the exact V1 reminder to matching string content: %s", (text) => {
    // given
    const event = completed(text)

    // when
    const recovered = applyJsonErrorRecovery(event)

    // then
    expect(recovered).toEqual({ ...event, result: { content: `${text}\n${JSON_ERROR_REMINDER}` } })
    expect(event.result.content).toBe(text)
    expect(applyJsonErrorRecovery(recovered)).toBe(recovered)
  })

  test.each([...JSON_ERROR_TOOL_EXCLUDE_LIST])("ignores the excluded tool %s in lower and upper case", (tool) => {
    // given
    const lower = completed(parseError, tool)
    const upper = completed(parseError, tool.toUpperCase())

    // when / then
    expect(applyJsonErrorRecovery(lower)).toBe(lower)
    expect(applyJsonErrorRecovery(upper)).toBe(upper)
  })

  test("appends once across matching text parts and preserves the invocation, files, and structured result", () => {
    // given
    const first = Object.freeze({ type: "text", text: "Malformed JSON" } as const)
    const last = Object.freeze({ type: "text", text: parseError } as const)
    const content = Object.freeze([first, filePart, last])
    const output = { retryable: true }
    const metadata = { status: "parse-failed" }
    const event = Object.freeze({
      ...completed(content),
      result: Object.freeze({ content, output, metadata }),
    })

    // when
    const recovered = applyJsonErrorRecovery(event)

    // then
    expect(recovered).toEqual({
      ...event,
      result: {
        content: [first, filePart, { ...last, text: `${parseError}\n${JSON_ERROR_REMINDER}` }],
        output,
        metadata,
      },
    })
    if (recovered.status !== "completed") throw new Error("Expected a completed tool result")
    expect(recovered.result.output).toBe(output)
    expect(recovered.result.metadata).toBe(metadata)
    expect(recovered.result.content?.[1]).toBe(filePart)
    expect(applyJsonErrorRecovery(recovered)).toBe(recovered)
  })

  test("honors the V1 marker even when it is in a different text part", () => {
    // given
    const marker = "[JSON PARSE ERROR - IMMEDIATE ACTION REQUIRED]"
    const event = completed([{ type: "text", text: parseError }, { type: "text", text: marker }])

    // when / then
    expect(applyJsonErrorRecovery(event)).toBe(event)
  })

  const ignoredContent: Completed["result"]["content"][] = [
    "",
    "Template failed: expected '}' before newline",
    undefined,
    [],
    [filePart],
    [{ type: "text", text: "" }, { type: "text", text: "Success" }],
  ]
  test.each(ignoredContent.map((content) => ({ content })))(
    "ignores empty, non-text, and nonmatching content (%#)",
    ({ content }) => {
      // given
      const event = completed(content)
      event.result = { ...event.result, output: parseError, metadata: { message: parseError } }

      // when / then
      expect(applyJsonErrorRecovery(event)).toBe(event)
    },
  )

  test("leaves failed tool events and their error causes untouched", () => {
    // given
    const cause = new SyntaxError(parseError)
    const error = new ToolError({ message: parseError, error: cause })
    const event: AfterEvent = { ...invocation, status: "error", error }

    // when / then
    expect(applyJsonErrorRecovery(event)).toBe(event)
    expect(error.error).toBe(cause)
  })

  test("does not touch the tool host when validated config is unavailable", async () => {
    // given
    const ctx = {} as Plugin.Context

    // when / then
    expect(await registerJsonErrorRecovery(ctx, undefined)).toBeUndefined()
  })
})
