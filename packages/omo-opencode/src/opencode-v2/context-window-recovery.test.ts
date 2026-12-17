import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { SessionModelRequest, SessionRetry } from "@opencode/plugin/promise/session"
import {
  allowRecoveryAttempt,
  clearSessionState,
  CONTINUATION_METADATA_KEY,
  createRecoveryContext,
  getOrCreateSessionState,
  getRequestKind,
  MAX_RECOVERY_ATTEMPTS,
  MAX_TRACKED_REQUESTS,
  MAX_TRACKED_SESSIONS,
  parseSessionTokenLimitError,
  RECOVERY_RESET_MS,
  RECOVERY_WINDOW_MS,
  rememberRequestKind,
  requestKey,
} from "./context-window-recovery-policy"
import { registerContextWindowRecovery } from "./context-window-recovery"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type BusEvent = {
  readonly type: string
  readonly data: Record<string, unknown>
  readonly location?: { directory: string; workspaceID?: string }
}
type LocationFixture = { directory: string; workspaceID?: string }
type CompactInput = Parameters<Plugin.Context["session"]["compact"]>[0]
type CompactResult = Awaited<ReturnType<Plugin.Context["session"]["compact"]>>
type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]
type SyntheticResult = Awaited<ReturnType<Plugin.Context["session"]["synthetic"]>>
type HostOptions = {
  readonly preview?: boolean
  readonly workspaceID?: string
  readonly compact?: (input: CompactInput) => CompactResult | Promise<CompactResult>
  readonly synthetic?: (input: SyntheticInput) => SyntheticResult | Promise<SyntheticResult>
  readonly failRegistrationFor?: string
  readonly failDisposeFor?: string
}

const sessionA = "ses_a" as SessionModelRequest["sessionID"]
const sessionB = "ses_b" as SessionModelRequest["sessionID"]
const agentID = Agent.ID.make("build")
const modelRef = Model.Ref.parse("fixture/gpt-4-fake")
const contractKey = "anthropic-context-window-limit-recovery"
const tokenMessage = "prompt is too long: 250000 tokens > 200000 maximum"
const tokenBody = JSON.stringify({
  type: "error",
  error: { type: "invalid_request_error", message: tokenMessage },
})
const tokenLimitError = {
  type: "provider.invalid-request",
  message: tokenMessage,
  status: 400,
  response: { body: tokenBody },
}
const retryableTokenLimitError = {
  type: "provider.rate-limit",
  message: tokenMessage,
  status: 429,
  response: { body: tokenBody },
}
const thinkingError = {
  type: "provider.invalid-request",
  message: `messages.0: thinking blocks must start with a thinking block; ${tokenMessage}`,
  status: 400,
}

function catalogModel(id: string, contextLimit: number, providerID = "fixture") {
  const base = Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id))
  return {
    ...base,
    enabled: true,
    limit: { ...base.limit, context: contextLimit, output: 8192 },
  }
}

function requestEvent(
  overrides: Partial<Pick<SessionModelRequest, "sessionID" | "agent" | "kind" | "model">> = {},
): SessionModelRequest {
  return {
    sessionID: overrides.sessionID ?? sessionA,
    agent: overrides.agent ?? agentID,
    kind: overrides.kind ?? "primary",
    model: overrides.model ?? modelRef,
    headers: {},
  }
}

function retryEvent(
  overrides: Partial<Pick<SessionRetry, "sessionID" | "agent" | "model" | "error" | "attempt" | "decision">> = {},
): SessionRetry {
  return {
    sessionID: overrides.sessionID ?? sessionA,
    agent: overrides.agent ?? agentID,
    model: overrides.model ?? modelRef,
    error: overrides.error ?? retryableTokenLimitError,
    attempt: overrides.attempt ?? 2,
    decision: overrides.decision ?? { retry: true, delay: 1500 },
  }
}

function createEventBus(directory: string) {
  const listeners = new Set<{
    types: readonly string[] | undefined
    push: (event: BusEvent) => Promise<void>
  }>()
  let sequence = 0
  const createEntry = (event: Omit<BusEvent, "id">) => ({
    ...event,
    id: `evt_${++sequence}`,
    location: event.location ?? { directory },
  })
  return {
    subscribe(options: { types?: readonly string[]; signal?: AbortSignal }) {
      const queue: Array<{ event: BusEvent; delivered: PromiseWithResolvers<void> }> = []
      let wake: (() => void) | undefined
      let closed = false
      const finish = () => {
        closed = true
        listeners.delete(entry)
        wake?.()
        wake = undefined
      }
      const entry = {
        types: options.types,
        push(event: BusEvent) {
          if (closed) return Promise.resolve()
          const delivered = Promise.withResolvers<void>()
          queue.push({ event, delivered })
          wake?.()
          wake = undefined
          return delivered.promise
        },
      }
      listeners.add(entry)
      options.signal?.addEventListener("abort", finish, { once: true })
      return (async function* () {
        try {
          while (!closed && !options.signal?.aborted) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve
              })
              if (closed || options.signal?.aborted) return
            }
            while (queue.length > 0 && !closed) {
              const item = queue.shift()
              if (!item) continue
              yield item.event
              item.delivered.resolve()
            }
          }
        } finally {
          finish()
        }
      })()
    },
    async emitAndWait(event: { type: string; data: Record<string, unknown> }, location?: LocationFixture) {
      const emitted = createEntry({ ...event, ...(location ? { location } : {}) })
      const deliveries = [...listeners].flatMap((listener) =>
        !listener.types || listener.types.includes(event.type) ? [listener.push(emitted)] : [],
      )
      if (deliveries.length === 0) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all(deliveries),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`event ${event.type} was not processed`)), 2_000)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    },
    listenerCount() {
      return listeners.size
    },
  }
}

function project(config: unknown) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-context-window-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }))
  return directory
}

function createHost(directory: string, options: HostOptions = {}) {
  const catalog = [catalogModel("gpt-4-fake", 100_000)]
  const bus = createEventBus(directory)
  const hooks = createSessionHookTestHost()
  const compactCalls: CompactInput[] = []
  const syntheticCalls: SyntheticInput[] = []
  let compactImpl = options.compact
  let syntheticImpl = options.synthetic
  const session = {
    ...hooks.session,
    async hook<Name extends Parameters<typeof hooks.session.hook>[0]>(
      name: Name,
      handler: Parameters<typeof hooks.session.hook<Name>>[1],
    ) {
      if (options.failRegistrationFor === String(name))
        throw new Error(`fixture hook registration failed: ${String(name)}`)
      const registration = await hooks.session.hook(name, handler)
      return {
        async dispose() {
          if (options.failDisposeFor === String(name)) throw new Error(`fixture hook dispose failed: ${String(name)}`)
          await registration.dispose()
        },
      }
    },
    async compact(input: CompactInput) {
      compactCalls.push(input)
      if (compactImpl) return compactImpl(input)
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
      if (syntheticImpl) return syntheticImpl(input)
      return {
        id: `msg_synthetic_${syntheticCalls.length}`,
        sessionID: input.sessionID,
        type: "synthetic",
        payload: { text: input.text },
        delivery: "steer",
        time: { created: 1 },
      } as SyntheticResult
    },
    async get({ sessionID }: { sessionID: string }) {
      return { id: sessionID, model: undefined, parentID: undefined }
    },
    async context() {
      return []
    },
    async interrupt() {
      return { interrupted: false }
    },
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
      async list() {
        return { location: { directory }, data: catalog }
      },
      async default() {
        return { location: { directory }, data: catalog[0] }
      },
    },
    session,
    tool: createToolHookTestHost().tool,
    mcp: createMcpTestHost().mcp,
    event: {
      subscribe: (request: { types?: readonly string[]; signal?: AbortSignal }) => bus.subscribe(request),
    },
  } as unknown as Plugin.Context
  return {
    ctx,
    bus,
    hooks,
    compactCalls,
    syntheticCalls,
    setCompact(next: ((input: CompactInput) => CompactResult | Promise<CompactResult>) | undefined) {
      compactImpl = next
    },
    setSynthetic(next: ((input: SyntheticInput) => SyntheticResult | Promise<SyntheticResult>) | undefined) {
      syntheticImpl = next
    },
    async request(event: SessionModelRequest) {
      await hooks.dispatch("model.request", event)
    },
    async retry(event: SessionRetry) {
      await hooks.dispatch("retry", event)
    },
    async executionFailed(sessionID: string, error: unknown, location?: LocationFixture) {
      await bus.emitAndWait({ type: "session.execution.failed", data: { sessionID, error } }, location)
    },
    async executionSucceeded(sessionID: string, location?: LocationFixture) {
      await bus.emitAndWait({ type: "session.execution.succeeded", data: { sessionID } }, location)
    },
    async executionInterrupted(sessionID: string, location?: LocationFixture) {
      await bus.emitAndWait({ type: "session.execution.interrupted", data: { sessionID } }, location)
    },
    async compactionStarted(sessionID: string, reason: "auto" | "manual" = "manual", location?: LocationFixture) {
      await bus.emitAndWait({ type: "session.compaction.started", data: { sessionID, reason } }, location)
    },
    async compactionEnded(sessionID: string, reason: "auto" | "manual" = "manual", location?: LocationFixture) {
      await bus.emitAndWait({ type: "session.compaction.ended", data: { sessionID, reason } }, location)
    },
    async compactionFailed(
      sessionID: string,
      error: { type: string; message?: string },
      reason: "auto" | "manual" = "manual",
      location?: LocationFixture,
    ) {
      await bus.emitAndWait(
        { type: "session.compaction.failed", data: { sessionID, reason, error: { message: "fixture", ...error } } },
        location,
      )
    },
    async sessionDeleted(sessionID: string, location?: LocationFixture) {
      await bus.emitAndWait({ type: "session.deleted", data: { sessionID } }, location)
    },
  }
}

function useFakeClock(start = 1_700_000_000_000) {
  const original = Date.now
  let current = start
  Date.now = () => current
  onTestFinished(() => {
    Date.now = original
  })
  return {
    advance(ms: number) {
      current += ms
    },
  }
}

describe("OpenCode 2 preview context window recovery", () => {
  test("parses V2 SessionError shapes with request body tokens while excluding thinking-block errors", () => {
    const input = {
      type: "provider.invalid-request",
      message: "Request failed",
      status: 400,
      response: {
        body: JSON.stringify({
          type: "error",
          error: { type: "context_length_exceeded", message: tokenMessage },
          request_id: "req_probe_1",
        }),
      },
    }
    const snapshot = structuredClone(input)

    const parsed = parseSessionTokenLimitError(input)

    expect(parsed).toEqual({
      currentTokens: 250_000,
      maxTokens: 200_000,
      requestId: "req_probe_1",
      errorType: "context_length_exceeded",
    })
    expect(input).toEqual(snapshot)
    expect(parseSessionTokenLimitError(thinkingError)).toBeUndefined()
    expect(parseSessionTokenLimitError({ message: "messages.7: messages must have non-empty content" })).toEqual({
      currentTokens: 0,
      maxTokens: 0,
      errorType: "non-empty content",
      messageIndex: 7,
    })
    expect(
      parseSessionTokenLimitError({
        type: "provider.invalid-request",
        message: "messages.4: messages must have non-empty content",
        status: 400,
      }),
    ).toEqual({
      currentTokens: 0,
      maxTokens: 0,
      errorType: "non-empty content",
      messageIndex: 4,
    })
    expect(parseSessionTokenLimitError({ message: "internal server error" })).toBeUndefined()
  })

  test.each([
    ["preview off", {}, false, undefined],
    ["invalid config", { disabled_hooks: "invalid" }, true, undefined],
    ["hook disabled", { disabled_hooks: [contractKey] }, true, undefined],
    ["non-local workspace", {}, true, "wrk_fixture"],
  ] as const)("stays inert for %s", async (_label, config, preview, workspaceID) => {
    const directory = project(config)
    const host = createHost(directory, { preview, ...(workspaceID ? { workspaceID } : {}) })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      const retry = retryEvent()
      await host.retry(retry)
      await host.executionFailed(sessionA, retryableTokenLimitError)

      expect(retry.decision).toEqual({ retry: true, delay: 1500 })
      expect(host.compactCalls).toEqual([])
      await host.compactionEnded(sessionA)
      expect(host.syntheticCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("suppresses retry spin on primary token-limit errors and recovers once with compact and one synthetic continuation", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      const retry = retryEvent()
      await host.retry(retry)

      expect(retry.decision).toEqual({ retry: false })
      expect(host.compactCalls).toEqual([{ sessionID: sessionA }])

      await host.executionFailed(sessionA, retryableTokenLimitError)
      expect(host.compactCalls).toHaveLength(1)

      await host.compactionStarted(sessionA, "manual")
      await host.compactionEnded(sessionA, "manual")
      expect(host.syntheticCalls).toHaveLength(1)
      const synthetic = host.syntheticCalls[0]
      expect(synthetic.sessionID).toBe(sessionA)
      expect(synthetic.metadata?.[CONTINUATION_METADATA_KEY]).toMatchObject({ sessionID: sessionA })
      expect(typeof synthetic.text).toBe("string")
      expect(synthetic.text.trim().length).toBeGreaterThan(0)

      await host.compactionEnded(sessionA, "manual")
      expect(host.syntheticCalls).toHaveLength(1)
    } finally {
      await cleanup?.()
    }
  })

  test("leaves unrelated retry errors and already suppressed decisions unchanged", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      const unrelated = retryEvent({
        error: { type: "provider.rate-limit", message: "rate limit exceeded", status: 429 },
      })
      await host.retry(unrelated)
      expect(unrelated.decision).toEqual({ retry: true, delay: 1500 })
      expect(host.compactCalls).toEqual([])

      const thinkingRetry = retryEvent({ error: thinkingError })
      await host.retry(thinkingRetry)
      expect(thinkingRetry.decision).toEqual({ retry: true, delay: 1500 })
      expect(host.compactCalls).toEqual([])

      const alreadySuppressed = retryEvent({ decision: { retry: false } })
      await host.retry(alreadySuppressed)
      expect(alreadySuppressed.decision).toEqual({ retry: false })
      expect(host.compactCalls).toEqual([{ sessionID: sessionA }])
    } finally {
      await cleanup?.()
    }
  })

  test("suppresses retry spin from a body-only token-limit SessionError and ignores duplicate retry events", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      const bodyOnly = retryEvent({
        error: {
          type: "provider.invalid-request",
          message: "Request failed",
          status: 400,
          response: { body: tokenBody },
        },
      })
      await host.retry(bodyOnly)
      expect(bodyOnly.decision).toEqual({ retry: false })
      expect(host.compactCalls).toEqual([{ sessionID: sessionA }])

      const duplicate = retryEvent()
      await host.retry(duplicate)
      expect(duplicate.decision).toEqual({ retry: false })
      expect(host.compactCalls).toHaveLength(1)
    } finally {
      await cleanup?.()
    }
  })

  test("ignores retry and execution errors when the request is not primary", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent({ kind: "title" }))
      const titleRetry = retryEvent()
      await host.retry(titleRetry)
      expect(titleRetry.decision).toEqual({ retry: true, delay: 1500 })
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toEqual([])

      await host.request(requestEvent({ sessionID: sessionB, kind: "primary" }))
      await host.request(requestEvent({ sessionID: sessionB, kind: "compaction" }))
      await host.executionFailed(sessionB, tokenLimitError)
      expect(host.compactCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("does not let a title request mask a primary execution failure", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent({ sessionID: sessionA, kind: "primary" }))
      await host.request(requestEvent({ sessionID: sessionA, kind: "title" }))
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toEqual([{ sessionID: sessionA }])

      await host.request(requestEvent({ sessionID: sessionB, kind: "primary" }))
      await host.request(requestEvent({ sessionID: sessionB, kind: "title" }))
      const retry = retryEvent({ sessionID: sessionB })
      await host.retry(retry)
      expect(retry.decision).toEqual({ retry: false })
      expect(host.compactCalls).toEqual([{ sessionID: sessionA }, { sessionID: sessionB }])
    } finally {
      await cleanup?.()
    }
  })

  test("triggers one enqueue on a non-retryable execution failure and ignores duplicate failures while in flight", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toEqual([{ sessionID: sessionA }])

      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(1)
      expect(host.syntheticCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("never reacts to thinking-block errors on the execution failure path", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.executionFailed(sessionA, thinkingError)
      expect(host.compactCalls).toEqual([])
      expect(host.syntheticCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("respects an external compaction already in flight and recovers after it ends", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.compactionStarted(sessionA, "manual")
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toEqual([])

      await host.compactionEnded(sessionA, "manual")
      expect(host.syntheticCalls).toEqual([])

      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toEqual([{ sessionID: sessionA }])
    } finally {
      await cleanup?.()
    }
  })

  test("blocks duplicate compaction until an in-flight inbox item is cancelled, then recovers", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(1)

      await host.bus.emitAndWait({
        type: "session.inbox.cancelled",
        data: { sessionID: sessionA, inboxID: "msg_other" },
      })
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(1)

      await host.bus.emitAndWait({
        type: "session.inbox.cancelled",
        data: { sessionID: sessionA, inboxID: "msg_compaction_1" },
      })
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(2)
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    ["compaction.failed", "compaction.failed"],
    ["interrupted", "aborted"],
    ["compaction interrupted", "compaction.interrupted"],
  ])("cleans up on compaction %s without continuation and allows a later episode", async (_label, errorType) => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(1)

      await host.compactionStarted(sessionA, "manual")
      await host.compactionFailed(sessionA, { type: errorType }, "manual")
      expect(host.syntheticCalls).toEqual([])

      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(2)
    } finally {
      await cleanup?.()
    }
  })

  test("clears in-flight recovery state on execution success and interruption", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(1)
      await host.executionSucceeded(sessionA)

      await host.request(requestEvent({ sessionID: sessionB }))
      await host.executionFailed(sessionB, tokenLimitError)
      expect(host.compactCalls).toHaveLength(2)
      await host.executionInterrupted(sessionB)

      await host.request(requestEvent({ sessionID: sessionA }))
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(3)
    } finally {
      await cleanup?.()
    }
  })

  test("does not double-continue automatic compaction and skips when an external synthetic was observed", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      await host.compactionStarted(sessionA, "auto")
      await host.compactionEnded(sessionA, "auto")
      expect(host.syntheticCalls).toEqual([])

      await host.hooks.dispatch("experimental.idle", { sessionID: sessionA, background: [] })
      expect(host.syntheticCalls).toHaveLength(1)
      expect(host.syntheticCalls[0].metadata).not.toHaveProperty(CONTINUATION_METADATA_KEY)

      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      await host.bus.emitAndWait({
        type: "session.synthetic",
        data: { sessionID: sessionA, text: "external continuation", metadata: { other: true } },
      })
      await host.compactionEnded(sessionA, "manual")
      expect(host.syntheticCalls).toHaveLength(1)
    } finally {
      await cleanup?.()
    }
  })

  test("suppresses concurrent failures while a compaction admission is still pending", async () => {
    const directory = project({})
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<CompactResult>()
    const host = createHost(directory, {
      compact: () => {
        entered.resolve()
        return release.promise
      },
    })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      const first = host.retry(retryEvent())
      await entered.promise
      const second = host.retry(retryEvent())
      const duplicate = host.executionFailed(sessionA, tokenLimitError)
      release.resolve({
        id: "msg_pending",
        sessionID: sessionA,
        type: "compaction",
        payload: {},
        delivery: "steer",
        time: { created: 1 },
      } as CompactResult)
      await Promise.all([first, second, duplicate])
      expect(host.compactCalls).toHaveLength(1)
    } finally {
      await cleanup?.()
    }
  })

  test("contains compaction admission failures, consumes an attempt, and recovers on a later turn", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      host.setCompact(() => {
        throw new Error("fixture compact rejected")
      })
      await host.request(requestEvent())
      const retry = retryEvent()
      await host.retry(retry)
      expect(retry.decision).toEqual({ retry: false })
      expect(host.compactCalls).toHaveLength(1)

      await host.executionFailed(sessionA, retryableTokenLimitError)
      expect(host.compactCalls).toHaveLength(1)

      host.setCompact(undefined)
      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(2)
      await host.compactionEnded(sessionA, "manual")
      expect(host.syntheticCalls).toHaveLength(1)
    } finally {
      await cleanup?.()
    }
  })

  test("contains synthetic admission failure without retrying the continuation", async () => {
    const directory = project({})
    const host = createHost(directory, {
      synthetic: () => {
        throw new Error("fixture synthetic rejected")
      },
    })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      await host.compactionEnded(sessionA, "manual")
      expect(host.syntheticCalls).toHaveLength(1)
      await host.compactionEnded(sessionA, "manual")
      expect(host.syntheticCalls).toHaveLength(1)
    } finally {
      await cleanup?.()
    }
  })

  test("filters events from other locations and resets state on session deletion", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent())
      const other = { directory: join(directory, "other") }
      await host.executionFailed(sessionA, tokenLimitError, other)
      expect(host.compactCalls).toEqual([])

      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(1)
      await host.sessionDeleted(sessionA, other)
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(1)

      await host.sessionDeleted(sessionA)
      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(2)
    } finally {
      await cleanup?.()
    }
  })

  test("bounds tracked sessions, request kinds, and recovery attempts", () => {
    const state = createRecoveryContext()
    for (let index = 0; index < MAX_TRACKED_SESSIONS + 10; index++) {
      getOrCreateSessionState(state, `ses_${index}`)
    }
    expect(state.sessions.size).toBe(MAX_TRACKED_SESSIONS)
    expect(state.sessions.has("ses_0")).toBe(false)
    expect(state.sessions.has("ses_10")).toBe(true)

    rememberRequestKind(state, requestKey("ses_a", "fixture", "m1"), "primary")
    rememberRequestKind(state, requestKey("ses_a", "fixture", "m2"), "other")
    for (let index = 0; index < MAX_TRACKED_REQUESTS + 5; index++) {
      rememberRequestKind(state, requestKey(`ses_req_${index}`, "fixture", "m"), "primary")
    }
    expect(state.requestKinds.size).toBe(MAX_TRACKED_REQUESTS)
    expect(getRequestKind(state, requestKey("ses_req_0", "fixture", "m"))).toBeUndefined()

    const budgetState = getOrCreateSessionState(state, "ses_budget")
    expect(allowRecoveryAttempt(budgetState, 1_000)).toBe(true)
    expect(allowRecoveryAttempt(budgetState, 1_001)).toBe(true)
    expect(allowRecoveryAttempt(budgetState, 1_002)).toBe(false)
    expect(MAX_RECOVERY_ATTEMPTS).toBe(2)
    expect(allowRecoveryAttempt(budgetState, 1_000 + RECOVERY_WINDOW_MS)).toBe(true)
    expect(allowRecoveryAttempt(budgetState, 1_000 + RECOVERY_WINDOW_MS + 1)).toBe(true)
    expect(allowRecoveryAttempt(budgetState, 1_000 + RECOVERY_WINDOW_MS + 2)).toBe(false)
    expect(allowRecoveryAttempt(budgetState, 1_000 + RECOVERY_WINDOW_MS + 1 + RECOVERY_RESET_MS + 1)).toBe(true)

    rememberRequestKind(state, requestKey("ses_a", "fixture", "m1"), "primary")
    getOrCreateSessionState(state, "ses_a")
    clearSessionState(state, "ses_a")
    expect(state.sessions.has("ses_a")).toBe(false)
    expect(getRequestKind(state, requestKey("ses_a", "fixture", "m1"))).toBeUndefined()
  })

  test("caps repeated recovery episodes within the window while still suppressing retry spin", async () => {
    const clock = useFakeClock()
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      for (const expected of [1, 2]) {
        await host.request(requestEvent())
        await host.executionFailed(sessionA, tokenLimitError)
        expect(host.compactCalls).toHaveLength(expected)
        await host.compactionEnded(sessionA, "manual")
        expect(host.syntheticCalls).toHaveLength(expected)
      }

      const suppressed = retryEvent()
      await host.retry(suppressed)
      expect(suppressed.decision).toEqual({ retry: false })
      expect(host.compactCalls).toHaveLength(2)
      await host.executionFailed(sessionA, retryableTokenLimitError)
      expect(host.compactCalls).toHaveLength(2)

      clock.advance(RECOVERY_WINDOW_MS)
      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(3)
    } finally {
      await cleanup?.()
    }
  })

  test("ignores the host-blocked aggressive truncation flag without mutating live config", async () => {
    const directory = project({ experimental: { aggressive_truncation: true } })
    const file = join(directory, ".omo", "omo.json")
    const before = readFileSync(file, "utf8")
    const frozenConfig = Object.freeze({ experimental: Object.freeze({ aggressive_truncation: true }) })
    const host = createHost(directory)
    const cleanup = await registerContextWindowRecovery(host.ctx, frozenConfig)
    try {
      await host.request(requestEvent())
      await host.executionFailed(sessionA, tokenLimitError)
      expect(host.compactCalls).toHaveLength(1)
      await host.compactionEnded(sessionA, "manual")
      expect(host.syntheticCalls).toHaveLength(1)
      expect(frozenConfig).toEqual({ experimental: { aggressive_truncation: true } })
      expect(readFileSync(file, "utf8")).toBe(before)
    } finally {
      await cleanup?.()
    }
  })

  test("disposes hooks and observer idempotently", async () => {
    const directory = project({})
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    await host.request(requestEvent())
    await host.executionFailed(sessionA, tokenLimitError)
    expect(host.compactCalls).toHaveLength(1)

    await cleanup?.()
    expect(host.bus.listenerCount()).toBe(0)
    await cleanup?.()

    const retry = retryEvent()
    await host.retry(retry)
    expect(retry.decision).toEqual({ retry: true, delay: 1500 })
    await host.request(requestEvent())
    await host.executionFailed(sessionA, tokenLimitError)
    expect(host.compactCalls).toHaveLength(1)
    await host.compactionEnded(sessionA, "manual")
    expect(host.syntheticCalls).toEqual([])
  })

  test("aggregates cleanup errors and rolls back setup on registration failure", async () => {
    const directory = project({})
    const failingDisposeHost = createHost(directory, { failDisposeFor: "model.request" })
    const cleanup = await registerContextWindowRecovery(failingDisposeHost.ctx, {})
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

    const failingRegistrationHost = createHost(directory, { failRegistrationFor: "model.request" })
    await expect(registerContextWindowRecovery(failingRegistrationHost.ctx, {})).rejects.toThrow(
      "fixture hook registration failed: model.request",
    )
    const retry = retryEvent()
    await failingRegistrationHost.retry(retry)
    expect(retry.decision).toEqual({ retry: true, delay: 1500 })
    expect(failingRegistrationHost.compactCalls).toEqual([])
  })

  test("does not enqueue or continue after cleanup during a pending compaction admission", async () => {
    const directory = project({})
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<CompactResult>()
    const host = createHost(directory, {
      compact: () => {
        entered.resolve()
        return release.promise
      },
    })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    await host.request(requestEvent())
    const retrying = host.retry(retryEvent())
    await entered.promise
    const disposing = cleanup?.()
    release.resolve({
      id: "msg_pending",
      sessionID: sessionA,
      type: "compaction",
      payload: {},
      delivery: "steer",
      time: { created: 1 },
    } as CompactResult)
    await retrying
    await disposing

    expect(host.bus.listenerCount()).toBe(0)
    await host.compactionEnded(sessionA, "manual")
    expect(host.syntheticCalls).toEqual([])
  })
})
