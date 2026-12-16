import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/plugin"
import { CallID, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { registerQuestionLabelTruncator } from "./question-label-truncator"
import { createToolHookTestHost } from "./tool-hook-test-host"

type BeforeEvent = ToolHooks["execute.before"]

const longLabel = "This is a very long label that exceeds thirty characters"
const exactLabel = "Exactly thirty chars here!!!!!"

function before(tool: string, input: unknown): BeforeEvent {
  return {
    tool,
    input,
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID: "session-question" as BeforeEvent["sessionID"],
    messageID: "message-question" as BeforeEvent["messageID"],
    id: CallID.make("call-question"),
  }
}

function questionInput(label = longLabel, extra: Record<string, unknown> = {}) {
  return {
    questions: [
      {
        question: "Choose an option",
        header: "Header",
        options: [{ label, description: "A long option" }],
        ...extra,
      },
    ],
  }
}

async function dispatchWith(...args: [config?: OhMyOpenCodeConfig]) {
  const config = args.length === 0 ? {} : args[0]
  const host = createToolHookTestHost()
  const cleanup = await registerQuestionLabelTruncator({ tool: host.tool }, config)
  return {
    dispatch: (event: BeforeEvent) => host.dispatch("execute.before", event),
    cleanup,
    host,
  }
}

describe("OpenCode 2 preview question label truncator", () => {
  test("#given stock question input with frozen nested args #when labels exceed 30 chars #then it replaces input without mutating originals", async () => {
    // given
    const originalQuestions = Object.freeze([
      Object.freeze({
        question: "Pick one",
        header: "Pick",
        multiple: true,
        options: Object.freeze([
          Object.freeze({ label: longLabel, description: "A long option" }),
          Object.freeze({ label: "Short label", description: "A short option" }),
        ]),
      }),
    ])
    const input = Object.freeze({ questions: originalQuestions })
    const event = before("question", input)
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(event)

    // then
    expect(event.input).not.toBe(input)
    expect(event.input).toEqual({
      questions: [
        {
          question: "Pick one",
          header: "Pick",
          multiple: true,
          options: [
            { label: "This is a very long label t...", description: "A long option" },
            { label: "Short label", description: "A short option" },
          ],
        },
      ],
    })
    expect(originalQuestions[0]?.options[0]?.label).toBe(longLabel)
    await cleanup?.()
  })

  test("preserves labels at or under 30 characters and leaves the input object untouched", async () => {
    // given
    expect(exactLabel.length).toBe(30)
    const shortInput = questionInput("Short label")
    const exactInput = questionInput(exactLabel)
    const shortEvent = before("question", shortInput)
    const exactEvent = before("question", exactInput)
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(shortEvent)
    await dispatch(exactEvent)

    // then
    expect(shortEvent.input).toBe(shortInput)
    expect(exactEvent.input).toBe(exactInput)
    expect((shortEvent.input as typeof shortInput).questions[0]?.options[0]?.label).toBe("Short label")
    expect((exactEvent.input as typeof exactInput).questions[0]?.options[0]?.label).toBe(exactLabel)
    await cleanup?.()
  })

  test("truncates multiple questions and options and retains header, multiple, and description fields", async () => {
    // given
    const input = {
      questions: [
        {
          question: "Q1",
          header: "H1",
          multiple: true,
          options: [
            { label: "Very long label number one that needs truncation", description: "d1" },
            { label: "Short", description: "d2" },
          ],
        },
        {
          question: "Q2",
          header: "H2",
          options: [{ label: "Another extremely long label for testing purposes", description: "d3" }],
        },
      ],
    }
    const event = before("question", input)
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(event)

    // then
    const output = event.input as typeof input
    expect(output.questions[0]?.options[0]?.label).toBe("Very long label number one ...")
    expect(output.questions[0]?.options[0]?.label.length).toBeLessThanOrEqual(30)
    expect(output.questions[0]?.options[1]?.label).toBe("Short")
    expect(output.questions[0]?.header).toBe("H1")
    expect(output.questions[0]?.multiple).toBe(true)
    expect(output.questions[1]?.options[0]?.label).toBe("Another extremely long labe...")
    expect(output.questions[1]?.options[0]?.label.length).toBeLessThanOrEqual(30)
    expect(input.questions[0]?.options[0]?.label).toBe("Very long label number one that needs truncation")
    await cleanup?.()
  })

  test.each(["question", "QUESTION", "AskUserQuestion", "ask_user_question"])(
    "truncates labels for the %s tool name",
    async (tool) => {
      // given
      const event = before(tool, questionInput())
      const { dispatch, cleanup } = await dispatchWith()

      // when
      await dispatch(event)

      // then
      const output = event.input as ReturnType<typeof questionInput>
      expect(output.questions[0]?.options[0]?.label).toBe("This is a very long label t...")
      await cleanup?.()
    },
  )

  test.each([
    { label: "non-question tool", tool: "Bash", input: { command: "echo hello" } },
    { label: "null input", tool: "question", input: null },
    { label: "string input", tool: "question", input: "not-an-object" },
    { label: "missing questions", tool: "question", input: { prompt: "no questions" } },
    { label: "non-array questions", tool: "question", input: { questions: "nope" } },
    {
      label: "malformed question entries",
      tool: "question",
      input: { questions: [null, "question", { question: "Q", options: "nope" }, { question: "Q2" }] },
    },
    {
      label: "non-string option labels",
      tool: "question",
      input: { questions: [{ question: "Q", options: [null, { label: 42 }, { label: "ok" }] }] },
    },
  ])("passes through $label without throwing or replacing input", async ({ tool, input }) => {
    // given
    const event = before(tool, input)
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(event)

    // then
    expect(event.input).toBe(input)
    await cleanup?.()
  })

  test("truncates valid labels while preserving malformed sibling entries", async () => {
    // given
    const invalidOption = { label: 42, description: "bad" }
    const input = {
      questions: [
        null,
        "question",
        {
          question: "Q",
          options: [null, invalidOption, { label: longLabel, description: "long" }],
        },
      ],
    }
    const event = before("question", input)
    const { dispatch, cleanup } = await dispatchWith()

    // when
    await dispatch(event)

    // then
    const output = event.input as { questions: [null, string, { question: string; options: unknown[] }] }
    expect(output.questions[0]).toBeNull()
    expect(output.questions[1]).toBe("question")
    expect(output.questions[2].options[0]).toBeNull()
    expect(output.questions[2].options[1]).toBe(invalidOption)
    expect(output.questions[2].options[2]).toEqual({ label: "This is a very long label t...", description: "long" })
    const originalLongOption = input.questions[2]?.options?.[2] as { label?: string } | null | undefined
    expect(originalLongOption?.label).toBe(longLabel)
    await cleanup?.()
  })

  test.each([undefined, { disabled_hooks: ["question-label-truncator"] }] satisfies (OhMyOpenCodeConfig | undefined)[])(
    "#when config is %j #then preview setup does not register the hook",
    async (config) => {
      // given
      const input = questionInput()
      const event = before("question", input)
      const { dispatch, cleanup, host } = await dispatchWith(config)

      // when
      await dispatch(event)

      // then
      expect(cleanup).toBeUndefined()
      expect(host.registered("execute.before")).toBe(0)
      expect(event.input).toBe(input)
    },
  )

  test("treats disabled_hooks names case-sensitively", async () => {
    // given
    const config = unsafeTestValue<OhMyOpenCodeConfig>({ disabled_hooks: ["QUESTION-LABEL-TRUNCATOR"] })
    const event = before("question", questionInput())
    const { dispatch, cleanup, host } = await dispatchWith(config)

    // when
    await dispatch(event)

    // then
    expect(host.registered("execute.before")).toBe(1)
    expect((event.input as ReturnType<typeof questionInput>).questions[0]?.options[0]?.label).toBe(
      "This is a very long label t...",
    )
    await cleanup?.()
  })

  test("disposes the before hook on cleanup", async () => {
    // given
    const { dispatch, cleanup, host } = await dispatchWith()
    const activeEvent = before("question", questionInput())
    await dispatch(activeEvent)

    // when
    await cleanup?.()
    const afterCleanup = before("question", questionInput())
    const original = afterCleanup.input
    await dispatch(afterCleanup)

    // then
    expect((activeEvent.input as ReturnType<typeof questionInput>).questions[0]?.options[0]?.label).toBe(
      "This is a very long label t...",
    )
    expect(afterCleanup.input).toBe(original)
    expect(host.registered("execute.before")).toBe(0)
  })
})
