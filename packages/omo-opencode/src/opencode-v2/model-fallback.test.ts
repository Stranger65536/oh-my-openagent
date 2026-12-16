import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { SessionModelRequest, SessionModelResolve, SessionRetry } from "@opencode/plugin/promise/session"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type ResolveEvent = SessionModelResolve
type RetryEvent = SessionRetry
type RequestEvent = SessionModelRequest
type BusEvent = {
  readonly type: string
  readonly data: Record<string, unknown>
  readonly location?: { directory: string; workspaceID?: string }
}

const sessionID = "ses_fixture" as ResolveEvent["sessionID"]
const agentID = Agent.ID.make("build")
const worker = "fixture/worker"
const fallback = "fixture/fallback"
const other = "fixture/other"

function ref(value: string) {
  return Model.Ref.parse(value)
}

function catalogModel(id: string, options: { provider?: string; enabled?: boolean; variants?: string[] } = {}) {
  const base = Model.Info.default(Provider.ID.make(options.provider ?? "fixture"), Model.ID.make(id))
  return {
    ...base,
    enabled: options.enabled ?? true,
    variants: (options.variants ?? []).map((variant) => ({ id: Model.VariantID.make(variant) })),
  }
}

function resolveEvent(
  model = worker,
  overrides: { kind?: ResolveEvent["kind"]; agent?: ResolveEvent["agent"]; sessionID?: ResolveEvent["sessionID"] } = {},
): ResolveEvent {
  return {
    sessionID: overrides.sessionID ?? sessionID,
    agent: overrides.agent ?? agentID,
    kind: overrides.kind ?? "primary",
    model: ref(model),
  }
}

function requestEvent(
  model = worker,
  options: { kind?: RequestEvent["kind"]; agent?: RequestEvent["agent"]; sessionID?: RequestEvent["sessionID"] } = {},
): RequestEvent {
  return {
    sessionID: options.sessionID ?? sessionID,
    agent: options.agent ?? agentID,
    model: ref(model),
    kind: options.kind ?? "primary",
    headers: {},
  }
}

function retryEvent(
  overrides: Partial<Pick<RetryEvent, "sessionID" | "agent" | "model" | "error" | "attempt" | "decision">> = {},
): RetryEvent {
  return {
    sessionID: overrides.sessionID ?? sessionID,
    agent: overrides.agent ?? agentID,
    model: overrides.model ?? ref(worker),
    error: overrides.error ?? {
      type: "provider.internal",
      message: "Synthetic primary failure",
      status: 500,
    },
    attempt: overrides.attempt ?? 2,
    decision: overrides.decision ?? { retry: true, delay: 1000 },
  }
}

function createEventBus(directory: string) {
  const listeners = new Set<{
    types: readonly string[] | undefined
    push: (event: BusEvent) => Promise<void>
  }>()
  let sequence = 0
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
    emit(event: { type: string; data: Record<string, unknown> }) {
      const emitted = { ...event, id: `evt_${++sequence}`, location: { directory } }
      for (const listener of [...listeners]) {
        if (!listener.types || listener.types.includes(event.type)) void listener.push(emitted)
      }
    },
    async emitAndWait(event: { type: string; data: Record<string, unknown> }) {
      const emitted = { ...event, id: `evt_${++sequence}`, location: { directory } }
      await Promise.all([...listeners].flatMap((listener) =>
        !listener.types || listener.types.includes(event.type) ? [listener.push(emitted)] : []))
    },
    listenerCount() {
      return listeners.size
    },
  }
}

function project(config: unknown) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-model-fallback-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function createHost(
  directory: string,
  options: {
    catalog?: ReturnType<typeof catalogModel>[]
    session?: { model?: Model.Ref; parentID?: string; agent?: string }
    agent?: ReturnType<typeof Agent.Info.default>
    preview?: boolean
    version?: string
  } = {},
) {
  let catalog = options.catalog ?? [
    catalogModel("worker"),
    catalogModel("fallback", { variants: ["high"] }),
    catalogModel("other"),
  ]
  let session = options.session ?? {}
  let agent = options.agent ?? Agent.Info.default(agentID)
  const bus = createEventBus(directory)
  const sessions = createSessionHookTestHost()
  const ctx = {
    app: { version: options.version ?? "2.5.1" },
    options: { experimentalV2: options.preview ?? true },
    location: { directory, workspaceID: undefined },
    agent: {
      async get({ agentID: requested }: { agentID: string }) {
        return { data: requested === agent.id ? agent : undefined }
      },
      async transform() {
        return { async dispose() {} }
      },
      async reload() {},
    },
    model: {
      async list() {
        return { data: catalog }
      },
      async default() {
        return { data: catalog[0] }
      },
    },
    session: {
      ...sessions.session,
      async get() {
        return { ...session }
      },
    },
    tool: createToolHookTestHost().tool,
    mcp: createMcpTestHost().mcp,
    event: {
      subscribe: (request: { types?: readonly string[]; signal?: AbortSignal }) => bus.subscribe(request),
    },
  } as Plugin.Context
  return {
    ctx,
    bus,
    sessions,
    setCatalog(next: typeof catalog) {
      catalog = next
    },
    setSession(next: typeof session) {
      session = next
    },
    setAgent(next: typeof agent) {
      agent = next
    },
    async resolve(event: ResolveEvent) {
      await sessions.dispatch("experimental.model.resolve", event)
      return event.model
    },
    async request(event: RequestEvent) {
      await sessions.dispatch("model.request", event)
    },
    async retry(event: RetryEvent) {
      await sessions.dispatch("retry", event)
    },
  }
}

function writeConfig(directory: string, config: unknown) {
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
}

async function prepare(agentFallback: string[] | undefined, fallbackConfig: Record<string, unknown>) {
  const directory = project({
    ...fallbackConfig,
    agents: { build: { model: worker, ...(agentFallback ? { fallback_models: agentFallback } : {}) } },
  })
  const host = createHost(directory)
  const cleanup = await opencodeV2Server.setup(host.ctx)
  return { directory, host, cleanup }
}

describe("OpenCode 2 preview model fallback", () => {
  test.each([
    { label: "default off", fallbackConfig: {} },
    { label: "model_fallback false", fallbackConfig: { model_fallback: false } },
    { label: "runtime_fallback false", fallbackConfig: { runtime_fallback: false } },
    { label: "runtime_fallback object disabled", fallbackConfig: { runtime_fallback: { enabled: false } } },
    { label: "invalid runtime_fallback type", fallbackConfig: { runtime_fallback: "yes" } },
    { label: "preview off", fallbackConfig: { runtime_fallback: true }, preview: false },
  ])("stays off without an opt-in: $label", async ({ fallbackConfig, preview }) => {
    const directory = project({
      ...fallbackConfig,
      agents: { build: { model: worker, fallback_models: [fallback] } },
    })
    const host = createHost(directory, { preview: preview ?? true })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent(worker))
      const retry = retryEvent({ decision: { retry: false } })
      await host.retry(retry)
      expect(retry.decision).toEqual({ retry: false })
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))
    } finally {
      await cleanup?.()
    }
  })

  test("switches a retried primary request through same-provider fallbacks once and never cycles", async () => {
    const { host, cleanup } = await prepare(["anthropic/claude-foreign", `${fallback}(high)`, other], {
      runtime_fallback: true,
    })
    try {
      await host.request(requestEvent(worker))
      const first = retryEvent()
      await host.retry(first)
      expect(first.decision).toEqual({ retry: true, delay: 1000 })
      expect(await host.resolve(resolveEvent(worker, { kind: "title" }))).toEqual(ref(worker))
      expect(await host.resolve(resolveEvent(worker))).toEqual({
        providerID: "fixture",
        id: "fallback",
        variant: "high",
      })

      await host.request(requestEvent(fallback))
      const second = retryEvent({ model: ref(fallback), attempt: 3 })
      await host.retry(second)
      expect(second.decision).toEqual({ retry: true, delay: 1000 })
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "other" })

      await host.request(requestEvent(other))
      const third = retryEvent({ model: ref(other), attempt: 4 })
      await host.retry(third)
      expect(third.decision).toEqual({ retry: true, delay: 1000 })
      // Even if the selection preview restores the configured primary, the last failed fallback is kept.
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "other" })
    } finally {
      await cleanup?.()
    }
  })

  test("reuses a successful fallback after a later primary failure within the same execution", async () => {
    const { host, cleanup } = await prepare([fallback], { runtime_fallback: { enabled: true, max_fallback_attempts: 5 } })
    try {
      await host.request(requestEvent(worker))
      await host.retry(retryEvent({ attempt: 1 }))
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "fallback" })

      // The fallback succeeded on step 1; step 2 restores and fails the configured primary again.
      await host.request(requestEvent(worker))
      const second = retryEvent({ model: ref(worker), attempt: 2 })
      await host.retry(second)
      expect(second.decision).toEqual({ retry: true, delay: 1000 })
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "fallback" })
    } finally {
      await cleanup?.()
    }
  })

  test("skips unavailable variants, disabled targets, disabled providers and no-op chains", async () => {
    const { directory, host, cleanup } = await prepare([`${fallback}(missing)`, other], { runtime_fallback: true })
    try {
      await host.request(requestEvent(worker))
      await host.retry(retryEvent())
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "other" })
    } finally {
      await cleanup?.()
    }

    const withdrawnDirectory = project({
      runtime_fallback: true,
      agents: { build: { model: worker, fallback_models: [fallback] } },
    })
    const withdrawn = createHost(withdrawnDirectory)
    const withdrawnCleanup = await opencodeV2Server.setup(withdrawn.ctx)
    try {
      await withdrawn.request(requestEvent(worker))
      await withdrawn.retry(retryEvent({ decision: { retry: false } }))
      withdrawn.setCatalog([catalogModel("worker"), catalogModel("fallback", { enabled: false })])
      expect(await withdrawn.resolve(resolveEvent(worker))).toEqual(ref(worker))
    } finally {
      await withdrawnCleanup?.()
    }

    const unavailable = createHost(withdrawnDirectory, {
      catalog: [catalogModel("worker"), catalogModel("fallback", { enabled: false })],
    })
    const unavailableCleanup = await opencodeV2Server.setup(unavailable.ctx)
    try {
      await unavailable.request(requestEvent(worker))
      const retry = retryEvent({ decision: { retry: false } })
      await unavailable.retry(retry)
      expect(retry.decision).toEqual({ retry: false })
      expect(await unavailable.resolve(resolveEvent(worker))).toEqual(ref(worker))
    } finally {
      await unavailableCleanup?.()
    }

    writeConfig(directory, {
      runtime_fallback: true,
      disabled_providers: ["fixture"],
      agents: { build: { model: worker, fallback_models: [fallback] } },
    })
    const disabled = createHost(directory)
    const disabledCleanup = await opencodeV2Server.setup(disabled.ctx)
    try {
      await disabled.request(requestEvent(worker))
      await disabled.retry(retryEvent())
      expect(await disabled.resolve(resolveEvent(worker))).toEqual(ref(worker))
    } finally {
      await disabledCleanup?.()
    }

    writeConfig(directory, {
      runtime_fallback: true,
      agents: { build: { model: worker, fallback_models: [worker] } },
    })
    const noop = createHost(directory)
    const noopCleanup = await opencodeV2Server.setup(noop.ctx)
    try {
      await noop.request(requestEvent(worker))
      await noop.retry(retryEvent())
      expect(await noop.resolve(resolveEvent(worker))).toEqual(ref(worker))
    } finally {
      await noopCleanup?.()
    }
  })

  test("forces a configured retry status only when a same-provider fallback exists and bounds attempts", async () => {
    const { host, cleanup } = await prepare([fallback, other], {
      runtime_fallback: { enabled: true, retry_on_errors: [400], max_fallback_attempts: 1 },
    })
    try {
      await host.request(requestEvent(worker))
      const invalid = { type: "provider.invalid-request", message: "Synthetic invalid request", status: 400 }
      const first = retryEvent({ error: invalid, decision: { retry: false } })
      await host.retry(first)
      expect(first.decision.retry).toBe(true)
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "fallback" })

      await host.request(requestEvent(fallback))
      const second = retryEvent({ model: ref(fallback), error: invalid, attempt: 3 })
      await host.retry(second)
      expect(second.decision).toEqual({ retry: true, delay: 1000 })
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "fallback" })

      const terminal = retryEvent({ model: ref(fallback), error: invalid, decision: { retry: false }, attempt: 4 })
      await host.retry(terminal)
      expect(terminal.decision).toEqual({ retry: false })
    } finally {
      await cleanup?.()
    }
  })

  test("does not force or apply fallback for excluded, aborted, interrupted or non-primary failures", async () => {
    const { directory, host, cleanup } = await prepare([fallback], { runtime_fallback: true })
    try {
      await host.request(requestEvent(worker))
      const excluded = retryEvent({
        error: { type: "provider.not-found", message: "Synthetic missing endpoint", status: 404 },
        decision: { retry: false },
      })
      await host.retry(excluded)
      expect(excluded.decision).toEqual({ retry: false })
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))

      const aborted = retryEvent({
        error: { type: "aborted", message: "Step interrupted", status: 500 },
        decision: { retry: false },
      })
      await host.retry(aborted)
      expect(aborted.decision).toEqual({ retry: false })
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))

      await host.request(requestEvent(worker))
      await host.retry(retryEvent())
      await host.bus.emitAndWait({ type: "session.execution.interrupted", data: { sessionID, reason: "user" } })
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))

      await host.request(requestEvent("fixture/aux", { kind: "title" }))
      const auxiliary = retryEvent({ model: ref("fixture/aux"), decision: { retry: false } })
      await host.retry(auxiliary)
      expect(auxiliary.decision).toEqual({ retry: false })
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))
    } finally {
      await cleanup?.()
    }
  })

  test("uses configured chains and built-in agent requirements for model_fallback", async () => {
    const directory = project({
      model_fallback: true,
      agents: { build: { model: worker, fallback_models: [fallback] } },
    })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent(worker))
      const rateLimited = retryEvent({
        error: { type: "provider.rate-limit", message: "rate limit exceeded", status: 429 },
        decision: { retry: false },
      })
      await host.retry(rateLimited)
      expect(rateLimited.decision.retry).toBe(true)
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "fallback" })
    } finally {
      await cleanup?.()
    }

    writeConfig(directory, { model_fallback: true })
    const requirementCatalog = [
      catalogModel("gpt-5.4", { provider: "openai", variants: ["high"] }),
      catalogModel("gpt-5.6-sol", { provider: "openai", variants: ["medium"] }),
    ]
    const requirementHost = createHost(directory, { catalog: requirementCatalog })
    const requirementCleanup = await opencodeV2Server.setup(requirementHost.ctx)
    try {
      const sisyphus = Agent.ID.make("sisyphus")
      await requirementHost.request(requestEvent("openai/gpt-5.4", { agent: sisyphus }))
      const failed = retryEvent({ agent: sisyphus, model: ref("openai/gpt-5.4") })
      await requirementHost.retry(failed)
      expect(await requirementHost.resolve(resolveEvent("openai/gpt-5.4", { agent: sisyphus }))).toEqual({
        providerID: "openai",
        id: "gpt-5.6-sol",
        variant: "medium",
      })
    } finally {
      await requirementCleanup?.()
    }

    writeConfig(directory, {
      model_fallback: true,
      agents: { build: { category: "local" } },
      categories: { local: { fallback_models: [fallback] } },
    })
    const categoryHost = createHost(directory)
    const categoryCleanup = await opencodeV2Server.setup(categoryHost.ctx)
    try {
      await categoryHost.request(requestEvent(worker))
      await categoryHost.retry(retryEvent())
      expect(await categoryHost.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "fallback" })
    } finally {
      await categoryCleanup?.()
    }
  })

  test("honors hook disable flags and runtime precedence", async () => {
    const directory = project({
      runtime_fallback: true,
      model_fallback: true,
      disabled_hooks: ["runtime-fallback"],
      agents: { build: { model: worker, fallback_models: [fallback] } },
    })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.request(requestEvent(worker))
      const retry = retryEvent({
        error: { type: "provider.rate-limit", message: "rate limit exceeded", status: 429 },
        decision: { retry: false },
      })
      await host.retry(retry)
      expect(retry.decision.retry).toBe(true)
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "fallback" })
    } finally {
      await cleanup?.()
    }

    writeConfig(directory, {
      model_fallback: true,
      disabled_hooks: ["model-fallback"],
      agents: { build: { model: worker, fallback_models: [fallback] } },
    })
    const disabled = createHost(directory)
    const disabledCleanup = await opencodeV2Server.setup(disabled.ctx)
    try {
      await disabled.request(requestEvent(worker))
      const retry = retryEvent({ decision: { retry: false } })
      await disabled.retry(retry)
      expect(retry.decision).toEqual({ retry: false })
      expect(await disabled.resolve(resolveEvent(worker))).toEqual(ref(worker))
    } finally {
      await disabledCleanup?.()
    }
  })

  test("proactively selects a same-provider configured fallback when the configured primary is unavailable", async () => {
    const directory = project({
      model_fallback: true,
      agents: { build: { model: "fixture/configured", fallback_models: [`${fallback}(high)`, other] } },
    })
    const host = createHost(directory, {
      catalog: [catalogModel("worker"), catalogModel("fallback", { variants: ["high"] }), catalogModel("other")],
    })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      expect(await host.resolve(resolveEvent(worker))).toEqual({
        providerID: "fixture",
        id: "fallback",
        variant: "high",
      })
      // The host reuses the chosen fallback as the next turn's model; keep it instead of rotating.
      expect(await host.resolve(resolveEvent("fixture/fallback"))).toEqual({
        providerID: "fixture",
        id: "fallback",
        variant: "high",
      })
      expect(await host.resolve(resolveEvent("fixture/fallback"))).toEqual({
        providerID: "fixture",
        id: "fallback",
        variant: "high",
      })

      host.setCatalog([
        catalogModel("worker"),
        catalogModel("configured"),
        catalogModel("fallback", { variants: ["high"] }),
      ])
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref("fixture/configured"))

      host.setSession({ model: ref(worker) })
      host.setCatalog([catalogModel("worker"), catalogModel("fallback", { variants: ["high"] })])
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))

      host.setSession({})
      host.setAgent({ ...Agent.Info.default(agentID), model: ref(worker) })
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))

      host.setAgent(Agent.Info.default(agentID))
      host.setCatalog([catalogModel("worker"), catalogModel("fallback", { enabled: false, variants: ["high"] })])
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))
    } finally {
      await cleanup?.()
    }

    writeConfig(directory, {
      runtime_fallback: true,
      agents: { build: { model: "fixture/configured", fallback_models: [`${fallback}(high)`] } },
    })
    const runtimeHost = createHost(directory, {
      catalog: [catalogModel("worker"), catalogModel("fallback", { variants: ["high"] })],
    })
    const runtimeCleanup = await opencodeV2Server.setup(runtimeHost.ctx)
    try {
      expect(await runtimeHost.resolve(resolveEvent(worker))).toEqual({
        providerID: "fixture",
        id: "fallback",
        variant: "high",
      })
    } finally {
      await runtimeCleanup?.()
    }
  })

  test("stops on config removal, malformed config, withdrawn target after the host read and cleanup", async () => {
    const { directory, host, cleanup } = await prepare([fallback], { runtime_fallback: true })
    try {
      await host.request(requestEvent(worker))
      await host.retry(retryEvent())
      writeConfig(directory, { agents: { build: { model: worker, fallback_models: [fallback] } } })
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))

      writeConfig(directory, {
        runtime_fallback: true,
        agents: { build: { model: worker, fallback_models: [fallback] } },
      })
      await host.request(requestEvent(worker))
      await host.retry(retryEvent())
      writeFileSync(join(directory, ".omo", "omo.json"), "{ malformed")
      expect(await host.resolve(resolveEvent(worker))).toEqual(ref(worker))
    } finally {
      await cleanup?.()
    }

    const raced = await prepare([fallback], { runtime_fallback: true })
    try {
      await raced.host.request(requestEvent(worker))
      await raced.host.retry(retryEvent())
      const readCatalog = raced.host.ctx.model.list.bind(raced.host.ctx.model)
      const list = spyOn(raced.host.ctx.model, "list").mockImplementationOnce(async (...args) => {
        writeConfig(raced.directory, { runtime_fallback: false })
        return readCatalog(...args)
      })
      try {
        expect(await raced.host.resolve(resolveEvent(worker))).toEqual(ref(worker))
      } finally {
        list.mockRestore()
      }
    } finally {
      await raced.cleanup?.()
    }

    const { host: disposedHost, cleanup: dispose } = await prepare([fallback], { runtime_fallback: true })
    expect(disposedHost.bus.listenerCount()).toBeGreaterThan(0)
    await dispose?.()
    expect(disposedHost.bus.listenerCount()).toBe(0)
    const after = retryEvent({ decision: { retry: false } })
    await disposedHost.retry(after)
    expect(after.decision).toEqual({ retry: false })
    expect(await disposedHost.resolve(resolveEvent(worker))).toEqual(ref(worker))
  })

  test("resets session state on execution success and manual input so a later failure can fall back again", async () => {
    const { host, cleanup } = await prepare([fallback], { runtime_fallback: true })
    try {
      await host.request(requestEvent(worker))
      await host.retry(retryEvent())
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "fallback" })
      await host.bus.emitAndWait({ type: "session.execution.succeeded", data: { sessionID } })

      await host.request(requestEvent(worker))
      await host.retry(retryEvent({ attempt: 2 }))
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "fallback" })

      await host.bus.emitAndWait({ type: "session.inbox.delivered", data: { sessionID } })
      await host.request(requestEvent(worker))
      await host.retry(retryEvent())
      expect(await host.resolve(resolveEvent(worker))).toEqual({ providerID: "fixture", id: "fallback" })
    } finally {
      await cleanup?.()
    }
  })
})
