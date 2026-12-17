import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { SessionModelRequest } from "@opencode/plugin/promise/session"
import { CallID, Error as ToolError, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { registerDynamicToolOutputTruncation, resolveContextWindowUsage } from "./dynamic-tool-output-truncation"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>
type ToolHookHandler<Name extends keyof ToolHooks> = (event: ToolHooks[Name]) => void | Promise<void>
type SessionHookHandler = (event: SessionModelRequest) => void | Promise<void>
type SessionHookName = "model.request"
type ModelRequestFixture = {
  readonly sessionID?: string
  readonly kind?: "primary" | "compaction" | "title" | "generate"
  readonly model?: { readonly providerID: string; readonly id: string }
}

const NOTICE = "\n\n[Output truncated due to context window limit]"
const SUPPRESSED = "[Output suppressed - context window exhausted]"
const fixtureFile = Object.freeze({ type: "file", uri: "file:///fixture.png", mime: "image/png" } as const)
const invocation = {
  tool: "webfetch",
  codemode: false,
  agent: Agent.ID.make("build"),
  sessionID: "session-fixture" as AfterEvent["sessionID"],
  messageID: "message-fixture" as AfterEvent["messageID"],
  id: CallID.make("call-fixture"),
  input: { url: "https://fixture.invalid/" },
}

function catalogModel(id = "gpt-5.4-mini", contextLimit = 200_000, providerID = "openai") {
  const base = Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id))
  return { ...base, enabled: true, limit: { ...base.limit, context: contextLimit, output: 8192 } }
}

function measuredAssistant(
  input: number,
  options: {
    output?: number
    cacheRead?: number
    cacheWrite?: number
    reasoning?: number
    model?: { providerID: string; id: string } | null
  } = {},
) {
  return {
    id: "msg_measured",
    type: "assistant",
    ...(options.model === null ? {} : { model: options.model ?? { providerID: "openai", id: "gpt-5.4-mini" } }),
    tokens: {
      input,
      output: options.output ?? 0,
      reasoning: options.reasoning ?? 0,
      cache: { read: options.cacheRead ?? 0, write: options.cacheWrite ?? 0 },
    },
  }
}

function tokenlessAssistant() {
  return {
    id: "msg_current",
    type: "assistant",
    model: { providerID: "openai", id: "gpt-5.4-mini" },
    content: [{ type: "tool", name: "grep" }],
  }
}

function completed(
  options: {
    tool?: string
    content?: Result["content"]
    result?: Result
    codemode?: boolean
    metadata?: Record<string, unknown>
  } = {},
): Completed {
  const result =
    options.result ??
    ({
      content: options.content ?? "",
      ...(options.metadata ? { metadata: options.metadata } : {}),
    } as Result)
  return {
    ...invocation,
    tool: options.tool ?? invocation.tool,
    codemode: options.codemode ?? false,
    status: "completed",
    result,
  }
}

type DirectHostOptions = {
  config?: OhMyOpenCodeConfig | undefined
  workspaceID?: string
  directory?: string
  messages?: unknown[]
  models?: unknown[]
  context?: (input: { sessionID: string }, requestOptions?: { signal?: AbortSignal }) => Promise<unknown>
  list?: (input?: unknown, requestOptions?: { signal?: AbortSignal }) => Promise<{ data: unknown[] }>
  contextError?: unknown
  listError?: unknown
  sessionHookFailure?: unknown
  toolHookFailure?: unknown
  disposeFailure?: { hook: "model.request" | "execute.after"; error: Error }
}

function createDirectHost(options: DirectHostOptions = {}) {
  const directory = options.directory ?? join(tmpdir(), "omo-v2-dynamic-truncation-direct")
  let messages = options.messages ?? []
  let models = options.models ?? []
  let contextCalls = 0
  let modelListCalls = 0
  const modelRequestHandlers = new Set<SessionHookHandler>()
  const tools = createToolHookTestHost()
  const session = {
    async context(input: { sessionID: string }, requestOptions?: { signal?: AbortSignal }) {
      contextCalls += 1
      if (options.context) return options.context(input, requestOptions)
      if (options.contextError !== undefined) throw options.contextError
      return messages
    },
    async hook(name: SessionHookName, handler: SessionHookHandler) {
      if (options.sessionHookFailure !== undefined) throw options.sessionHookFailure
      if (name === "model.request") modelRequestHandlers.add(handler)
      return {
        async dispose() {
          modelRequestHandlers.delete(handler)
          if (options.disposeFailure?.hook === "model.request") throw options.disposeFailure.error
        },
      }
    },
  }
  const model = {
    async list(input?: unknown, requestOptions?: { signal?: AbortSignal }) {
      modelListCalls += 1
      if (options.list) return options.list(input, requestOptions)
      if (options.listError !== undefined) throw options.listError
      return { data: models }
    },
  }
  const tool = {
    ...tools.tool,
    async hook<Name extends keyof ToolHooks>(name: Name, handler: ToolHookHandler<Name>) {
      if (name === "execute.after" && options.toolHookFailure !== undefined) throw options.toolHookFailure
      const registration = await tools.tool.hook(name, handler)
      if (name === "execute.after" && options.disposeFailure?.hook === "execute.after") {
        return {
          async dispose() {
            await registration.dispose()
            throw options.disposeFailure!.error
          },
        }
      }
      return registration
    },
  }
  const context = {
    tool,
    session,
    model,
    location: {
      directory,
      ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}),
    },
  }
  return {
    tools,
    context,
    register: (config: OhMyOpenCodeConfig | undefined) =>
      registerDynamicToolOutputTruncation(
        context as unknown as Parameters<typeof registerDynamicToolOutputTruncation>[0],
        config,
      ),
    async dispatchModelRequest(event: ModelRequestFixture = {}) {
      const payload = unsafeTestValue<SessionModelRequest>({
        sessionID: event.sessionID ?? invocation.sessionID,
        agent: Agent.ID.make("build"),
        kind: event.kind ?? "primary",
        model: event.model ?? { providerID: "openai", id: "gpt-5.4-mini" },
        headers: {},
      })
      for (const handler of [...modelRequestHandlers]) await handler(payload)
    },
    registeredModelRequest: () => modelRequestHandlers.size,
    registeredToolAfter: () => tools.registered("execute.after"),
    contextCalls: () => contextCalls,
    modelListCalls: () => modelListCalls,
    setMessages(next: unknown[]) {
      messages = next
    },
    setModels(next: unknown[]) {
      models = next
    },
  }
}

async function setupDirect(options: DirectHostOptions = {}) {
  const host = createDirectHost(options)
  const config = "config" in options ? options.config : {}
  const cleanup = await host.register(config)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { ...host, cleanup }
}

function subscribeToEvents({ signal }: { signal?: AbortSignal; types?: readonly string[] }) {
  return (async function* () {
    if (!signal || signal.aborted) return
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
  })()
}

function serverFixture(
  options: {
    config?: unknown
    experimentalV2?: boolean
    workspaceID?: string
    messages?: unknown[]
    models?: unknown[]
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-dynamic-truncation-server-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? { "[opencode]": {} }))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const tools = createToolHookTestHost()
  const models = options.models ?? [catalogModel()]
  const messages = options.messages ?? [measuredAssistant(190_000)]
  const sessions = createSessionHookTestHost(async () => messages)
  const context = {
    app: { version: "2.5.1" },
    options:
      options.experimentalV2 === undefined ? { experimentalV2: true } : { experimentalV2: options.experimentalV2 },
    location: {
      directory,
      ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}),
    },
    tool: tools.tool,
    session: {
      ...sessions.session,
      async get({ sessionID }: { sessionID: string }) {
        return {
          id: sessionID,
          time: { created: 1, updated: 1 },
          cost: 0,
          tokens: {},
          location: { directory },
        }
      },
      async synthetic() {
        throw new Error("Unexpected synthetic admission")
      },
      prompt() {
        throw new Error("Unexpected plugin prompt admission")
      },
      compact() {
        throw new Error("Unexpected plugin compaction admission")
      },
      command() {
        throw new Error("Unexpected plugin command admission")
      },
    },
    mcp: createMcpTestHost().mcp,
    agent: {
      async transform() {
        return { async dispose() {} }
      },
    },
    model: {
      async list() {
        return { data: models }
      },
      async default() {
        return { data: models[0] }
      },
    },
    event: { subscribe: subscribeToEvents },
  } as unknown as Plugin.Context
  return { directory, tools, context }
}

async function mounted(options: Parameters<typeof serverFixture>[0] = {}) {
  const host = serverFixture(options)
  let cleanup: Plugin.Cleanup | undefined = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    const current = cleanup
    cleanup = undefined
    await current?.()
  })
  return {
    ...host,
    cleanup: async () => {
      const current = cleanup
      cleanup = undefined
      await current?.()
    },
  }
}

describe("OpenCode 2 dynamic tool output truncation", () => {
  test("#given no measured assistant usage #when webfetch and grep complete #then the static 10k and 50k token caps apply", async () => {
    // given
    const host = await setupDirect({
      messages: [{ type: "user", id: "msg_user", text: "hello" }],
      models: [catalogModel()],
    })
    const webfetchEvent = completed({ content: "x".repeat(40_001) })
    const grepEvent = completed({ tool: "grep", content: "x".repeat(200_001) })

    // when
    await host.tools.dispatch("execute.after", webfetchEvent)
    await host.tools.dispatch("execute.after", grepEvent)

    // then
    expect(webfetchEvent.result.content).toBe(`${"x".repeat(40_000 - NOTICE.length)}${NOTICE}`)
    expect(grepEvent.result.content).toBe(`${"x".repeat(200_000 - NOTICE.length)}${NOTICE}`)
    expect(host.contextCalls()).toBe(2)
    expect(host.modelListCalls()).toBe(0)
  })

  test("#given measured assistant tokens including cache writes #when a trailing tokenless step exists #then the dynamic remaining budget bounds output", async () => {
    // given
    const host = await setupDirect({
      messages: [
        measuredAssistant(170_000, { output: 1_000, cacheRead: 18_000, cacheWrite: 1_000 }),
        tokenlessAssistant(),
      ],
      models: [catalogModel()],
    })
    const event = completed({ content: "y".repeat(50_001) })

    // when
    await host.tools.dispatch("execute.after", event)

    // then - used = 190000, remaining = 10000, budget = min(5000, 10000) tokens = 20000 chars
    expect(event.result.content).toBe(`${"y".repeat(20_000 - NOTICE.length)}${NOTICE}`)
  })

  test("#given abundant remaining context #when output exceeds the static target #then the static target still bounds output", async () => {
    // given
    const host = await setupDirect({ messages: [measuredAssistant(1_000)], models: [catalogModel()] })
    const event = completed({ content: "s".repeat(40_001) })

    // when
    await host.tools.dispatch("execute.after", event)

    // then
    expect(event.result.content).toBe(`${"s".repeat(40_000 - NOTICE.length)}${NOTICE}`)
    expect(host.contextCalls()).toBe(1)
  })

  test("#given a tracked primary model #when the measured assistant model differs #then the current request model limit determines the budget", async () => {
    // given
    const host = await setupDirect({
      messages: [measuredAssistant(9_000, { model: { providerID: "other", id: "small-model" } })],
      models: [catalogModel("gpt-5.4-mini", 200_000), catalogModel("small-model", 10_000, "other")],
    })
    await host.dispatchModelRequest({ kind: "primary", model: { providerID: "openai", id: "gpt-5.4-mini" } })
    const event = completed({ content: "m".repeat(50_001) })

    // when
    await host.tools.dispatch("execute.after", event)

    // then - remaining = 191000, budget = static 10000 tokens = 40000 chars
    expect(event.result.content).toBe(`${"m".repeat(40_000 - NOTICE.length)}${NOTICE}`)
  })

  test("#given no tracked model #when the measured assistant model differs #then the measured model limit determines the budget", async () => {
    // given
    const host = await setupDirect({
      messages: [measuredAssistant(9_000, { model: { providerID: "other", id: "small-model" } })],
      models: [catalogModel("gpt-5.4-mini", 200_000), catalogModel("small-model", 10_000, "other")],
    })
    const event = completed({ content: "m".repeat(5_001) })

    // when
    await host.tools.dispatch("execute.after", event)

    // then - remaining = 1000, budget = 500 tokens = 2000 chars
    expect(event.result.content).toBe(`${"m".repeat(2_000 - NOTICE.length)}${NOTICE}`)
  })

  test("#given exhausted context #when a result has text and media #then text is suppressed once and media, metadata, and output survive", async () => {
    // given
    const metadata = Object.freeze({ source: "fixture" })
    const output = Object.freeze({ checksum: 42 })
    const first = Object.freeze({ type: "text", text: "first" } as const)
    const second = Object.freeze({ type: "text", text: "second" } as const)
    const host = await setupDirect({
      messages: [measuredAssistant(210_000)],
      models: [catalogModel()],
    })
    const event = {
      ...completed({}),
      result: Object.freeze({
        content: Object.freeze([first, fixtureFile, second, fixtureFile]),
        output,
        metadata,
      }),
    }

    // when
    await host.tools.dispatch("execute.after", event)
    const firstResult = event.result
    await host.tools.dispatch("execute.after", event)

    // then
    expect(event.result).toBe(firstResult)
    expect(event.result.content).toEqual([{ type: "text", text: SUPPRESSED }, fixtureFile, fixtureFile])
    expect(event.result.metadata).toBe(metadata)
    expect(event.result.output).toBe(output)
    expect(host.contextCalls()).toBe(1)

    // when - short string output is suppressed too, while media-only content is preserved
    const stringEvent = completed({ content: "short output" })
    await host.tools.dispatch("execute.after", stringEvent)
    const mediaOnlyResult = { content: Object.freeze([fixtureFile]), metadata }
    const mediaOnly = completed({ result: mediaOnlyResult })
    await host.tools.dispatch("execute.after", mediaOnly)

    // then
    expect(stringEvent.result.content).toBe(SUPPRESSED)
    expect(mediaOnly.result).toBe(mediaOnlyResult)
  })

  test.each([
    { label: "no assistant messages", options: { messages: [{ type: "user", id: "msg_user", text: "hi" }] } },
    { label: "current assistant has no tokens", options: { messages: [tokenlessAssistant()] } },
    {
      label: "assistant token object has no numeric fields",
      options: {
        messages: [
          {
            id: "msg_empty_tokens",
            type: "assistant",
            model: { providerID: "openai", id: "gpt-5.4-mini" },
            tokens: {},
          },
        ],
      },
    },
    {
      label: "measured assistant model missing without tracked model",
      options: { messages: [measuredAssistant(190_000, { model: null })] },
    },
    {
      label: "model catalog has no matching model",
      options: { models: [catalogModel("other-model", 200_000)] },
    },
    { label: "model context limit is invalid", options: { models: [catalogModel("gpt-5.4-mini", 0)] } },
    {
      label: "session context read fails",
      options: { contextError: new Error("context unavailable") },
    },
    {
      label: "model catalog read fails",
      options: { listError: new Error("catalog unavailable") },
    },
  ] as Array<{ label: string; options: DirectHostOptions }>)(
    "#given usage unavailable ($label) #when webfetch completes #then the static cap applies",
    async ({ options }) => {
      // given
      const host = await setupDirect({
        messages: [measuredAssistant(190_000)],
        models: [catalogModel()],
        ...options,
      })
      const event = completed({ content: "f".repeat(40_001) })

      // when
      await host.tools.dispatch("execute.after", event)

      // then
      expect(event.result.content).toBe(`${"f".repeat(40_000 - NOTICE.length)}${NOTICE}`)
    },
  )

  test("#given measured tokens without a model #when a primary model.request is observed #then that model resolves the budget", async () => {
    // given
    const host = await setupDirect({
      messages: [measuredAssistant(190_000, { model: null })],
      models: [catalogModel()],
    })
    const before = completed({ content: "w".repeat(50_001) })
    await host.tools.dispatch("execute.after", before)
    expect(before.result.content).toBe(`${"w".repeat(40_000 - NOTICE.length)}${NOTICE}`)

    // when
    await host.dispatchModelRequest({ kind: "title", model: { providerID: "other", id: "title" } })
    const afterTitle = completed({ content: "w".repeat(50_001) })
    await host.tools.dispatch("execute.after", afterTitle)
    await host.dispatchModelRequest({ kind: "primary", model: { providerID: "openai", id: "gpt-5.4-mini" } })
    const afterPrimary = completed({ content: "w".repeat(50_001) })
    await host.tools.dispatch("execute.after", afterPrimary)
    await host.dispatchModelRequest({ kind: "compaction", model: { providerID: "other", id: "compaction" } })
    const afterCompaction = completed({ content: "w".repeat(50_001) })
    await host.tools.dispatch("execute.after", afterCompaction)

    // then
    expect(afterTitle.result.content).toBe(`${"w".repeat(40_000 - NOTICE.length)}${NOTICE}`)
    expect(afterPrimary.result.content).toBe(`${"w".repeat(20_000 - NOTICE.length)}${NOTICE}`)
    expect(afterCompaction.result.content).toBe(`${"w".repeat(20_000 - NOTICE.length)}${NOTICE}`)
  })

  test("#given truncate_all_tool_outputs #when unlisted tools complete #then only configured runs truncate them", async () => {
    // given
    const defaultHost = await setupDirect({
      messages: [measuredAssistant(190_000)],
      models: [catalogModel()],
    })
    const readContent = "r".repeat(240_000)
    const readEvent = completed({ tool: "read", content: readContent })
    await defaultHost.tools.dispatch("execute.after", readEvent)
    expect(readEvent.result.content).toBe(readContent)
    expect(defaultHost.contextCalls()).toBe(0)

    // when
    const truncateAllHost = await setupDirect({
      messages: [measuredAssistant(190_000)],
      models: [catalogModel()],
      config: { experimental: { truncate_all_tool_outputs: true } },
    })
    const customEvent = completed({ tool: "custom", content: "c".repeat(50_001) })
    await truncateAllHost.tools.dispatch("execute.after", customEvent)

    // then
    expect(customEvent.result.content).toBe(`${"c".repeat(20_000 - NOTICE.length)}${NOTICE}`)
  })

  test.each([199_999, 199_990, 199_976])(
    "#given remaining context %p tokens #when a multi-line output has an oversized header #then output is limited to the notice",
    async (usedTokens) => {
      // given
      const contentNotice = "\n\n[Content truncated due to context window limit]"
      const host = await setupDirect({
        messages: [measuredAssistant(usedTokens)],
        models: [catalogModel()],
      })
      const text = `${"h".repeat(5_000)}\nline2\nline3\nline4`

      // when
      const event = completed({ content: text })
      await host.tools.dispatch("execute.after", event)
      const partsEvent = {
        ...completed({}),
        result: Object.freeze({
          content: Object.freeze([{ type: "text", text } as const, fixtureFile]),
        }),
      }
      await host.tools.dispatch("execute.after", partsEvent)
      const singleLine = completed({ content: "s".repeat(5_000) })
      await host.tools.dispatch("execute.after", singleLine)

      // then
      expect(event.result.content).toBe(contentNotice)
      expect(partsEvent.result.content).toEqual([{ type: "text", text: contentNotice }, fixtureFile])
      expect(singleLine.result.content).toBe("\n\n[Output truncated due to context window limit]")
    },
  )

  test("#given a dynamic text-part budget #when media parts and an emoji surround the cut #then the budget is shared without splitting UTF-16 and metadata survives", async () => {
    // given
    const metadata = Object.freeze({ source: "fixture" })
    const output = Object.freeze({ checksum: 42 })
    const first = Object.freeze({ type: "text", text: "a".repeat(10_000) } as const)
    const second = Object.freeze({ type: "text", text: "b".repeat(10_000) } as const)
    const third = Object.freeze({ type: "text", text: "c".repeat(10_000) } as const)
    const host = await setupDirect({
      messages: [measuredAssistant(192_000)],
      models: [catalogModel()],
    })
    const partsEvent = {
      ...completed({}),
      result: Object.freeze({
        content: Object.freeze([first, fixtureFile, second, third, fixtureFile]),
        output,
        metadata,
      }),
    }

    // when
    await host.tools.dispatch("execute.after", partsEvent)

    // then - remaining = 8000, budget = 4000 tokens = 16000 chars
    expect(partsEvent.result.content).toEqual([
      first,
      fixtureFile,
      { type: "text", text: `${"b".repeat(6_000 - NOTICE.length)}${NOTICE}` },
      fixtureFile,
    ])
    expect(partsEvent.result.metadata).toBe(metadata)
    expect(partsEvent.result.output).toBe(output)

    // when - single-line surrogate boundary
    const prefix = "界".repeat(16_000 - NOTICE.length - 1)
    const surrogateEvent = {
      ...completed({}),
      result: Object.freeze({ content: `${prefix}😀${"x".repeat(50_000)}`, metadata }),
    }
    await host.tools.dispatch("execute.after", surrogateEvent)

    // then
    expect(surrogateEvent.result.content).toBe(`${prefix}${NOTICE}`)
    expect(surrogateEvent.result.metadata).toBe(metadata)

    // when - multi-line oversized header with odd-length content notice and an emoji at the cut
    const emoji = "\uD83D\uDE00"
    const line1 = "a".repeat(1_000)
    const line2 = "b".repeat(1_000)
    const line3 = `${"c".repeat(13_948)}${emoji}z`
    const headerText = `${line1}\n${line2}\n${line3}`
    expect(headerText.indexOf(emoji)).toBe(15_950)
    const oddEvent = {
      ...completed({}),
      result: Object.freeze({
        content: `${headerText}\n${"x".repeat(5_000)}`,
        metadata,
      }),
    }
    await host.tools.dispatch("execute.after", oddEvent)

    // then
    expect(oddEvent.result.content).toBe(
      `${line1}\n${line2}\n${"c".repeat(13_948)}\n\n[Content truncated due to context window limit]`,
    )
    expect(oddEvent.result.metadata).toBe(metadata)
  })

  test("#given native truncation, code mode, errors, existing notices, and repeated dispatch #when results complete #then no double truncation occurs", async () => {
    // given
    const host = await setupDirect({
      messages: [measuredAssistant(190_000)],
      models: [catalogModel()],
    })
    const metadata = Object.freeze({ source: "fixture" })
    const event = completed({ content: "d".repeat(50_001), metadata })

    // when
    await host.tools.dispatch("execute.after", event)
    const firstResult = event.result
    await host.tools.dispatch("execute.after", event)

    // then
    expect(event.result).toBe(firstResult)
    expect(event.result.content).toBe(`${"d".repeat(20_000 - NOTICE.length)}${NOTICE}`)
    expect(event.result.metadata).toBe(metadata)
    expect(host.contextCalls()).toBe(1)

    // when - native metadata, code mode, error, and existing notice pass through without usage reads
    const nativeResult = { content: "n".repeat(50_001), metadata: { truncated: true } }
    const nativeEvent = completed({ result: nativeResult })
    const codemodeEvent = completed({ content: "codemode".repeat(10_000), codemode: true })
    const cause = new Error("fixture cause")
    const errorEvent: AfterEvent = {
      ...invocation,
      status: "error",
      error: new ToolError({ message: "fixture failure", error: cause }),
    }
    const existingContent = `${"e".repeat(50_001)}\n\n[2 more lines truncated due to context window limit]`
    const existingEvent = completed({ content: existingContent })
    const existingResult = existingEvent.result
    await host.tools.dispatch("execute.after", nativeEvent)
    await host.tools.dispatch("execute.after", codemodeEvent)
    await host.tools.dispatch("execute.after", errorEvent)
    await host.tools.dispatch("execute.after", existingEvent)

    // then
    expect(nativeEvent.result).toBe(nativeResult)
    expect(codemodeEvent.result.content).toBe("codemode".repeat(10_000))
    expect(errorEvent.status).toBe("error")
    expect(errorEvent.status === "error" && errorEvent.error.error).toBe(cause)
    expect(existingEvent.result).toBe(existingResult)
    expect(host.contextCalls()).toBe(1)
  })

  test("#given preview, disabled, invalid, and workspace gates #when grep completes #then truncation follows the gate", async () => {
    // given
    const original = "g".repeat(60_000)
    const activeOutput = `${"g".repeat(20_000 - NOTICE.length)}${NOTICE}`
    const cases = [
      { label: "preview on", options: {}, active: true },
      { label: "preview off", options: { experimentalV2: false }, active: false },
      {
        label: "hook disabled",
        options: { config: { "[opencode]": { disabled_hooks: ["tool-output-truncator"] } } },
        active: false,
      },
      {
        label: "differently cased hook name",
        options: {
          config: { "[opencode]": { disabled_hooks: ["tool-output-truncator".toUpperCase()] } },
        },
        active: true,
      },
      {
        label: "invalid config",
        options: { config: { "[opencode]": { disabled_hooks: "tool-output-truncator" } } },
        active: false,
      },
      { label: "non-local workspace", options: { workspaceID: "wrk_fixture" }, active: false },
    ] as const
    for (const spec of cases) {
      // when
      const host = await mounted(spec.options)
      const event = completed({ tool: "grep", content: original })
      await host.tools.dispatch("execute.after", event)

      // then
      expect(event.result.content, spec.label).toBe(spec.active ? activeOutput : original)
      await host.cleanup()
    }
  })

  test("#given the model.request and tool hooks #when cleanup runs or disposal fails #then cleanup is idempotent and aggregates errors", async () => {
    // given
    const disposeFailure = new Error("fixture dispose failure")
    const host = createDirectHost({
      messages: [measuredAssistant(190_000)],
      models: [catalogModel()],
      disposeFailure: { hook: "execute.after", error: disposeFailure },
    })
    const cleanup = await host.register({})
    if (!cleanup) throw new Error("expected cleanup")

    // when
    const firstCleanup = cleanup()
    const secondCleanup = cleanup()

    // then
    await expect(firstCleanup).rejects.toBeInstanceOf(AggregateError)
    await expect(firstCleanup).rejects.toMatchObject({ errors: [disposeFailure] })
    await expect(secondCleanup).resolves.toBeUndefined()
    expect(host.registeredModelRequest()).toBe(0)
    expect(host.registeredToolAfter()).toBe(0)

    // given - a late dispatch after cleanup
    const late = completed({ content: "q".repeat(50_001) })
    await host.tools.dispatch("execute.after", late)
    expect(late.result.content).toBe("q".repeat(50_001))
  })

  test("#given cleanup during an in-flight usage read #when the read resolves #then the late result is not mutated", async () => {
    // given
    const deferred = Promise.withResolvers<unknown>()
    const host = await setupDirect({
      context: () => deferred.promise,
      models: [catalogModel()],
    })
    const event = completed({ content: "q".repeat(50_001) })

    // when
    const dispatch = host.tools.dispatch("execute.after", event)
    await host.cleanup()
    deferred.resolve([measuredAssistant(190_000)])
    await dispatch

    // then
    expect(event.result.content).toBe("q".repeat(50_001))
    expect(host.registeredModelRequest()).toBe(0)
    expect(host.registeredToolAfter()).toBe(0)
    expect(host.contextCalls()).toBe(1)
  })

  test("#given hook registration fails #when registering #then setup fails and rolls back earlier registrations", async () => {
    // given - tool hook failure rolls back the model.request hook
    const toolFailure = new Error("fixture tool hook failure")
    const toolHost = createDirectHost({ toolHookFailure: toolFailure })

    // when / then
    await expect(toolHost.register({})).rejects.toBe(toolFailure)
    expect(toolHost.registeredModelRequest()).toBe(0)
    expect(toolHost.registeredToolAfter()).toBe(0)

    // given - session hook failure leaves no tool hook
    const sessionFailure = new Error("fixture session hook failure")
    const sessionHost = createDirectHost({ sessionHookFailure: sessionFailure })

    // when / then
    await expect(sessionHost.register({})).rejects.toBe(sessionFailure)
    expect(sessionHost.registeredModelRequest()).toBe(0)
    expect(sessionHost.registeredToolAfter()).toBe(0)
  })

  test("#given a hanging usage read #when the timeout elapses #then usage resolves unavailable", async () => {
    // given
    const host = createDirectHost({
      context: (_input, requestOptions) =>
        new Promise((_, reject) => {
          const signal = requestOptions?.signal
          if (!signal) {
            reject(new Error("missing timeout signal"))
            return
          }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        }),
    })

    // when
    const usage = await resolveContextWindowUsage(
      host.context as unknown as Parameters<typeof resolveContextWindowUsage>[0],
      invocation.sessionID,
      undefined,
      { timeoutMs: 20 },
    )

    // then
    expect(usage).toBeUndefined()
  })
})
