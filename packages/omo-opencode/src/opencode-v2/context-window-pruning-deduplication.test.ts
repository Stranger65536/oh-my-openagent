import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { DynamicContextPruningConfigSchema } from "../config/schema/dynamic-context-pruning"
import { createToolSignature as createV1ToolSignature } from "../hooks/anthropic-context-window-limit-recovery/pruning-deduplication"
import {
  createDeduplicationSignature,
  deduplicateToolOutputs,
  resolveContextWindowDeduplication,
} from "./context-window-pruning-deduplication"
import { CONTEXT_WINDOW_PRUNING_HOOK } from "./context-window-pruning-policy"
import { PRUNING_NOTICE } from "./context-window-pruning-truncation"
import { registerContextWindowPruning } from "./context-window-pruning"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type ContextEvent = SessionHooks["context"]
type CompactionEvent = SessionHooks["compaction"]
type ContextMessage = ContextEvent["messages"][number]

const sessionA = "ses_main" as ContextEvent["sessionID"]
const agentID = Agent.ID.make("build")
const modelRef = Model.Ref.parse("fixture/gpt-4-fake")

function text(value: string) {
  return { type: "text", text: value }
}

function toolCall(id: string, name = "read", input: unknown = { path: "a.txt" }) {
  return { type: "tool-call", id, name, input, providerExecuted: false }
}

function toolResult(id: string, value: unknown, name = "read", resultType = "text") {
  return { type: "tool-result", id, name, result: { type: resultType, value }, providerExecuted: false }
}

function contentToolResult(id: string, blocks: unknown[], name = "read") {
  return { type: "tool-result", id, name, result: { type: "content", value: blocks }, providerExecuted: false }
}

function user(content: unknown[]): ContextMessage {
  return unsafeTestValue<ContextMessage>({ role: "user", content })
}

function assistant(content: unknown[]): ContextMessage {
  return unsafeTestValue<ContextMessage>({ role: "assistant", content })
}

function tool(content: unknown[]): ContextMessage {
  return unsafeTestValue<ContextMessage>({ role: "tool", content })
}

function resultOf(message: ContextMessage, partIndex = 0): { result: { type: string; value: unknown } } {
  return message.content[partIndex] as unknown as { result: { type: string; value: unknown } }
}

function duplicateReadMessages() {
  return [
    user([text("prompt")]),
    assistant([toolCall("call_read_1", "read", { path: "a.txt", offset: 0 })]),
    tool([toolResult("call_read_1", "FIRST_READ_OUTPUT", "read")]),
    assistant([toolCall("call_read_2", "read", { offset: 0, path: "a.txt" })]),
    tool([toolResult("call_read_2", "LATEST_READ_OUTPUT", "read")]),
  ]
}

function configWithPruning(pruning: unknown): OhMyOpenCodeConfig {
  return unsafeTestValue<OhMyOpenCodeConfig>({ experimental: { dynamic_context_pruning: pruning } })
}

function catalogModel(id: string, contextLimit: number, providerID = "fixture") {
  const base = Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id))
  return {
    ...base,
    enabled: true,
    limit: { ...base.limit, context: contextLimit, output: 8192 },
  }
}

function project(config: unknown = {}, rawConfig?: string) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-pruning-dedup-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), rawConfig ?? JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }))
  return directory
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

type HostOptions = { preview?: boolean; workspaceID?: string; parentID?: string }

function createHost(directory: string, options: HostOptions = {}) {
  const catalog = [catalogModel("gpt-4-fake", 100_000)]
  const bus = createEventBusTestHost({ directory })
  const base = createSessionHookTestHost()
  const listCalls: unknown[] = []
  const session = {
    ...base.session,
    async get({ sessionID }: { sessionID: string }) {
      return unsafeTestValue<Awaited<ReturnType<Plugin.Context["session"]["get"]>>>({
        id: sessionID,
        projectID: "project-fixture",
        location: { directory },
        time: { created: 0, updated: 0 },
        ...(options.parentID ? { parentID: options.parentID } : {}),
      })
    },
    async context() {
      return []
    },
    async compact() {
      return { id: "msg_compaction_1" }
    },
    async synthetic() {
      return { id: "msg_synthetic_1" }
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
    listCalls,
    async context(event: ContextEvent) {
      await base.dispatch("context", event)
    },
    async compaction(event: CompactionEvent) {
      await base.dispatch("compaction", event)
    },
  }
}

describe("OpenCode 2 context window pruning deduplication policy", () => {
  test("matches V1 sorted tool+argument signatures", () => {
    const cases: Array<[string, unknown]> = [
      ["read", { filePath: "/foo/bar.ts", content: "hello" }],
      ["read", { content: "hello", filePath: "/foo/bar.ts" }],
      ["edit", { nested: { z: 1, a: [3, { y: 2, x: 1 }] }, empty: null, flag: true }],
      ["shell", { command: "echo hi", timeout: undefined }],
      ["task", undefined],
    ]
    for (const [tool, input] of cases) {
      expect(createDeduplicationSignature(tool, input)).toBe(createV1ToolSignature(tool, input))
    }
    expect(createDeduplicationSignature("read", { path: "a" })).not.toBe(
      createDeduplicationSignature("write", { path: "a" }),
    )
    expect(createDeduplicationSignature("read", { path: "a" })).not.toBe(
      createDeduplicationSignature("read", { path: "b" }),
    )
  })

  test("preserves duplicate provider-executed tool calls and results untouched", () => {
    const providerCall = (id: string) => ({
      type: "tool-call",
      id,
      name: "web_search",
      input: { query: "same" },
      providerExecuted: true,
    })
    const providerResult = (id: string, value: string) => ({
      type: "tool-result",
      id,
      name: "web_search",
      result: { type: "text", value },
      providerExecuted: true,
    })
    const messages = [
      user([text("prompt")]),
      assistant([providerCall("p1")]),
      tool([providerResult("p1", "PROVIDER_FIRST")]),
      assistant([providerCall("p2")]),
      tool([providerResult("p2", "PROVIDER_LATEST")]),
    ]
    const snapshot = structuredClone(messages)

    const result = deduplicateToolOutputs(messages, new Set())

    expect(result.changed).toBe(false)
    expect(result.prunedCalls).toBe(0)
    expect(result.prunedOutputs).toBe(0)
    expect(result.messages).toBe(messages)
    expect(messages).toEqual(snapshot)
  })

  test("prunes earlier duplicate tool outputs, keeps the latest, and preserves pairing without mutation", () => {
    const messages = [
      ...duplicateReadMessages(),
      assistant([toolCall("call_other", "read", { path: "other.txt" })]),
      tool([toolResult("call_other", "OTHER_OUTPUT", "read")]),
    ]
    const snapshot = structuredClone(messages)
    const protectedTools = new Set<string>()

    const result = deduplicateToolOutputs(messages, protectedTools)

    expect(messages).toEqual(snapshot)
    expect(result.changed).toBe(true)
    expect(result.prunedCalls).toBe(1)
    expect(result.prunedOutputs).toBe(1)
    expect(result.messages).not.toBe(messages)
    expect(resultOf(result.messages[2]).result).toEqual({ type: "text", value: PRUNING_NOTICE })
    expect(resultOf(result.messages[4]).result).toEqual({ type: "text", value: "LATEST_READ_OUTPUT" })
    expect(resultOf(result.messages[6]).result).toEqual({ type: "text", value: "OTHER_OUTPUT" })
    const firstCall = result.messages[1].content[0] as unknown as Record<string, unknown>
    const secondCall = result.messages[3].content[0] as unknown as Record<string, unknown>
    expect(firstCall).toMatchObject({ type: "tool-call", id: "call_read_1", name: "read" })
    expect(secondCall).toMatchObject({ type: "tool-call", id: "call_read_2", name: "read" })
    expect(result.messages[2].content[0]).toMatchObject({ type: "tool-result", id: "call_read_1", name: "read" })
    expect(result.messages[4]).toBe(messages[4])
    expect(result.messages[6]).toBe(messages[6])
  })

  test("prunes every earlier duplicate across three or more calls", () => {
    const messages = [
      assistant([toolCall("c1", "read", { path: "same.txt" })]),
      tool([toolResult("c1", "ONE", "read")]),
      assistant([toolCall("c2", "read", { path: "same.txt" })]),
      tool([toolResult("c2", "TWO", "read")]),
      assistant([toolCall("c3", "read", { path: "same.txt" })]),
      tool([toolResult("c3", "THREE", "read")]),
    ]

    const result = deduplicateToolOutputs(messages, new Set())

    expect(result.prunedCalls).toBe(2)
    expect(result.prunedOutputs).toBe(2)
    expect(resultOf(result.messages[1]).result).toEqual({ type: "text", value: PRUNING_NOTICE })
    expect(resultOf(result.messages[3]).result).toEqual({ type: "text", value: PRUNING_NOTICE })
    expect(resultOf(result.messages[5]).result).toEqual({ type: "text", value: "THREE" })
  })

  test("leaves protected tools untouched while pruning unprotected duplicates", () => {
    const messages = [
      assistant([toolCall("t1", "task", { prompt: "same" })]),
      tool([toolResult("t1", "TASK_ONE", "task")]),
      assistant([toolCall("t2", "task", { prompt: "same" })]),
      tool([toolResult("t2", "TASK_TWO", "task")]),
      assistant([toolCall("r1", "read", { path: "a.txt" })]),
      tool([toolResult("r1", "READ_ONE", "read")]),
      assistant([toolCall("r2", "read", { path: "a.txt" })]),
      tool([toolResult("r2", "READ_TWO", "read")]),
    ]

    const result = deduplicateToolOutputs(messages, new Set(["task"]))

    expect(result.prunedCalls).toBe(1)
    expect(result.prunedOutputs).toBe(1)
    expect(resultOf(result.messages[1]).result).toEqual({ type: "text", value: "TASK_ONE" })
    expect(resultOf(result.messages[3]).result).toEqual({ type: "text", value: "TASK_TWO" })
    expect(resultOf(result.messages[5]).result).toEqual({ type: "text", value: PRUNING_NOTICE })
    expect(resultOf(result.messages[7]).result).toEqual({ type: "text", value: "READ_TWO" })
    expect(result.messages[1]).toBe(messages[1])
    expect(result.messages[3]).toBe(messages[3])
  })

  test("honors the V1 config gates and protected_tools defaults from the parsed schema", () => {
    expect(resolveContextWindowDeduplication(undefined)).toBeNull()
    expect(resolveContextWindowDeduplication({})).toBeNull()
    expect(resolveContextWindowDeduplication(configWithPruning({ enabled: false }))).toBeNull()
    expect(resolveContextWindowDeduplication(configWithPruning({ enabled: undefined }))).toBeNull()
    expect(
      resolveContextWindowDeduplication(
        configWithPruning({ enabled: true, strategies: { deduplication: { enabled: false } } }),
      ),
    ).toBeNull()
    expect(resolveContextWindowDeduplication(configWithPruning({ enabled: true }))).toEqual({
      protectedTools: new Set(),
    })
    expect(
      resolveContextWindowDeduplication(
        configWithPruning({
          enabled: true,
          strategies: { deduplication: { enabled: true } },
          protected_tools: ["read"],
        }),
      ),
    ).toEqual({ protectedTools: new Set(["read"]) })

    const parsed = DynamicContextPruningConfigSchema.parse({ enabled: true })
    const resolved = resolveContextWindowDeduplication(configWithPruning(parsed))
    expect(resolved).not.toBeNull()
    for (const name of [
      "task",
      "todowrite",
      "todoread",
      "lsp_rename",
      "session_read",
      "session_write",
      "session_search",
    ]) {
      expect(resolved?.protectedTools.has(name)).toBe(true)
    }
    expect(resolved?.protectedTools.has("read")).toBe(false)
  })

  test("replaces content, json, and error outputs with the V1 notice and skips empty or already noticed outputs", () => {
    const messages = [
      assistant([toolCall("c1", "read", { path: "c" }), toolCall("c2", "read", { path: "c" })]),
      tool([
        contentToolResult("c1", [text("BIG_CONTENT")]),
        toolResult("c2", JSON.stringify({ value: 1 }), "read", "json"),
      ]),
      assistant([toolCall("j1", "read", { path: "j" }), toolCall("j2", "read", { path: "j" })]),
      tool([
        toolResult("j1", JSON.stringify({ value: 2 }), "read", "json"),
        toolResult("j2", JSON.stringify({ value: 3 }), "read", "json"),
      ]),
      assistant([toolCall("e1", "shell", { command: "bad" }), toolCall("e2", "shell", { command: "bad" })]),
      tool([toolResult("e1", "ERROR_OUTPUT", "shell", "error"), toolResult("e2", "LATEST_ERROR", "shell", "error")]),
      assistant([toolCall("m1", "glob", { pattern: "*" }), toolCall("m2", "glob", { pattern: "*" })]),
      tool([toolResult("m1", "", "glob"), toolResult("m2", "", "glob")]),
    ]

    const result = deduplicateToolOutputs(messages, new Set())

    expect(result.prunedCalls).toBe(4)
    expect(result.prunedOutputs).toBe(3)
    expect(resultOf(result.messages[1]).result).toEqual({ type: "text", value: PRUNING_NOTICE })
    expect(resultOf(result.messages[1], 1).result).toEqual({ type: "json", value: JSON.stringify({ value: 1 }) })
    expect(resultOf(result.messages[3]).result).toEqual({ type: "text", value: PRUNING_NOTICE })
    expect(resultOf(result.messages[3], 1).result).toEqual({ type: "json", value: JSON.stringify({ value: 3 }) })
    expect(resultOf(result.messages[5]).result).toEqual({ type: "text", value: PRUNING_NOTICE })
    expect(resultOf(result.messages[5], 1).result).toEqual({ type: "error", value: "LATEST_ERROR" })
    expect(resultOf(result.messages[7], 0).result).toEqual({ type: "text", value: "" })
    expect(resultOf(result.messages[7], 1).result).toEqual({ type: "text", value: "" })
  })

  test("is idempotent and returns the same message references when nothing changes", () => {
    const messages = duplicateReadMessages()
    const first = deduplicateToolOutputs(messages, new Set())
    expect(first.changed).toBe(true)

    const second = deduplicateToolOutputs(first.messages, new Set())
    expect(second.changed).toBe(false)
    expect(second.messages).toBe(first.messages)
    expect(second.prunedCalls).toBe(1)
    expect(second.prunedOutputs).toBe(0)
    expect(resultOf(second.messages[2]).result).toEqual({ type: "text", value: PRUNING_NOTICE })
    expect(resultOf(second.messages[4]).result).toEqual({ type: "text", value: "LATEST_READ_OUTPUT" })

    const single = [assistant([toolCall("solo", "read", { path: "a" })]), tool([toolResult("solo", "ONE", "read")])]
    const unchanged = deduplicateToolOutputs(single, new Set())
    expect(unchanged.changed).toBe(false)
    expect(unchanged.messages).toBe(single)
    expect(unchanged.prunedCalls).toBe(0)
    expect(unchanged.prunedOutputs).toBe(0)
  })

  test("counts duplicate calls without rewriting messages when their outputs are missing", () => {
    const messages = [
      assistant([toolCall("c1", "read", { path: "a" })]),
      assistant([toolCall("c2", "read", { path: "a" })]),
    ]

    const result = deduplicateToolOutputs(messages, new Set())

    expect(result.changed).toBe(false)
    expect(result.messages).toBe(messages)
    expect(result.prunedCalls).toBe(1)
    expect(result.prunedOutputs).toBe(0)
  })

  test("is deterministic across repeated runs on fresh inputs", () => {
    const source = duplicateReadMessages()
    const first = deduplicateToolOutputs(structuredClone(source), new Set())
    const second = deduplicateToolOutputs(structuredClone(source), new Set())
    expect(second).toEqual(first)
  })
})

describe("OpenCode 2 context window pruning deduplication preview registration", () => {
  test("prunes duplicate request-time outputs on context and compaction and honors default protected tools", async () => {
    const directory = project({ experimental: { dynamic_context_pruning: { enabled: true } } })
    const file = join(directory, ".omo", "omo.json")
    const before = readFileSync(file, "utf8")
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      const source = [
        ...duplicateReadMessages(),
        assistant([toolCall("call_session_1", "session_read", { sessionID: "x" })]),
        tool([toolResult("call_session_1", "FIRST_SESSION_OUTPUT", "session_read")]),
        assistant([toolCall("call_session_2", "session_read", { sessionID: "x" })]),
        tool([toolResult("call_session_2", "LATEST_SESSION_OUTPUT", "session_read")]),
      ]
      const context = contextEvent(source)
      await host.context(context)
      expect(context.messages).not.toBe(source)
      expect(resultOf(context.messages[2]).result).toEqual({ type: "text", value: PRUNING_NOTICE })
      expect(resultOf(context.messages[4]).result).toEqual({ type: "text", value: "LATEST_READ_OUTPUT" })
      expect(resultOf(context.messages[6]).result).toEqual({ type: "text", value: "FIRST_SESSION_OUTPUT" })
      expect(resultOf(context.messages[8]).result).toEqual({ type: "text", value: "LATEST_SESSION_OUTPUT" })

      const compaction = compactionEvent(source)
      await host.compaction(compaction)
      expect(resultOf(compaction.messages[2]).result).toEqual({ type: "text", value: PRUNING_NOTICE })
      expect(resultOf(compaction.messages[4]).result).toEqual({ type: "text", value: "LATEST_READ_OUTPUT" })

      const resolved = compactionEvent(source, { result: { summary: "existing" } })
      await host.compaction(resolved)
      expect(resolved.messages).toBe(source)

      expect(readFileSync(file, "utf8")).toBe(before)
      expect(host.listCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
    const afterMessages = duplicateReadMessages()
    const after = contextEvent(afterMessages)
    await host.context(after)
    expect(after.messages).toBe(afterMessages)
  })

  test("stays inert for preview off, invalid config, disabled hook, non-local workspace, and strategy off", async () => {
    const scenarios = [
      {
        label: "preview off",
        preview: false,
        config: { experimental: { dynamic_context_pruning: { enabled: true } } },
      },
      {
        label: "invalid config",
        preview: true,
        rawConfig: JSON.stringify({ "[opencode]": { disabled_hooks: "invalid" } }),
      },
      {
        label: "hook disabled",
        preview: true,
        config: {
          experimental: { dynamic_context_pruning: { enabled: true } },
          disabled_hooks: [CONTEXT_WINDOW_PRUNING_HOOK],
        },
      },
      {
        label: "non-local workspace",
        preview: true,
        config: { experimental: { dynamic_context_pruning: { enabled: true } } },
        workspaceID: "wrk_fixture",
      },
      {
        label: "dynamic pruning disabled",
        preview: true,
        config: { experimental: { dynamic_context_pruning: { enabled: false } } },
      },
      {
        label: "deduplication strategy disabled",
        preview: true,
        config: {
          experimental: {
            dynamic_context_pruning: { enabled: true, strategies: { deduplication: { enabled: false } } },
          },
        },
      },
    ] as const

    for (const scenario of scenarios) {
      const directory = project(scenario.config ?? {}, "rawConfig" in scenario ? scenario.rawConfig : undefined)
      const host = createHost(directory, {
        preview: scenario.preview,
        ...("workspaceID" in scenario ? { workspaceID: scenario.workspaceID } : {}),
      })
      const cleanup = await opencodeV2Server.setup(host.ctx)
      try {
        const messages = duplicateReadMessages()
        const context = contextEvent(messages)
        await host.context(context)
        expect(context.messages, scenario.label).toBe(messages)
        expect(resultOf(context.messages[2]).result).toEqual({ type: "text", value: "FIRST_READ_OUTPUT" })

        const compaction = compactionEvent(messages)
        await host.compaction(compaction)
        expect(compaction.messages, scenario.label).toBe(messages)
        expect(resultOf(compaction.messages[2]).result).toEqual({ type: "text", value: "FIRST_READ_OUTPUT" })
      } finally {
        await cleanup?.()
      }
    }
  })

  test("registers directly only for valid configs and exact disabled hook names with explicit protected tools", async () => {
    const directory = project({})
    const host = createHost(directory)
    expect(await registerContextWindowPruning(host.ctx, undefined)).toBeUndefined()
    expect(
      await registerContextWindowPruning(host.ctx, {
        experimental: { dynamic_context_pruning: { enabled: true } },
        disabled_hooks: [CONTEXT_WINDOW_PRUNING_HOOK],
      }),
    ).toBeUndefined()
    expect(await registerContextWindowPruning(host.ctx, unsafeTestValue({ disabled_hooks: "invalid" }))).toBeUndefined()
    const nonLocal = createHost(directory, { workspaceID: "wrk_fixture" })
    expect(
      await registerContextWindowPruning(nonLocal.ctx, {
        experimental: { dynamic_context_pruning: { enabled: true } },
      }),
    ).toBeUndefined()

    const cleanup = await registerContextWindowPruning(host.ctx, {
      experimental: {
        dynamic_context_pruning: {
          enabled: true,
          protected_tools: ["session_read"],
          strategies: { deduplication: { enabled: true } },
        },
      },
    })
    try {
      const source = [
        ...duplicateReadMessages(),
        assistant([toolCall("call_session_1", "session_read", { sessionID: "x" })]),
        tool([toolResult("call_session_1", "FIRST_SESSION_OUTPUT", "session_read")]),
        assistant([toolCall("call_session_2", "session_read", { sessionID: "x" })]),
        tool([toolResult("call_session_2", "LATEST_SESSION_OUTPUT", "session_read")]),
      ]
      const event = contextEvent(source)
      await host.context(event)
      expect(resultOf(event.messages[2]).result).toEqual({ type: "text", value: PRUNING_NOTICE })
      expect(resultOf(event.messages[4]).result).toEqual({ type: "text", value: "LATEST_READ_OUTPUT" })
      expect(resultOf(event.messages[6]).result).toEqual({ type: "text", value: "FIRST_SESSION_OUTPUT" })
      expect(resultOf(event.messages[8]).result).toEqual({ type: "text", value: "LATEST_SESSION_OUTPUT" })
      expect(host.listCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
  })
})
