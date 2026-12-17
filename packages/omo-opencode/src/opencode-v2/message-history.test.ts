import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { INTERRUPTED_TOOL_ERROR } from "../hooks/tool-pair-validator/tool-result-repair"
import { createMcpTestHost } from "./mcp-test-host"
import { registerMessageHistoryValidation, sanitizeMessageHistory } from "./message-history"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type ContextEvent = SessionHooks["context"]
type ContextMessage = ContextEvent["messages"][number]

type MessageOptions = {
  id?: string
  metadata?: Record<string, unknown>
  native?: Record<string, Record<string, unknown>>
}

function user(text: string, options: MessageOptions = {}): ContextMessage {
  return unsafeTestValue<ContextMessage>({
    role: "user",
    ...(options.id ? { id: options.id } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
    content: [{ type: "text", text }],
  })
}

function assistant(content: unknown[], options: MessageOptions = {}): ContextMessage {
  return unsafeTestValue<ContextMessage>({
    role: "assistant",
    ...(options.id ? { id: options.id } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
    ...(options.native ? { native: options.native } : {}),
    content,
  })
}

function tool(content: unknown[]): ContextMessage {
  return unsafeTestValue<ContextMessage>({ role: "tool", content })
}

function toolCall(id: string, name = "read", extra: Record<string, unknown> = {}) {
  return {
    type: "tool-call",
    id,
    name,
    input: { path: "fixture.ts" },
    providerExecuted: false,
    providerMetadata: { openai: { itemId: `fc_${id}` } },
    ...extra,
  }
}

function toolResult(id: string, name = "read", extra: Record<string, unknown> = {}) {
  return {
    type: "tool-result",
    id,
    name,
    result: { type: "text", value: "ok" },
    providerExecuted: false,
    providerMetadata: { openai: { itemId: `fc_${id}` } },
    ...extra,
  }
}

function interruptedResult(id: string, name = "read", extra: Record<string, unknown> = {}) {
  return {
    type: "tool-result",
    id,
    name,
    result: { type: "error", value: INTERRUPTED_TOOL_ERROR },
    providerExecuted: false,
    ...extra,
  }
}

function contextEvent(messages: ContextMessage[], sessionID = "ses_main"): ContextEvent {
  return unsafeTestValue<ContextEvent>({
    sessionID,
    agent: "build",
    model: { providerID: "openai", id: "gpt-test" },
    system: [],
    messages,
    options: {},
    tools: {},
  })
}

function createContextHost(options: { parentID?: string; failGet?: boolean } = {}) {
  const handlers = new Set<(event: ContextEvent) => void | Promise<void>>()
  let getCalls = 0
  const session = {
    async hook<Name extends keyof SessionHooks>(
      name: Name,
      handler: (event: SessionHooks[Name]) => void | Promise<void>,
    ) {
      if (name !== "context") throw new Error(`Unexpected session hook: ${name}`)
      const callback = handler as (event: ContextEvent) => void | Promise<void>
      handlers.add(callback)
      return {
        async dispose() {
          handlers.delete(callback)
        },
      }
    },
    async get({ sessionID }: { sessionID: string }) {
      getCalls += 1
      if (options.failGet) throw new Error("session lookup failed")
      return unsafeTestValue<Awaited<ReturnType<Plugin.Context["session"]["get"]>>>({
        id: sessionID,
        projectID: "project-fixture",
        location: { directory: "/fixture" },
        time: { created: 0, updated: 0 },
        ...(options.parentID ? { parentID: options.parentID } : {}),
      })
    },
    async context() {
      return []
    },
  } as unknown as Plugin.Context["session"]
  return {
    session,
    async dispatch(event: ContextEvent) {
      for (const handler of [...handlers]) await handler(event)
    },
    registered() {
      return handlers.size
    },
    getCalls() {
      return getCalls
    },
  }
}

describe("OpenCode 2 message history sanitizer", () => {
  test("settles an unpaired tool call while preserving paired calls, order, ids, and metadata", () => {
    // given
    const pairedCall = toolCall("call_kept")
    const unpairedCall = toolCall("call_missing")
    const pairedResult = toolResult("call_kept")
    const assistantMessage = assistant([{ type: "text", text: "working" }, unpairedCall, pairedCall], {
      id: "msg_assistant",
      metadata: { source: "fixture" },
      native: { openai: { itemId: "msg_1" } },
    })
    const toolMessage = tool([pairedResult])
    const messages = [
      user("run tools", { id: "msg_user" }),
      assistantMessage,
      toolMessage,
      assistant([{ type: "text", text: "done" }]),
    ]

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.changed).toBe(true)
    expect(result.issues.unpairedToolCalls).toEqual([
      { callID: "call_missing", name: "read", messageIndex: 1, messageID: "msg_assistant" },
    ])
    expect(result.issues.orphanToolResults).toEqual([])
    expect(result.issues.emptyAssistantMessages).toEqual([])
    expect(result.messages).toHaveLength(5)
    expect(result.messages[0]).toBe(messages[0])
    expect(result.messages[1]).toBe(assistantMessage)
    expect(result.messages[2]).toBe(toolMessage)
    expect(result.messages[3]).toEqual(tool([interruptedResult("call_missing")]))
    expect(result.messages[4]).toBe(messages[3])
    const kept = result.messages[1]
    expect(kept.id).toBe("msg_assistant")
    expect(kept.metadata).toEqual({ source: "fixture" })
    expect(unsafeTestValue<{ native?: unknown }>(kept).native).toEqual({ openai: { itemId: "msg_1" } })
    expect(kept.content).toEqual([{ type: "text", text: "working" }, unpairedCall, pairedCall])
    expect(kept.content[1]).toBe(unpairedCall)
    expect(kept.content[2]).toBe(pairedCall)
    expect(unpairedCall.providerMetadata).toEqual({ openai: { itemId: "fc_call_missing" } })
    expect(pairedCall.providerMetadata).toEqual({ openai: { itemId: "fc_call_kept" } })
  })

  test("keeps assistant turns holding unpaired calls and settles each with an interrupted error result", () => {
    // given
    const firstCall = toolCall("call_missing")
    const secondCall = toolCall("call_missing_two")
    const firstAssistant = assistant([firstCall], { id: "msg_tool_only" })
    const secondAssistant = assistant([secondCall, { type: "text", text: "" }], { id: "msg_tool_and_empty_text" })
    const messages = [user("continue"), firstAssistant, secondAssistant, user("next")]

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.changed).toBe(true)
    expect(result.issues.unpairedToolCalls.map((issue) => issue.callID)).toEqual(["call_missing", "call_missing_two"])
    expect(result.issues.emptyAssistantMessages).toEqual([])
    expect(result.messages).toHaveLength(6)
    expect(result.messages[1]).toBe(firstAssistant)
    expect(result.messages[2]).toEqual(tool([interruptedResult("call_missing")]))
    expect(result.messages[3]).toBe(secondAssistant)
    expect(result.messages[4]).toEqual(tool([interruptedResult("call_missing_two")]))
    expect(result.messages[5]).toBe(messages[3])
  })

  test("preserves call input and namespace on the settled interrupted tool result", () => {
    // given
    expect(INTERRUPTED_TOOL_ERROR).toBe("[Tool execution was interrupted before it produced output]")
    const call = toolCall("call_ns", "read", { input: { path: "nested/file.ts", limit: 7 }, namespace: "workspace" })
    const assistantMessage = assistant([call], { id: "msg_ns" })
    const messages = [user("run"), assistantMessage]

    // when
    const first = sanitizeMessageHistory(messages)
    const second = sanitizeMessageHistory(first.messages)

    // then
    expect(first.messages[1]).toBe(assistantMessage)
    expect(first.messages[2]).toEqual(tool([interruptedResult("call_ns", "read", { namespace: "workspace" })]))
    expect(unsafeTestValue<{ input: unknown }>(first.messages[1].content[0]).input).toEqual({
      path: "nested/file.ts",
      limit: 7,
    })
    expect(second.changed).toBe(false)
    expect(second.messages).toBe(first.messages)
    expect(second.issues).toEqual({ unpairedToolCalls: [], orphanToolResults: [], emptyAssistantMessages: [] })
  })

  test("appends synthetic results after existing contiguous results in call order and drops orphan results", () => {
    // given
    const callA = toolCall("call_a")
    const callB = toolCall("call_b")
    const callC = toolCall("call_c")
    const existing = tool([toolResult("call_b"), toolResult("call_orphan")])
    const orphanOnly = tool([toolResult("call_orphan_two")])
    const messages = [
      user("run"),
      assistant([callA, callB, callC], { id: "msg_multi" }),
      existing,
      orphanOnly,
      assistant([{ type: "text", text: "done" }]),
    ]

    // when
    const first = sanitizeMessageHistory(messages)
    const second = sanitizeMessageHistory(first.messages)

    // then
    expect(first.changed).toBe(true)
    expect(first.issues.unpairedToolCalls.map(({ callID }) => callID)).toEqual(["call_a", "call_c"])
    expect(first.issues.orphanToolResults).toEqual([
      { callID: "call_orphan", name: "read", messageIndex: 2 },
      { callID: "call_orphan_two", name: "read", messageIndex: 3 },
    ])
    expect(first.messages).toHaveLength(5)
    expect(first.messages[1].content).toEqual([callA, callB, callC])
    expect(first.messages[2].content).toEqual([toolResult("call_b")])
    expect(first.messages[2].content[0]).toBe(existing.content[0])
    expect(first.messages[3]).toEqual(tool([interruptedResult("call_a"), interruptedResult("call_c")]))
    expect(first.messages[4]).toBe(messages[4])
    expect(second.changed).toBe(false)
    expect(second.messages).toBe(first.messages)
    expect(second.issues).toEqual({ unpairedToolCalls: [], orphanToolResults: [], emptyAssistantMessages: [] })
  })

  test("settles unpaired calls independently per assistant turn without pairing across non-tool messages", () => {
    // given
    const messages = [
      user("first"),
      assistant([toolCall("call_one")], { id: "msg_one" }),
      user("middle"),
      assistant([toolCall("call_two")], { id: "msg_two" }),
      assistant([{ type: "text", text: "tail" }]),
    ]

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.messages).toHaveLength(7)
    expect(result.messages[1]).toBe(messages[1])
    expect(result.messages[2]).toEqual(tool([interruptedResult("call_one")]))
    expect(result.messages[3]).toBe(messages[2])
    expect(result.messages[4]).toBe(messages[3])
    expect(result.messages[5]).toEqual(tool([interruptedResult("call_two")]))
    expect(result.messages[6]).toBe(messages[4])
    expect(result.issues.unpairedToolCalls.map(({ callID, messageID }) => ({ callID, messageID }))).toEqual([
      { callID: "call_one", messageID: "msg_one" },
      { callID: "call_two", messageID: "msg_two" },
    ])
  })

  test("leaves an empty tool message attached to an unchanged assistant turn", () => {
    // given
    const assistantMessage = assistant([{ type: "text", text: "working" }])
    const malformedTool = tool([])
    const messages = [user("run"), assistantMessage, malformedTool]

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.changed).toBe(false)
    expect(result.messages).toBe(messages)
    expect(result.messages[2]).toBe(malformedTool)
  })

  test("removes orphan tool results, rebuilds mixed tool messages, and drops emptied tool messages", () => {
    // given
    const messages = [
      user("run"),
      assistant([toolCall("call_kept")]),
      tool([toolResult("call_kept"), toolResult("call_orphan")]),
      tool([toolResult("call_orphan_two")]),
      assistant([{ type: "text", text: "done" }]),
    ]

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.issues.orphanToolResults).toEqual([
      { callID: "call_orphan", name: "read", messageIndex: 2 },
      { callID: "call_orphan_two", name: "read", messageIndex: 3 },
    ])
    expect(result.messages).toHaveLength(4)
    expect(result.messages[2].content).toEqual([toolResult("call_kept")])
    expect(result.messages[2].content[0]).toBe(messages[2].content[0])
    expect(result.messages[3]).toBe(messages[4])
  })

  test("drops a leading tool message as orphan results and does not pair across a non-tool message", () => {
    // given
    const leading = [tool([toolResult("call_leading")]), user("hello")]
    const separated = [
      user("run"),
      assistant([toolCall("call_late")]),
      user("intervening"),
      tool([toolResult("call_late")]),
    ]

    // when
    const leadingResult = sanitizeMessageHistory(leading)
    const separatedResult = sanitizeMessageHistory(separated)

    // then
    expect(leadingResult.issues.orphanToolResults.map((issue) => issue.callID)).toEqual(["call_leading"])
    expect(leadingResult.messages).toEqual([leading[1]])
    expect(separatedResult.issues.unpairedToolCalls.map((issue) => issue.callID)).toEqual(["call_late"])
    expect(separatedResult.issues.orphanToolResults.map((issue) => issue.callID)).toEqual(["call_late"])
    expect(separatedResult.messages).toHaveLength(4)
    expect(separatedResult.messages[0]).toBe(separated[0])
    expect(separatedResult.messages[1]).toBe(separated[1])
    expect(separatedResult.messages[2]).toEqual(tool([interruptedResult("call_late")]))
    expect(separatedResult.messages[3]).toBe(separated[2])
  })

  test("preserves provider-executed tool calls and results without local tool messages", () => {
    // given
    const hostedCall = toolCall("hosted_1", "web_search", { providerExecuted: true })
    const hostedResult = toolResult("hosted_1", "web_search", { providerExecuted: true })
    const hostedAssistant = assistant([hostedCall, hostedResult], { id: "msg_hosted" })
    const messages = [user("search"), hostedAssistant]

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.changed).toBe(false)
    expect(result.issues).toEqual({ unpairedToolCalls: [], orphanToolResults: [], emptyAssistantMessages: [] })
    expect(result.messages).toBe(messages)
    expect(result.messages[1]).toBe(hostedAssistant)
  })

  test("preserves provider-executed tool results in standalone tool messages", () => {
    // given
    const hostedResult = toolResult("hosted_1", "web_search", { providerExecuted: true })
    const hostedTool = tool([hostedResult])
    const standalone = [user("search"), hostedTool]
    const hostedCall = toolCall("hosted_1", "web_search", { providerExecuted: true })
    const hostedAssistant = assistant([hostedCall, { type: "text", text: "searched" }], { id: "msg_hosted" })
    const afterAssistant = [user("search"), hostedAssistant, tool([hostedResult])]

    // when
    const first = sanitizeMessageHistory(standalone)
    const second = sanitizeMessageHistory(afterAssistant)

    // then
    expect(first.changed).toBe(false)
    expect(first.messages).toBe(standalone)
    expect(first.messages[1]).toBe(hostedTool)
    expect(first.issues).toEqual({ unpairedToolCalls: [], orphanToolResults: [], emptyAssistantMessages: [] })
    expect(second.changed).toBe(false)
    expect(second.messages).toBe(afterAssistant)
    expect(second.messages[2].content[0]).toBe(hostedResult)
    expect(second.issues).toEqual({ unpairedToolCalls: [], orphanToolResults: [], emptyAssistantMessages: [] })
  })

  test("preserves provider-executed results mixed with non-provider orphan results and drops emptied tool messages", () => {
    // given
    const localResult = toolResult("call_kept")
    const hostedResult = toolResult("hosted_1", "web_search", { providerExecuted: true })
    const orphanResult = toolResult("call_orphan")
    const orphanOnly = toolResult("call_orphan_two")
    const assistantMessage = assistant([{ type: "text", text: "working" }, toolCall("call_kept")], {
      id: "msg_assistant",
    })
    const mixedTool = tool([localResult, hostedResult, orphanResult])
    const orphanTool = tool([orphanOnly])
    const messages = [user("run"), assistantMessage, mixedTool, orphanTool, assistant([{ type: "text", text: "done" }])]
    const snapshot = structuredClone(messages)

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.changed).toBe(true)
    expect(result.issues.unpairedToolCalls).toEqual([])
    expect(result.issues.orphanToolResults).toEqual([
      { callID: "call_orphan", name: "read", messageIndex: 2 },
      { callID: "call_orphan_two", name: "read", messageIndex: 3 },
    ])
    expect(result.messages).toHaveLength(4)
    expect(result.messages[0]).toBe(messages[0])
    expect(result.messages[1]).toBe(assistantMessage)
    expect(result.messages[2]).not.toBe(mixedTool)
    expect(result.messages[2].content).toEqual([localResult, hostedResult])
    expect(result.messages[2].content[0]).toBe(localResult)
    expect(result.messages[2].content[1]).toBe(hostedResult)
    expect(result.messages[3]).toBe(messages[4])
    expect(messages).toEqual(snapshot)
  })

  test("preserves standalone provider-executed results mixed with non-provider orphans in order", () => {
    // given
    const hostedFirst = toolResult("hosted_1", "web_search", { providerExecuted: true })
    const orphan = toolResult("call_orphan")
    const hostedSecond = toolResult("hosted_2", "web_search", { providerExecuted: true })
    const mixedTool = tool([hostedFirst, orphan, hostedSecond])
    const messages = [user("search"), mixedTool]

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.changed).toBe(true)
    expect(result.issues.unpairedToolCalls).toEqual([])
    expect(result.issues.orphanToolResults).toEqual([{ callID: "call_orphan", name: "read", messageIndex: 1 }])
    expect(result.messages).toHaveLength(2)
    expect(result.messages[1]).not.toBe(mixedTool)
    expect(result.messages[1].content).toEqual([hostedFirst, hostedSecond])
    expect(result.messages[1].content[0]).toBe(hostedFirst)
    expect(result.messages[1].content[1]).toBe(hostedSecond)
    expect(mixedTool.content).toEqual([hostedFirst, orphan, hostedSecond])
  })

  test("settles a local tool call sharing an id with a provider-executed result without touching the hosted result", () => {
    // given
    const assistantMessage = assistant([{ type: "text", text: "working" }, toolCall("call_shared")], {
      id: "msg_assistant",
    })
    const providerResult = toolResult("call_shared", "web_search", { providerExecuted: true })
    const toolMessage = tool([providerResult])
    const messages = [user("run"), assistantMessage, toolMessage]

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.changed).toBe(true)
    expect(result.issues.unpairedToolCalls).toEqual([
      { callID: "call_shared", name: "read", messageIndex: 1, messageID: "msg_assistant" },
    ])
    expect(result.issues.orphanToolResults).toEqual([])
    expect(result.messages).toHaveLength(4)
    expect(result.messages[1]).toBe(assistantMessage)
    expect(result.messages[2]).toBe(toolMessage)
    expect(result.messages[2].content[0]).toBe(providerResult)
    expect(result.messages[3]).toEqual(tool([interruptedResult("call_shared", "read")]))
  })

  test("settles a local unpaired call while preserving inline provider-executed call and result parts", () => {
    // given
    const hostedCall = toolCall("hosted_1", "web_search", { providerExecuted: true })
    const hostedResult = toolResult("hosted_1", "web_search", { providerExecuted: true })
    const localCall = toolCall("call_local")
    const assistantMessage = assistant([hostedCall, hostedResult, localCall], { id: "msg_mixed_hosted" })
    const messages = [user("search"), assistantMessage]

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.changed).toBe(true)
    expect(result.issues.unpairedToolCalls.map(({ callID }) => callID)).toEqual(["call_local"])
    expect(result.issues.orphanToolResults).toEqual([])
    expect(result.messages).toHaveLength(3)
    expect(result.messages[1]).toBe(assistantMessage)
    expect(result.messages[1].content[0]).toBe(hostedCall)
    expect(result.messages[1].content[1]).toBe(hostedResult)
    expect(result.messages[1].content[2]).toBe(localCall)
    expect(result.messages[2]).toEqual(tool([interruptedResult("call_local")]))
  })

  test("never mutates provider-executed standalone results and is idempotent", () => {
    // given
    const hosted = toolResult("hosted_1", "web_search", { providerExecuted: true })
    const orphan = toolResult("call_orphan")
    const mixedTool = tool([hosted, orphan])
    const messages = [user("search"), assistant([{ type: "text", text: "ready" }]), mixedTool]
    const snapshot = structuredClone(messages)

    // when
    const first = sanitizeMessageHistory(messages)
    const second = sanitizeMessageHistory(first.messages)

    // then
    expect(messages).toEqual(snapshot)
    expect(first.changed).toBe(true)
    expect(first.messages[2].content).toEqual([hosted])
    expect(first.messages[2].content[0]).toBe(hosted)
    expect(second.changed).toBe(false)
    expect(second.messages).toBe(first.messages)
    expect(second.issues).toEqual({ unpairedToolCalls: [], orphanToolResults: [], emptyAssistantMessages: [] })
  })

  test("removes non-provider-executed assistant tool results as orphan results", () => {
    // given
    const messages = [
      user("run"),
      assistant([toolCall("call_inline"), toolResult("call_inline")]),
      tool([toolResult("call_inline")]),
    ]

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.issues.unpairedToolCalls).toEqual([])
    expect(result.issues.orphanToolResults).toEqual([{ callID: "call_inline", name: "read", messageIndex: 1 }])
    expect(result.messages[1].content).toEqual([toolCall("call_inline")])
    expect(result.messages[2]).toBe(messages[2])
  })

  test("drops empty assistant messages but preserves aborted partial text and meaningful text", () => {
    // given
    const zeroContent = assistant([], { id: "msg_empty" })
    const emptyTextOnly = assistant([{ type: "text", text: "" }], { id: "msg_empty_text" })
    const partial = assistant([{ type: "text", text: "partial answer" }], { id: "msg_partial" })
    const mixed = assistant(
      [
        { type: "text", text: "" },
        { type: "text", text: "kept" },
      ],
      { id: "msg_mixed" },
    )
    const messages = [user("prompt"), zeroContent, emptyTextOnly, partial, mixed]

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.issues.emptyAssistantMessages).toEqual([
      { messageID: "msg_empty", messageIndex: 1 },
      { messageID: "msg_empty_text", messageIndex: 2 },
    ])
    expect(result.issues.unpairedToolCalls).toEqual([])
    expect(result.issues.orphanToolResults).toEqual([])
    expect(result.messages).toEqual([messages[0], partial, mixed])
    expect(result.messages[1]).toBe(partial)
    expect(result.messages[2]).toBe(mixed)
  })

  test("keeps valid parallel tool calls paired with contiguous tool result messages", () => {
    // given
    const callA = toolCall("call_a")
    const callB = toolCall("call_b")
    const resultA = toolResult("call_a")
    const resultB = toolResult("call_b")
    const messages = [
      user("run"),
      assistant([callA, callB], { id: "msg_tools" }),
      tool([resultA]),
      tool([resultB]),
      user("follow up"),
    ]
    const snapshot = structuredClone(messages)

    // when
    const result = sanitizeMessageHistory(messages)

    // then
    expect(result.changed).toBe(false)
    expect(result.messages).toBe(messages)
    expect(messages).toEqual(snapshot)
  })

  test("never mutates input messages, parts, or arrays and is idempotent", () => {
    // given
    const messages = [
      user("run"),
      assistant([toolCall("call_missing"), toolCall("call_kept")], { id: "msg_assistant" }),
      tool([toolResult("call_kept"), toolResult("call_orphan")]),
    ]
    const snapshot = structuredClone(messages)

    // when
    const first = sanitizeMessageHistory(messages)
    const second = sanitizeMessageHistory(first.messages)

    // then
    expect(messages).toEqual(snapshot)
    expect(first.changed).toBe(true)
    expect(second.changed).toBe(false)
    expect(second.messages).toBe(first.messages)
    expect(second.issues).toEqual({ unpairedToolCalls: [], orphanToolResults: [], emptyAssistantMessages: [] })
  })
})

describe("OpenCode 2 message history preview registration", () => {
  test("repairs a main session by settling an unpaired call into a tool message", async () => {
    // given
    const host = createContextHost()
    const cleanup = await registerMessageHistoryValidation({ session: host.session }, {})
    const event = contextEvent([user("run"), assistant([toolCall("call_missing")])])

    // when
    await host.dispatch(event)

    // then
    expect(host.registered()).toBe(1)
    expect(host.getCalls()).toBe(1)
    expect(event.messages).toHaveLength(3)
    expect(event.messages[1].content).toEqual([toolCall("call_missing")])
    expect(event.messages[2]).toEqual(tool([interruptedResult("call_missing")]))
    await cleanup?.()
    expect(host.registered()).toBe(0)
  })

  test("diagnoses a child session parentID without mutating its history", async () => {
    // given
    const host = createContextHost({ parentID: "ses_parent" })
    const cleanup = await registerMessageHistoryValidation({ session: host.session }, {})
    const messages = [user("run"), assistant([toolCall("call_missing")])]
    const event = contextEvent(messages, "ses_child")

    // when
    await host.dispatch(event)

    // then
    expect(host.getCalls()).toBe(1)
    expect(event.messages).toBe(messages)
    expect(event.messages).toEqual(messages)
    await cleanup?.()
  })

  test("repairs mixed provider-executed and orphan standalone tool results in a main session", async () => {
    // given
    const host = createContextHost()
    const cleanup = await registerMessageHistoryValidation({ session: host.session }, {})
    const hosted = toolResult("hosted_1", "web_search", { providerExecuted: true })
    const orphan = toolResult("call_orphan")
    const messages = [user("run"), tool([hosted, orphan])]
    const event = contextEvent(messages)

    // when
    await host.dispatch(event)

    // then
    expect(event.messages).not.toBe(messages)
    expect(event.messages).toHaveLength(2)
    expect(event.messages[1].content).toEqual([hosted])
    expect(event.messages[1].content[0]).toBe(hosted)
    expect(messages[1].content).toEqual([hosted, orphan])
    await cleanup?.()
  })

  test("diagnoses a child session with provider-executed standalone results and orphans without mutating history", async () => {
    // given
    const host = createContextHost({ parentID: "ses_parent" })
    const cleanup = await registerMessageHistoryValidation({ session: host.session }, {})
    const messages = [
      user("run"),
      assistant([toolCall("call_missing")]),
      tool([toolResult("hosted_1", "web_search", { providerExecuted: true }), toolResult("call_orphan")]),
    ]
    const event = contextEvent(messages, "ses_child")

    // when
    await host.dispatch(event)

    // then
    expect(host.getCalls()).toBe(1)
    expect(event.messages).toBe(messages)
    expect(event.messages).toEqual(messages)
    expect(event.messages[2]).toBe(messages[2])
    await cleanup?.()
  })

  test("fails closed without mutation when session parent lookup fails", async () => {
    // given
    const host = createContextHost({ failGet: true })
    const cleanup = await registerMessageHistoryValidation({ session: host.session }, {})
    const messages = [user("run"), assistant([toolCall("call_missing")])]
    const event = contextEvent(messages)

    // when
    await host.dispatch(event)

    // then
    expect(event.messages).toBe(messages)
    await cleanup?.()
  })

  test("swallows malformed context event errors without breaking the request", async () => {
    // given
    const host = createContextHost()
    const cleanup = await registerMessageHistoryValidation({ session: host.session }, {})
    const broken = contextEvent([])
    broken.messages = unsafeTestValue<ContextEvent["messages"]>(null)

    // when
    await host.dispatch(broken)

    // then
    expect(broken.messages).toBeNull()
    await cleanup?.()
  })

  test.each([
    { label: "disabled_hooks exact name", config: { disabled_hooks: ["tool-pair-validator"] } },
    { label: "undefined config", config: undefined },
  ])("does not register when $label", async ({ config }) => {
    // given
    const host = createContextHost()
    const event = contextEvent([user("run"), assistant([toolCall("call_missing")])])
    const original = event.messages

    // when
    const cleanup = await registerMessageHistoryValidation({ session: host.session }, config)

    // then
    expect(cleanup).toBeUndefined()
    expect(host.registered()).toBe(0)
    await host.dispatch(event)
    expect(event.messages).toBe(original)
  })

  test("registers for a differently cased disabled hook name", async () => {
    // given
    const host = createContextHost()
    const cleanup = await registerMessageHistoryValidation(
      { session: host.session },
      { disabled_hooks: ["TOOL-PAIR-VALIDATOR"] },
    )
    const event = contextEvent([user("run"), assistant([toolCall("call_missing")])])

    // when
    await host.dispatch(event)

    // then
    expect(cleanup).toBeDefined()
    expect(event.messages).toHaveLength(3)
    expect(event.messages[2]).toEqual(tool([interruptedResult("call_missing")]))
    await cleanup?.()
  })

  test("cleanup stops future mutation and can run twice", async () => {
    // given
    const host = createContextHost()
    const cleanup = await registerMessageHistoryValidation({ session: host.session }, {})
    await cleanup?.()
    const messages = [user("run"), assistant([toolCall("call_missing")])]
    const event = contextEvent(messages)

    // when
    await host.dispatch(event)
    await cleanup?.()

    // then
    expect(event.messages).toBe(messages)
    expect(host.registered()).toBe(0)
  })
})

async function serverFixture(
  options: { experimentalV2?: boolean; config?: unknown; rawConfig?: string; parentID?: string } = {},
) {
  const parent = mkdtempSync(join(tmpdir(), "omo-v2-message-history-"))
  const project = join(parent, "project")
  mkdirSync(join(project, ".omo"), { recursive: true })
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }))
  const configText = options.rawConfig ?? JSON.stringify({ "[opencode]": options.config ?? { disabled_hooks: [] } })
  writeFileSync(join(project, ".omo", "omo.json"), configText)
  const tools = createToolHookTestHost()
  const delivery = createSessionHookTestHost()
  const session = {
    ...delivery.session,
    async get({ sessionID }: { sessionID: string }) {
      return unsafeTestValue<Awaited<ReturnType<Plugin.Context["session"]["get"]>>>({
        id: sessionID,
        projectID: "project-fixture",
        location: { directory: project },
        time: { created: 0, updated: 0 },
        ...(options.parentID ? { parentID: options.parentID } : {}),
      })
    },
  }
  const experimentalV2 = "experimentalV2" in options ? options.experimentalV2 : true
  const context = {
    app: { version: "2.5.1" },
    options: experimentalV2 === undefined ? {} : { experimentalV2 },
    location: { directory: project },
    tool: tools.tool,
    session,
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
  } as Plugin.Context
  const cleanup = await opencodeV2Server.setup(context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  async function dispatch(messages: ContextMessage[], sessionID = "ses_main") {
    const event = contextEvent(messages, sessionID)
    await delivery.dispatch("context", event)
    return event
  }
  return { cleanup, dispatch }
}

describe("OpenCode 2 message history server wiring", () => {
  test("#when experimentalV2 is on with a valid config #then the context hook sanitizes history and is removed on cleanup", async () => {
    // given
    const host = await serverFixture()
    const malformed = () => [
      user("run"),
      assistant([{ type: "text", text: "" }]),
      assistant([toolCall("call_missing")]),
    ]

    // when
    const repaired = await host.dispatch(malformed())
    await host.cleanup?.()
    const afterCleanup = await host.dispatch(malformed())

    // then
    expect(repaired.messages).toHaveLength(3)
    expect(repaired.messages[1].content).toEqual([toolCall("call_missing")])
    expect(repaired.messages[2]).toEqual(tool([interruptedResult("call_missing")]))
    expect(afterCleanup.messages).toHaveLength(3)
    expect(afterCleanup.messages[1].content).toEqual([{ type: "text", text: "" }])
  })

  test.each([
    { label: "preview off", options: { experimentalV2: false } },
    { label: "preview unset", options: { experimentalV2: undefined } },
    { label: "invalid config", options: { config: { disabled_hooks: "tool-pair-validator" } } },
    { label: "disabled hook", options: { config: { disabled_hooks: ["tool-pair-validator"] } } },
  ])("#when $label #then message history validation stays inactive", async ({ options }) => {
    // given
    const host = await serverFixture(options)

    // when
    const event = await host.dispatch([user("run"), assistant([toolCall("call_missing")])])

    // then
    expect(event.messages).toHaveLength(2)
    expect(event.messages[1].content).toHaveLength(1)
  })

  test("#when the disabled hook name differs in case #then message history validation remains active", async () => {
    // given
    const host = await serverFixture({ config: { disabled_hooks: ["TOOL-PAIR-VALIDATOR"] } })

    // when
    const event = await host.dispatch([user("run"), assistant([toolCall("call_missing")])])

    // then
    expect(event.messages).toHaveLength(3)
    expect(event.messages[2]).toEqual(tool([interruptedResult("call_missing")]))
  })

  test("#when the session is a child #then server wiring leaves malformed history untouched", async () => {
    // given
    const host = await serverFixture({ parentID: "ses_parent" })

    // when
    const event = await host.dispatch([user("run"), assistant([toolCall("call_missing")])], "ses_child")

    // then
    expect(event.messages).toHaveLength(2)
  })
})
