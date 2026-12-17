import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { SessionHooks, SessionModelRequest, SessionRetry } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { TRUNCATE_CONFIG } from "../hooks/anthropic-context-window-limit-recovery/types"
import {
  calculatePruningTarget,
  CONTEXT_WINDOW_PRUNING_HOOK,
  estimateRequestTokens,
  MEDIA_TOKEN_ESTIMATE,
  modelContextLimit,
  shouldRegisterContextWindowPruning,
} from "./context-window-pruning-policy"
import { EMPTY_PLACEHOLDER, sanitizeEmptyContent } from "./context-window-pruning-sanitize"
import { PRUNING_NOTICE, pruneAggressiveOutputs } from "./context-window-pruning-truncation"
import { registerContextWindowPruning } from "./context-window-pruning"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type ContextEvent = SessionHooks["context"]
type CompactionEvent = SessionHooks["compaction"]
type ContextMessage = ContextEvent["messages"][number]
type CompactInput = Parameters<Plugin.Context["session"]["compact"]>[0]
type CompactResult = Awaited<ReturnType<Plugin.Context["session"]["compact"]>>
type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]
type SyntheticResult = Awaited<ReturnType<Plugin.Context["session"]["synthetic"]>>

const sessionA = "ses_main" as ContextEvent["sessionID"]
const agentID = Agent.ID.make("build")
const modelRef = Model.Ref.parse("fixture/gpt-4-fake")
const tokenMessage = "prompt is too long: 250000 tokens > 200000 maximum"
const tokenBody = JSON.stringify({
  type: "error",
  error: { type: "invalid_request_error", message: tokenMessage },
})

function catalogModel(id: string, contextLimit: number, providerID = "fixture") {
  const base = Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id))
  return {
    ...base,
    enabled: true,
    limit: { ...base.limit, context: contextLimit, output: 8192 },
  }
}

function text(value: string, extra: Record<string, unknown> = {}) {
  return { type: "text", text: value, ...extra }
}

function mediaPart() {
  return unsafeTestValue<Record<string, unknown>>({
    type: "media",
    media: { source: { type: "url", url: "https://fixture.invalid/image.png" } },
    filename: "image.png",
  })
}

function fileBlock() {
  return { type: "file", uri: "file:///fixture/big.bin", mime: "application/octet-stream", name: "big.bin" }
}

function toolCall(id: string, name = "read") {
  return { type: "tool-call", id, name, input: { path: "big.txt" }, providerExecuted: false }
}

function toolResult(id: string, value: string, resultType = "text") {
  return { type: "tool-result", id, name: "read", result: { type: resultType, value }, providerExecuted: false }
}

function contentToolResult(id: string, blocks: unknown[]) {
  return { type: "tool-result", id, name: "read", result: { type: "content", value: blocks }, providerExecuted: false }
}

function user(content: unknown[], options: Record<string, unknown> = {}): ContextMessage {
  return unsafeTestValue<ContextMessage>({ role: "user", content, ...options })
}

function assistant(content: unknown[], options: Record<string, unknown> = {}): ContextMessage {
  return unsafeTestValue<ContextMessage>({ role: "assistant", content, ...options })
}

function tool(content: unknown[]): ContextMessage {
  return unsafeTestValue<ContextMessage>({ role: "tool", content })
}

function systemMessage(content: unknown[]): ContextMessage {
  return unsafeTestValue<ContextMessage>({ role: "system", content })
}

function contextEvent(messages: ContextMessage[], overrides: Record<string, unknown> = {}): ContextEvent {
  return unsafeTestValue<ContextEvent>({
    sessionID: sessionA,
    agent: agentID,
    model: modelRef,
    system: [{ type: "text", text: "fixture system" }],
    messages,
    options: {},
    tools: {},
    ...overrides,
  })
}

function compactionEvent(messages: ContextMessage[], overrides: Record<string, unknown> = {}): CompactionEvent {
  return unsafeTestValue<CompactionEvent>({
    sessionID: sessionA,
    agent: agentID,
    model: modelRef,
    system: [{ type: "text", text: "fixture compaction system" }],
    messages,
    options: {},
    tools: {},
    ...overrides,
  })
}

function project(config: unknown = {}, rawConfig?: string) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-context-pruning-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), rawConfig ?? JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }))
  return directory
}

type HostOptions = {
  preview?: boolean
  workspaceID?: string
  catalog?: ReturnType<typeof catalogModel>[]
  failRegistrationFor?: string
  failDisposeFor?: string
  parentID?: string
}

function createHost(directory: string, options: HostOptions = {}) {
  const catalog = options.catalog ?? [catalogModel("gpt-4-fake", 100_000)]
  const bus = createEventBusTestHost({ directory })
  const base = createSessionHookTestHost()
  let listImpl: ((input: unknown) => unknown) | undefined
  let listError: unknown
  const listCalls: unknown[] = []
  const disposeCalls: string[] = []
  const compactCalls: CompactInput[] = []
  const syntheticCalls: SyntheticInput[] = []
  const session = {
    ...base.session,
    async hook<Name extends keyof SessionHooks>(
      name: Name,
      handler: (event: SessionHooks[Name]) => void | Promise<void>,
    ) {
      if (options.failRegistrationFor === String(name))
        throw new Error(`fixture hook registration failed: ${String(name)}`)
      const registration = await base.session.hook(name, handler)
      return {
        async dispose() {
          disposeCalls.push(String(name))
          if (options.failDisposeFor === String(name)) throw new Error(`fixture hook dispose failed: ${String(name)}`)
          await registration.dispose()
        },
      }
    },
    async get({ sessionID }: { sessionID: string }) {
      return unsafeTestValue<Awaited<ReturnType<Plugin.Context["session"]["get"]>>>({
        id: sessionID,
        projectID: "project-fixture",
        location: { directory },
        time: { created: 0, updated: 0 },
        ...(options.parentID ? { parentID: options.parentID } : {}),
      })
    },
    async compact(input: CompactInput) {
      compactCalls.push(input)
      return {
        id: `msg_compaction_${compactCalls.length}`,
        sessionID: input.sessionID,
        type: "compaction",
        payload: {},
        delivery: "steer",
        time: { created: 1 },
      } as CompactResult
    },
    async synthetic(input: SyntheticInput) {
      syntheticCalls.push(input)
      return {
        id: `msg_synthetic_${syntheticCalls.length}`,
        sessionID: input.sessionID,
        type: "synthetic",
        payload: { text: input.text },
        delivery: "steer",
        time: { created: 1 },
      } as SyntheticResult
    },
    async context() {
      return []
    },
    async interrupt() {
      return { interrupted: false }
    },
    async switchAgent() {},
    async switchModel() {},
  }
  const ctx = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.preview ?? true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    agent: {
      async get() {
        return { data: undefined }
      },
      async transform() {
        return { async dispose() {} }
      },
      async reload() {},
    },
    model: {
      async list(input?: unknown) {
        listCalls.push(input)
        if (listImpl) return listImpl(input)
        if (listError) throw listError
        return { location: { directory }, data: catalog }
      },
      async default() {
        return { location: { directory }, data: catalog[0] }
      },
    },
    session,
    tool: createToolHookTestHost().tool,
    mcp: createMcpTestHost().mcp,
    event: bus.event,
  } as unknown as Plugin.Context
  return {
    ctx,
    bus,
    hooks: base,
    listCalls,
    disposeCalls,
    compactCalls,
    syntheticCalls,
    setList(next: ((input: unknown) => unknown) | undefined) {
      listImpl = next
    },
    setListError(next: unknown) {
      listError = next
    },
    async context(event: ContextEvent) {
      await base.dispatch("context", event)
    },
    async compaction(event: CompactionEvent) {
      await base.dispatch("compaction", event)
    },
    async modelRequest(kind: SessionModelRequest["kind"] = "primary") {
      const event: SessionModelRequest = {
        sessionID: sessionA,
        agent: agentID,
        kind,
        model: modelRef,
        headers: {},
      }
      await base.dispatch("model.request", event)
      return event
    },
    async retry() {
      const event: SessionRetry = {
        sessionID: sessionA,
        agent: agentID,
        model: modelRef,
        error: {
          type: "provider.rate-limit",
          message: tokenMessage,
          status: 429,
          response: { body: tokenBody },
        },
        attempt: 2,
        decision: { retry: true, delay: 1500 },
      }
      await base.dispatch("retry", event)
      return event
    },
    async compactionEnded(reason: "auto" | "manual" = "manual") {
      await bus.emitAndWait({ type: "session.compaction.ended", data: { sessionID: sessionA, reason } })
    },
  }
}

describe("OpenCode 2 context window pruning policy", () => {
  test("uses V1 target ratio and chars-per-token constants for bounded target calculation", () => {
    const expectedTargetTokens = Math.floor(800 * TRUNCATE_CONFIG.targetTokenRatio)
    expect(calculatePruningTarget(1_000, 800)).toEqual({
      targetTokens: expectedTargetTokens,
      tokensToReduce: 1_000 - expectedTargetTokens,
      targetBytesToRemove: (1_000 - expectedTargetTokens) * TRUNCATE_CONFIG.charsPerToken,
    })
    expect(calculatePruningTarget(1_000, 800)).toEqual({
      targetTokens: 400,
      tokensToReduce: 600,
      targetBytesToRemove: 2_400,
    })
    expect(calculatePruningTarget(400, 800).targetBytesToRemove).toBe(0)
    expect(calculatePruningTarget(500, 800).targetBytesToRemove).toBe(400)
  })

  test("estimates request tokens from system, tools, media, and text/tool-result parts", () => {
    const messages = [
      user([text("u".repeat(40))]),
      assistant([toolCall("call_1")]),
      tool([toolResult("call_1", "t".repeat(80))]),
      user([mediaPart()]),
    ]
    // tool-call name (4) + serialized input (19) add 23 chars: (40 + 40 + 23 + 80) / 4 = 45.75 -> 46 tokens
    expect(estimateRequestTokens([{ type: "text", text: "s".repeat(40) }], messages)).toBe(46 + MEDIA_TOKEN_ESTIMATE)
    expect(estimateRequestTokens([], [])).toBe(0)
    expect(estimateRequestTokens([], [], { read: { description: "d".repeat(400), input: { type: "object" } } })).toBe(
      Math.ceil(JSON.stringify({ read: { description: "d".repeat(400), input: { type: "object" } } }).length / 4),
    )
  })

  test("sanitizes empty user, assistant, and tool request messages consistently with message-history", () => {
    const whitespace = text("   ")
    const toolCallPart = toolCall("call_kept")
    const assistantMedia = mediaPart()
    const keptToolResult = toolResult("call_kept", "ok")
    const keptUserMedia = mediaPart()
    const messages = [
      user([], { id: "msg_empty_user", metadata: { source: "fixture" }, native: { openai: { itemId: "u1" } } }),
      user([text("  "), text("hello"), keptUserMedia], { id: "msg_mixed_user" }),
      assistant([], { id: "msg_empty_assistant" }),
      assistant([text("")], { id: "msg_empty_text_assistant" }),
      assistant([toolCallPart, text("")], {
        id: "msg_tool_assistant",
        metadata: { source: "fixture" },
        native: { openai: { itemId: "a1" } },
      }),
      assistant([whitespace], { id: "msg_whitespace_assistant" }),
      assistant([toolCallPart, assistantMedia], { id: "msg_media_assistant" }),
      tool([]),
      tool([keptToolResult]),
      systemMessage([text("")]),
    ]
    const snapshot = structuredClone(messages)

    const result = sanitizeEmptyContent(messages)

    expect(messages).toEqual(snapshot)
    expect(result.changed).toBe(true)
    expect(result.removedMessages).toBe(3)
    expect(result.injectedTextParts).toBe(1)
    expect(result.replacedTextParts).toBe(3)
    expect(result.messages).toHaveLength(7)
    const [emptyUser, mixedUser, toolAssistant, whitespaceAssistant, mediaAssistant, keptTool, system] =
      result.messages as unknown as Array<{
        id?: string
        role: string
        metadata?: unknown
        native?: unknown
        content: Array<{ type: string; text?: string }>
      }>
    expect(emptyUser.role).toBe("user")
    expect(emptyUser.id).toBe("msg_empty_user")
    expect(emptyUser.metadata).toEqual({ source: "fixture" })
    expect(emptyUser.native).toEqual({ openai: { itemId: "u1" } })
    expect(emptyUser.content).toEqual([{ type: "text", text: EMPTY_PLACEHOLDER }])
    expect(mixedUser.content[0]).toEqual({ type: "text", text: EMPTY_PLACEHOLDER })
    expect(mixedUser.content[1]).toBe((messages[1].content as unknown[])[1])
    expect(mixedUser.content[2]).toBe(keptUserMedia)
    expect(toolAssistant.id).toBe("msg_tool_assistant")
    expect(toolAssistant.metadata).toEqual({ source: "fixture" })
    expect(toolAssistant.native).toEqual({ openai: { itemId: "a1" } })
    expect(toolAssistant.content[0]).toBe(toolCallPart)
    expect(toolAssistant.content[1]).toEqual({ type: "text", text: EMPTY_PLACEHOLDER })
    expect(whitespaceAssistant.content[0]).toEqual({ type: "text", text: EMPTY_PLACEHOLDER })
    expect(mediaAssistant.content[0]).toBe(toolCallPart)
    expect(mediaAssistant.content[1]).toBe(assistantMedia)
    expect(keptTool).toBe(messages[8])
    expect(system).toBe(messages[9])

    const second = sanitizeEmptyContent(result.messages)
    expect(second.changed).toBe(false)
    expect(second.messages).toBe(result.messages)
    expect(second.removedMessages).toBe(0)
  })

  test("drops empty assistant and tool messages without mutating non-empty messages", () => {
    const normal = user([text("hello")])
    const messages = [normal, assistant([]), assistant([text("")]), tool([]), tool([toolResult("call_1", "ok")])]

    const result = sanitizeEmptyContent(messages)

    expect(result.changed).toBe(true)
    expect(result.messages).toHaveLength(2)
    expect(result.messages[0]).toBe(normal)
    expect(result.messages[1]).toBe(messages[4])
  })

  test("truncates largest text and tool-result outputs first until the target is met and keeps non-text parts", () => {
    const big = "A".repeat(2_000)
    const medium = "B".repeat(1_000)
    const small = "C".repeat(400)
    const messages = [tool([toolResult("call_1", big), toolResult("call_2", medium), toolResult("call_3", small)])]

    const result = pruneAggressiveOutputs({ system: [], messages, maxTokens: 500 })

    expect(result.changed).toBe(true)
    expect(result.estimatedTokens).toBe(850)
    expect(result.targetBytesToRemove).toBe(2_400)
    expect(result.truncatedCount).toBe(2)
    expect(result.bytesRemoved).toBe(3_000)
    expect(result.sufficient).toBe(true)
    expect(result.messages).not.toBe(messages)
    const parts = result.messages[0].content as unknown as Array<{ result: { value: string } }>
    expect(parts[0].result.value).toBe(PRUNING_NOTICE)
    expect(parts[1].result.value).toBe(PRUNING_NOTICE)
    expect(parts[2].result.value).toBe(small)
    expect((messages[0].content as unknown as Array<{ result: { value: string } }>)[0].result.value).toBe(big)
  })

  test("breaks equal-size ties deterministically by message and part order", () => {
    const first = "A".repeat(1_000)
    const tied = "B".repeat(500)
    const later = "C".repeat(500)
    const messages = [
      tool([toolResult("call_first", first)]),
      tool([toolResult("call_tied", tied)]),
      tool([toolResult("call_later", later)]),
    ]

    const result = pruneAggressiveOutputs({ system: [], messages, maxTokens: 300 })

    expect(result.changed).toBe(true)
    expect(result.estimatedTokens).toBe(500)
    expect(result.targetBytesToRemove).toBe(1_400)
    expect(result.truncatedCount).toBe(2)
    expect((result.messages[0].content as unknown as Array<{ result: { value: string } }>)[0].result.value).toBe(
      PRUNING_NOTICE,
    )
    expect((result.messages[1].content as unknown as Array<{ result: { value: string } }>)[0].result.value).toBe(
      PRUNING_NOTICE,
    )
    expect((result.messages[2].content as unknown as Array<{ result: { value: string } }>)[0].result.value).toBe(later)
  })

  test("preserves user/assistant text, media, file blocks, tool calls, reasoning, and compaction parts while truncating tool outputs", () => {
    const media = mediaPart()
    const file = fileBlock()
    const call = toolCall("call_1")
    const reasoning = { type: "reasoning", text: "R".repeat(100) }
    const compaction = { type: "compaction", provider: "fixture", id: "cmp_1", encrypted: "opaque" }
    const contentResult = contentToolResult("call_1", [text("T".repeat(1_000)), file])
    const textResult = toolResult("call_2", "X".repeat(1_000))
    const toolText = text("O".repeat(1_000))
    const messages = [
      user([text("U".repeat(1_000)), media]),
      assistant([reasoning, call, compaction, text("A".repeat(1_000))]),
      tool([contentResult, textResult, toolText]),
    ]
    const snapshot = structuredClone(messages)

    const result = pruneAggressiveOutputs({ system: [], messages, maxTokens: 1 })

    expect(messages).toEqual(snapshot)
    expect(result.changed).toBe(true)
    expect(result.truncatedCount).toBe(3)
    const userParts = result.messages[0].content as unknown as Array<{ type: string; text?: string }>
    expect(userParts[0].text).toBe("U".repeat(1_000))
    expect(userParts[1]).toBe(media)
    const assistantParts = result.messages[1].content as unknown as Array<{ type: string; text?: string }>
    expect(assistantParts[0]).toBe(reasoning)
    expect(assistantParts[1]).toBe(call)
    expect(assistantParts[2]).toBe(compaction)
    expect(assistantParts[3].text).toBe("A".repeat(1_000))
    const toolParts = result.messages[2].content as unknown as Array<{
      type: string
      text?: string
      result: { type: string; value: unknown }
    }>
    const contentBlocks = toolParts[0].result.value as Array<{ type: string; text?: string }>
    expect(contentBlocks[0].text).toBe(PRUNING_NOTICE)
    expect(contentBlocks[1]).toBe(file)
    expect(toolParts[1].result.value).toBe(PRUNING_NOTICE)
    expect(toolParts[2].text).toBe(PRUNING_NOTICE)
  })

  test("counts tool definitions toward the request estimate so large schemas trigger pruning", () => {
    const output = toolResult("call_1", "X".repeat(2_000))
    const messages = [tool([output])]
    const withoutTools = pruneAggressiveOutputs({ system: [], messages, maxTokens: 1_000 })
    expect(withoutTools.changed).toBe(false)
    expect(withoutTools.estimatedTokens).toBe(500)

    const tools = { read: { description: "d".repeat(4_000), input: { type: "object" } } }
    const withTools = pruneAggressiveOutputs({ system: [], messages, tools, maxTokens: 1_000 })
    expect(withTools.changed).toBe(true)
    expect(withTools.estimatedTokens).toBeGreaterThan(1_000)
    expect((withTools.messages[0].content as unknown as Array<{ result: { value: string } }>)[0].result.value).toBe(
      PRUNING_NOTICE,
    )
  })

  test("is idempotent with a single V1 notice and never wraps an existing notice again", () => {
    const messages = [
      tool([
        toolResult("c1", "A".repeat(1_000)),
        toolResult("c2", "B".repeat(1_000)),
        toolResult("c3", "C".repeat(1_000)),
      ]),
    ]

    const first = pruneAggressiveOutputs({ system: [], messages, maxTokens: 100 })
    expect(first.truncatedCount).toBe(3)
    expect(first.estimatedTokens).toBeGreaterThan(100)
    const notice = PRUNING_NOTICE
    expect((first.messages[0].content as unknown as Array<{ result: { value: string } }>)[0].result.value).toBe(notice)

    const second = pruneAggressiveOutputs({ system: [], messages: first.messages, maxTokens: 100 })
    expect(second.changed).toBe(false)
    expect(second.messages).toBe(first.messages)
    expect(second.truncatedCount).toBe(0)
    expect(second.bytesRemoved).toBe(0)
  })

  test("truncates every output needed to meet the target and skips outputs no larger than the notice", () => {
    const results = Array.from({ length: 25 }, (_, index) => toolResult(`c${index}`, "X".repeat(1_000)))
    const bounded = pruneAggressiveOutputs({ system: [], messages: [tool(results)], maxTokens: 1 })
    expect(bounded.truncatedCount).toBe(25)
    expect(bounded.bytesRemoved).toBe(25_000)
    expect(bounded.sufficient).toBe(true)
    const boundedParts = bounded.messages[0].content as unknown as Array<{ result: { value: string } }>
    expect(boundedParts.every((part) => part.result.value === PRUNING_NOTICE)).toBe(true)

    const tiny = pruneAggressiveOutputs({
      system: [],
      messages: [
        tool([toolResult("short", "x".repeat(PRUNING_NOTICE.length - 1)), toolResult("exact", PRUNING_NOTICE)]),
      ],
      maxTokens: 1,
    })
    expect(tiny.changed).toBe(false)
    expect(tiny.truncatedCount).toBe(0)
  })

  test("leaves requests under the limit, structured tool results, and invalid limits unchanged", () => {
    const jsonResult = toolResult("c_json", JSON.stringify({ value: "x".repeat(2_000) }), "json")
    const errorResult = toolResult("c_error", "x".repeat(2_000), "error")
    const messages = [tool([jsonResult, errorResult, toolResult("c_text", "X".repeat(4_000))])]
    const underLimit = pruneAggressiveOutputs({ system: [], messages, maxTokens: 10_000 })
    expect(underLimit.changed).toBe(false)
    expect(underLimit.messages).toBe(messages)
    expect(underLimit.truncatedCount).toBe(0)

    const invalid = pruneAggressiveOutputs({ system: [], messages, maxTokens: 0 })
    expect(invalid.changed).toBe(false)
    expect(invalid.messages).toBe(messages)
    const nonFinite = pruneAggressiveOutputs({ system: [], messages, maxTokens: Number.NaN })
    expect(nonFinite.changed).toBe(false)
  })

  test("resolves model context limits from matching provider/model catalog entries", () => {
    const models = [
      { providerID: "fixture", id: "m1", limit: { context: 1_000 } },
      { providerID: "fixture", id: "m2", limit: { context: 0 } },
      { providerID: "other", id: "m1", limit: { context: 500 } },
      { providerID: "fixture", id: "m3", limit: { context: Number.NaN } },
    ]
    expect(modelContextLimit(models, { providerID: "fixture", id: "m1" })).toBe(1_000)
    expect(modelContextLimit(models, { providerID: "fixture", id: "m2" })).toBeUndefined()
    expect(modelContextLimit(models, { providerID: "other", id: "m1" })).toBe(500)
    expect(modelContextLimit(models, { providerID: "fixture", id: "m3" })).toBeUndefined()
    expect(modelContextLimit(models, { providerID: "missing", id: "m1" })).toBeUndefined()
  })

  test("gates registration on valid config, exact disabled hook name, and local workspace", () => {
    expect(CONTEXT_WINDOW_PRUNING_HOOK).toBe("anthropic-context-window-limit-recovery")
    expect(shouldRegisterContextWindowPruning(undefined, undefined)).toBe(false)
    expect(shouldRegisterContextWindowPruning({}, undefined)).toBe(true)
    expect(shouldRegisterContextWindowPruning({ disabled_hooks: [CONTEXT_WINDOW_PRUNING_HOOK] }, undefined)).toBe(false)
    expect(
      shouldRegisterContextWindowPruning({ disabled_hooks: ["ANTHROPIC-CONTEXT-WINDOW-LIMIT-RECOVERY"] }, undefined),
    ).toBe(true)
    expect(shouldRegisterContextWindowPruning(unsafeTestValue({ disabled_hooks: "invalid" }), undefined)).toBe(false)
    expect(shouldRegisterContextWindowPruning({}, "wrk_fixture")).toBe(false)
  })
})

describe("OpenCode 2 context window pruning preview registration", () => {
  test("stays inert for preview off, invalid config, disabled hook, and non-local workspace", async () => {
    const scenarios = [
      { label: "preview off", preview: false, config: {}, rawConfig: undefined, workspaceID: undefined },
      {
        label: "invalid config",
        preview: true,
        config: undefined,
        rawConfig: JSON.stringify({ "[opencode]": { disabled_hooks: "invalid" } }),
        workspaceID: undefined,
      },
      {
        label: "hook disabled",
        preview: true,
        config: { experimental: { aggressive_truncation: true }, disabled_hooks: [CONTEXT_WINDOW_PRUNING_HOOK] },
        rawConfig: undefined,
        workspaceID: undefined,
      },
      {
        label: "non-local workspace",
        preview: true,
        config: { experimental: { aggressive_truncation: true } },
        rawConfig: undefined,
        workspaceID: "wrk_fixture",
      },
    ] as const

    for (const scenario of scenarios) {
      const directory = project(scenario.config ?? {}, scenario.rawConfig)
      const host = createHost(directory, {
        preview: scenario.preview,
        ...(scenario.workspaceID ? { workspaceID: scenario.workspaceID } : {}),
        catalog: [catalogModel("gpt-4-fake", 100)],
      })
      const cleanup = await opencodeV2Server.setup(host.ctx)
      try {
        const listBefore = host.listCalls.length
        const messages = [user([]), assistant([toolCall("call_1")]), tool([toolResult("call_1", "X".repeat(4_000))])]
        const context = contextEvent(messages)
        await host.context(context)
        expect(context.messages, scenario.label).toBe(messages)
        expect((context.messages[0].content as unknown[]).length, scenario.label).toBe(0)
        const compaction = compactionEvent(messages)
        await host.compaction(compaction)
        expect(compaction.messages, scenario.label).toBe(messages)
        expect(host.listCalls.length, scenario.label).toBe(listBefore)
      } finally {
        await cleanup?.()
      }
    }
  })

  test("registers through server-entry, repairs context and compaction requests, and is removed on cleanup", async () => {
    const directory = project({})
    const file = join(directory, ".omo", "omo.json")
    const before = readFileSync(file, "utf8")
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    const contextMessages = [
      user([]),
      assistant([]),
      assistant([toolCall("call_1")]),
      tool([]),
      tool([toolResult("call_1", "kept")]),
    ]
    const context = contextEvent(contextMessages)
    await host.context(context)
    const repairedContext = context.messages as unknown as Array<{
      role: string
      content: Array<{ type: string; text?: string }>
    }>
    expect(repairedContext).toHaveLength(3)
    expect(repairedContext.map((message) => message.role)).toEqual(["user", "assistant", "tool"])
    expect(repairedContext[0].content).toEqual([{ type: "text", text: EMPTY_PLACEHOLDER }])
    expect(repairedContext[2]).toBe(contextMessages[4])

    const compactionMessages = [user([]), assistant([]), tool([])]
    const compaction = compactionEvent(compactionMessages)
    await host.compaction(compaction)
    expect(compaction.messages).toHaveLength(1)
    expect((compaction.messages[0].content as unknown as Array<{ text: string }>)[0].text).toBe(EMPTY_PLACEHOLDER)
    const resolved = compactionEvent([user([])], { result: { summary: "existing" } })
    await host.compaction(resolved)
    expect(resolved.messages).toHaveLength(1)
    expect((resolved.messages[0].content as unknown[]).length).toBe(0)

    expect(readFileSync(file, "utf8")).toBe(before)
    expect(host.compactCalls).toEqual([])
    expect(host.syntheticCalls).toEqual([])
    await cleanup?.()
    await cleanup?.()
    const afterMessages = [user([])]
    const after = contextEvent(afterMessages)
    await host.context(after)
    expect(after.messages).toBe(afterMessages)
    expect((after.messages[0].content as unknown[]).length).toBe(0)
  })

  test("truncates outgoing context and compaction requests only with experimental.aggressive_truncation enabled", async () => {
    const directory = project({ experimental: { aggressive_truncation: true } })
    const host = createHost(directory, { catalog: [catalogModel("gpt-4-fake", 500)] })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      const listBefore = host.listCalls.length
      const large = "L".repeat(16_000)
      const media = mediaPart()
      const messages = [
        user([text("prompt"), media]),
        assistant([toolCall("call_1")]),
        tool([contentToolResult("call_1", [text(large), fileBlock()])]),
      ]
      const context = contextEvent(messages)
      await host.context(context)
      expect(context.messages).not.toBe(messages)
      expect(context.messages[0]).toBe(messages[0])
      const toolParts = context.messages[2].content as unknown as Array<{
        result: { type: string; value: Array<{ type: string; text?: string }> }
      }>
      expect(toolParts[0].result.value[0].text).toBe(PRUNING_NOTICE)
      expect(toolParts[0].result.value[1].type).toBe("file")
      expect((context.system[0] as { text: string }).text).toBe("fixture system")
      expect(host.listCalls).toHaveLength(listBefore + 1)

      const compaction = compactionEvent(messages)
      await host.compaction(compaction)
      expect(compaction.messages).not.toBe(messages)
      const compactToolParts = compaction.messages[2].content as unknown as Array<{
        result: { type: string; value: Array<{ type: string; text?: string }> }
      }>
      expect(compactToolParts[0].result.value[0].text).toBe(PRUNING_NOTICE)
      expect(compactToolParts[0].result.value[1].type).toBe("file")
      expect(host.listCalls).toHaveLength(listBefore + 2)

      const resolved = compactionEvent(messages, { result: { summary: "existing" } })
      await host.compaction(resolved)
      expect(resolved.messages).toBe(messages)
      expect(host.listCalls).toHaveLength(listBefore + 2)
    } finally {
      await cleanup?.()
    }
  })

  test("keeps requests unchanged without aggressive truncation enabled or when the model limit is unknown", async () => {
    const messages = [user([text("prompt")]), tool([toolResult("call_1", "L".repeat(16_000))])]

    const offDirectory = project({ experimental: { aggressive_truncation: false } })
    const offHost = createHost(offDirectory, { catalog: [catalogModel("gpt-4-fake", 100)] })
    const offCleanup = await registerContextWindowPruning(offHost.ctx, {
      experimental: { aggressive_truncation: false },
    })
    try {
      const context = contextEvent(messages)
      await offHost.context(context)
      expect(context.messages).toBe(messages)
      expect(offHost.listCalls).toEqual([])
      const compaction = compactionEvent(messages)
      await offHost.compaction(compaction)
      expect(compaction.messages).toBe(messages)
      expect(offHost.listCalls).toEqual([])
    } finally {
      await offCleanup?.()
    }

    const unknownDirectory = project({ experimental: { aggressive_truncation: true } })
    const unknownHost = createHost(unknownDirectory, { catalog: [] })
    const unknownCleanup = await registerContextWindowPruning(unknownHost.ctx, {
      experimental: { aggressive_truncation: true },
    })
    try {
      const context = contextEvent(messages)
      await unknownHost.context(context)
      expect(context.messages).toBe(messages)
      expect(unknownHost.listCalls).toHaveLength(1)
    } finally {
      await unknownCleanup?.()
    }

    const errorDirectory = project({ experimental: { aggressive_truncation: true } })
    const errorHost = createHost(errorDirectory, { catalog: [catalogModel("gpt-4-fake", 100)] })
    errorHost.setListError(new Error("catalog unavailable"))
    const errorCleanup = await registerContextWindowPruning(errorHost.ctx, {
      experimental: { aggressive_truncation: true },
    })
    try {
      const context = contextEvent(messages)
      await errorHost.context(context)
      expect(context.messages).toBe(messages)
    } finally {
      await errorCleanup?.()
    }
  })

  test("coexists with message-history and context-window-recovery state without enqueueing recovery itself", async () => {
    const directory = project({ experimental: { aggressive_truncation: true } })
    const host = createHost(directory, { catalog: [catalogModel("gpt-4-fake", 500)] })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      const longOutput = toolResult("call_kept", "O".repeat(16_000))
      const messages = [
        user([]),
        assistant([]),
        assistant([toolCall("call_missing")]),
        assistant([toolCall("call_kept")]),
        tool([]),
        tool([longOutput]),
      ]
      const context = contextEvent(messages)
      await host.context(context)
      const next = context.messages as unknown as Array<{
        role: string
        content: Array<{ type: string; text?: string; result?: { type?: string; value?: unknown } }>
      }>
      expect(next.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant", "tool"])
      expect(next[0].content[0].text).toBe(EMPTY_PLACEHOLDER)
      expect(next[1].content[0]).toMatchObject({ type: "tool-call", id: "call_missing" })
      expect(next[2].content[0]).toMatchObject({
        type: "tool-result",
        id: "call_missing",
        result: { type: "error" },
      })
      expect(next[3].content[0]).toMatchObject({ type: "tool-call", id: "call_kept" })
      expect(next[4].content[0].result?.value).toBe(PRUNING_NOTICE)
      expect(host.compactCalls).toEqual([])
      expect(host.syntheticCalls).toEqual([])

      await host.modelRequest("primary")
      const retry = await host.retry()
      expect(retry.decision).toEqual({ retry: false })
      expect(host.compactCalls).toEqual([{ sessionID: sessionA }])
      await host.compactionEnded("manual")
      expect(host.syntheticCalls).toHaveLength(1)
    } finally {
      await cleanup?.()
    }
  })

  test("cleans up idempotently and never mutates a request after cleanup while the catalog read is pending", async () => {
    const directory = project({ experimental: { aggressive_truncation: true } })
    const host = createHost(directory, { catalog: [catalogModel("gpt-4-fake", 500)] })
    const cleanup = await registerContextWindowPruning(host.ctx, { experimental: { aggressive_truncation: true } })
    const messages = [tool([toolResult("call_1", "L".repeat(16_000))])]
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    host.setList(async () => {
      entered.resolve()
      await release.promise
      return { location: { directory }, data: [catalogModel("gpt-4-fake", 500)] }
    })
    const event = contextEvent(messages)
    const pending = host.context(event)
    await entered.promise
    await cleanup?.()
    await cleanup?.()
    release.resolve()
    await pending
    expect(event.messages).toBe(messages)
    expect((messages[0].content as unknown as Array<{ result: { value: string } }>)[0].result.value).toBe(
      "L".repeat(16_000),
    )
    host.setList(undefined)
    const after = contextEvent([user([])])
    await host.context(after)
    expect((after.messages[0].content as unknown[]).length).toBe(0)
  })

  test("aggregates cleanup errors, rolls back partial setup, and rejects registration failures", async () => {
    const directory = project({ experimental: { aggressive_truncation: true } })
    const failingDispose = createHost(directory, {
      catalog: [catalogModel("gpt-4-fake", 100)],
      failDisposeFor: "context",
    })
    const cleanup = await registerContextWindowPruning(failingDispose.ctx, {
      experimental: { aggressive_truncation: true },
    })
    expect(cleanup).toBeTypeOf("function")
    let failure: unknown
    try {
      await cleanup?.()
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors.length).toBe(1)
    await expect(cleanup?.()).resolves.toBeUndefined()

    const failingRegistration = createHost(directory, {
      catalog: [catalogModel("gpt-4-fake", 100)],
      failRegistrationFor: "compaction",
    })
    await expect(
      registerContextWindowPruning(failingRegistration.ctx, { experimental: { aggressive_truncation: true } }),
    ).rejects.toThrow("fixture hook registration failed: compaction")
    expect(failingRegistration.disposeCalls).toEqual(["context"])
    const messages = [user([])]
    const event = contextEvent(messages)
    await failingRegistration.context(event)
    expect(event.messages).toBe(messages)
    expect((event.messages[0].content as unknown[]).length).toBe(0)

    const failingContext = createHost(directory, {
      catalog: [catalogModel("gpt-4-fake", 100)],
      failRegistrationFor: "context",
    })
    await expect(
      registerContextWindowPruning(failingContext.ctx, { experimental: { aggressive_truncation: true } }),
    ).rejects.toThrow("fixture hook registration failed: context")
    expect(failingContext.disposeCalls).toEqual([])
  })

  test("registers directly only for valid local configs and exact disabled hook names", async () => {
    const directory = project({})
    const host = createHost(directory)
    expect(await registerContextWindowPruning(host.ctx, undefined)).toBeUndefined()
    expect(
      await registerContextWindowPruning(host.ctx, { disabled_hooks: [CONTEXT_WINDOW_PRUNING_HOOK] }),
    ).toBeUndefined()
    expect(await registerContextWindowPruning(host.ctx, unsafeTestValue({ disabled_hooks: "invalid" }))).toBeUndefined()
    const nonLocal = createHost(directory, { workspaceID: "wrk_fixture" })
    expect(await registerContextWindowPruning(nonLocal.ctx, {})).toBeUndefined()

    const active = createHost(directory, { catalog: [catalogModel("gpt-4-fake", 100)] })
    const cleanup = await registerContextWindowPruning(active.ctx, {
      disabled_hooks: ["ANTHROPIC-CONTEXT-WINDOW-LIMIT-RECOVERY"],
    })
    try {
      const event = contextEvent([user([])])
      await active.context(event)
      expect((event.messages[0].content as unknown as Array<{ text: string }>)[0].text).toBe(EMPTY_PLACEHOLDER)
    } finally {
      await cleanup?.()
    }
  })
})
