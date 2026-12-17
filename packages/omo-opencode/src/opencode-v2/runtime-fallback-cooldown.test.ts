import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { SessionModelRequest, SessionModelResolve, SessionRetry } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { createModelFallbackController, MAX_TRACKED_REQUESTS, MAX_TRACKED_SESSIONS } from "./model-fallback-controller"
import {
  failureKey,
  nextFallbackCandidate,
  requestKey,
  resolveFallbackPolicy,
  type CatalogModel,
} from "./model-fallback-policy"
import {
  addTried,
  createFallbackState,
  failedRef,
  MAX_TRACKED_FAILURES,
  MAX_TRACKED_TRIED,
  recordFailure,
} from "./runtime-fallback-state"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type ResolveEvent = SessionModelResolve
type RetryEvent = SessionRetry
type RequestEvent = SessionModelRequest

const sessionID = "ses_fixture" as ResolveEvent["sessionID"]
const agentID = Agent.ID.make("build")
const worker = "fixture/worker"
const fallback = "fixture/fallback"
const other = "fixture/other"

function ref(value: string) {
  return Model.Ref.parse(value)
}

function modelWithVariant(value: string, variant: string) {
  const parsed = ref(value)
  return { providerID: parsed.providerID, id: parsed.id, variant: Model.VariantID.make(variant) }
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
  model: ResolveEvent["model"] = ref(worker),
  overrides: { kind?: ResolveEvent["kind"]; agent?: ResolveEvent["agent"]; sessionID?: ResolveEvent["sessionID"] } = {},
): ResolveEvent {
  return {
    sessionID: overrides.sessionID ?? sessionID,
    agent: overrides.agent ?? agentID,
    kind: overrides.kind ?? "primary",
    model,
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

function project(config: unknown) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-runtime-fallback-cooldown-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function writeConfig(directory: string, config: unknown) {
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
}

function createHost(
  directory: string,
  options: {
    catalog?: ReturnType<typeof catalogModel>[]
    session?: { model?: Model.Ref; parentID?: string; agent?: string }
    agent?: ReturnType<typeof Agent.Info.default>
    preview?: boolean
    workspaceID?: string
  } = {},
) {
  let catalog = options.catalog ?? [
    catalogModel("worker"),
    catalogModel("fallback", { variants: ["high"] }),
    catalogModel("other"),
  ]
  let session = options.session ?? {}
  let agent = options.agent ?? Agent.Info.default(agentID)
  const bus = createEventBusTestHost({ directory })
  const sessions = createSessionHookTestHost()
  const ctx = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.preview ?? true },
    location: { directory, workspaceID: options.workspaceID },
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
    event: bus.event,
  } as Plugin.Context
  return {
    ctx,
    bus,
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

async function prepare(
  agentFallback: string[] | undefined,
  fallbackConfig: Record<string, unknown>,
  extraAgent: Record<string, unknown> = {},
) {
  const directory = project({
    ...fallbackConfig,
    agents: {
      build: { model: worker, ...extraAgent, ...(agentFallback ? { fallback_models: agentFallback } : {}) },
    },
  })
  const host = createHost(directory)
  const cleanup = await opencodeV2Server.setup(host.ctx)
  return { directory, host, cleanup }
}

async function failToFallback(host: ReturnType<typeof createHost>, failedModel = worker, attempt = 2) {
  await host.request(requestEvent(failedModel))
  const retry = retryEvent({ model: ref(failedModel), attempt })
  await host.retry(retry)
  return retry
}

const baseRuntime = {
  enabled: true,
  cooldown_seconds: 0,
  restore_primary_after_cooldown: true,
}

describe("OpenCode 2 runtime fallback cooldown configuration and policy", () => {
  test("parses runtime cooldown and restore defaults and overrides", () => {
    expect(resolveFallbackPolicy({ runtime_fallback: true })).toEqual({
      mode: "runtime",
      retryOnErrors: [429, 500, 502, 503, 504],
      maxFallbackAttempts: 3,
      cooldownSeconds: 60,
      restorePrimaryAfterCooldown: false,
      timeoutSeconds: 30,
      firstPromptTimeoutSeconds: 300,
    })
    expect(
      resolveFallbackPolicy({
        runtime_fallback: {
          enabled: true,
          retry_on_errors: [400],
          max_fallback_attempts: 2,
          cooldown_seconds: 5,
          restore_primary_after_cooldown: true,
          timeout_seconds: 5,
          first_prompt_timeout_seconds: 600,
        },
      }),
    ).toEqual({
      mode: "runtime",
      retryOnErrors: [400],
      maxFallbackAttempts: 2,
      cooldownSeconds: 5,
      restorePrimaryAfterCooldown: true,
      timeoutSeconds: 5,
      firstPromptTimeoutSeconds: 600,
    })
    expect(
      resolveFallbackPolicy({
        runtime_fallback: { enabled: false },
        model_fallback: true,
      }),
    ).toEqual({ mode: "model" })
    expect(
      resolveFallbackPolicy({
        runtime_fallback: true,
        disabled_hooks: ["runtime-fallback"],
        model_fallback: true,
      }),
    ).toEqual({ mode: "model" })
  })

  test("skips a cooling candidate until its exact cooldown expiry using the injected clock", () => {
    const config = {
      agents: { build: { model: worker, fallback_models: [fallback, other] } },
    }
    const policy = resolveFallbackPolicy({ runtime_fallback: { enabled: true, cooldown_seconds: 60 } })
    if (!policy || policy.mode !== "runtime") throw new Error("expected runtime policy")
    const models: CatalogModel[] = [catalogModel("fallback", { variants: ["high"] }), catalogModel("other")]
    const failedAt = 1_000
    const failed = new Map([[failureKey({ providerID: "fixture", id: "fallback" }), failedAt]])
    const base = {
      policy,
      config,
      agentID: "build",
      providerID: "fixture",
      models,
      tried: new Set<string>(),
      failed,
    }
    expect(nextFallbackCandidate({ ...base, attempts: 0, now: failedAt + 59_999 })).toEqual({
      providerID: "fixture",
      id: "other",
    })
    expect(nextFallbackCandidate({ ...base, attempts: 0, now: failedAt + 60_000 })).toEqual({
      providerID: "fixture",
      id: "fallback",
    })
  })

  test("bounds per-session failure cooldown state and prunes expired entries", () => {
    const state = createFallbackState("build", ref(worker))
    for (let index = 0; index < MAX_TRACKED_FAILURES + 10; index++) {
      recordFailure(state, failedRef(ref(`fixture/model-${index}`)), 1_000 + index, 60)
    }
    expect(state.failed.size).toBe(MAX_TRACKED_FAILURES)
    expect(state.failed.has(failureKey({ providerID: "fixture", id: `model-${MAX_TRACKED_FAILURES + 9}` }))).toBe(true)
    expect(state.failed.has(failureKey({ providerID: "fixture", id: "model-0" }))).toBe(false)
    recordFailure(state, failedRef(ref("fixture/fresh")), 1_000 + 61_000, 60)
    expect(state.failed.has(failureKey({ providerID: "fixture", id: "fresh" }))).toBe(true)
  })

  test("bounds per-session tried state", () => {
    const state = createFallbackState("build", ref(worker))
    for (let index = 0; index < MAX_TRACKED_TRIED + 10; index++) addTried(state, `tried-${index}`)
    expect(state.tried.size).toBe(MAX_TRACKED_TRIED)
    expect(state.tried.has("tried-0")).toBe(false)
    expect(state.tried.has(`tried-${MAX_TRACKED_TRIED + 9}`)).toBe(true)
  })

  test("bounds tracked session states and request kinds", async () => {
    const directory = project({})
    const host = createHost(directory)
    const config = unsafeTestValue<OhMyOpenCodeConfig>({
      runtime_fallback: { enabled: true, cooldown_seconds: 60, restore_primary_after_cooldown: false },
      agents: { build: { model: worker, fallback_models: [fallback] } },
    })
    const controller = createModelFallbackController({
      ctx: host.ctx,
      readConfig: () => config,
      isActive: () => true,
      now: () => 0,
    })

    // when
    for (let index = 0; index < MAX_TRACKED_SESSIONS + 4; index++) {
      const sid = `ses_${index}` as RequestEvent["sessionID"]
      controller.recordRequest(requestEvent(worker, { sessionID: sid }))
      await controller.handleRetry(retryEvent({ sessionID: sid }))
    }

    // then
    expect(controller.fallbackStates.size).toBe(MAX_TRACKED_SESSIONS)
    expect(controller.fallbackStates.has("ses_0")).toBe(false)
    expect(controller.fallbackStates.has(`ses_${MAX_TRACKED_SESSIONS + 3}`)).toBe(true)

    // when
    for (let index = 0; index < MAX_TRACKED_REQUESTS + 10; index++) {
      controller.recordRequest(requestEvent(worker, { sessionID: `req_${index}` as RequestEvent["sessionID"] }))
    }

    // then
    expect(controller.requestKinds.size).toBeLessThanOrEqual(MAX_TRACKED_REQUESTS)
    expect(controller.requestKinds.has(requestKey("req_0", "fixture", "worker"))).toBe(false)
    expect(controller.requestKinds.has(requestKey(`req_${MAX_TRACKED_REQUESTS + 9}`, "fixture", "worker"))).toBe(true)
  })
})

describe("OpenCode 2 runtime fallback cooldown and restore preview", () => {
  test("skips a fallback still in cooldown after capped new input and selects it once cooldown is zero", async () => {
    const run = async (cooldownSeconds: number) => {
      const { host, cleanup } = await prepare([fallback, other], {
        runtime_fallback: {
          enabled: true,
          max_fallback_attempts: 2,
          cooldown_seconds: cooldownSeconds,
          restore_primary_after_cooldown: false,
        },
      })
      try {
        await failToFallback(host)
        expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback" })
        await failToFallback(host, fallback, 3)
        expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "other" })
        await host.bus.emitAndWait({ type: "session.execution.succeeded", data: { sessionID } })
        await host.bus.emitAndWait({ type: "session.inbox.delivered", data: { sessionID } })
        await failToFallback(host)
        return await host.resolve(resolveEvent())
      } finally {
        await cleanup?.()
      }
    }
    expect(await run(60)).toEqual({ providerID: "fixture", id: "other" })
    expect(await run(0)).toEqual({ providerID: "fixture", id: "fallback" })
  })

  test("keeps the accepted fallback on later primary turns when restore_primary_after_cooldown is false", async () => {
    const { host, cleanup } = await prepare([`${fallback}(high)`], {
      runtime_fallback: { enabled: true, cooldown_seconds: 0, restore_primary_after_cooldown: false },
    })
    try {
      await failToFallback(host)
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback", variant: "high" })
      await host.bus.emitAndWait({ type: "session.execution.succeeded", data: { sessionID } })
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback", variant: "high" })
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback", variant: "high" })
    } finally {
      await cleanup?.()
    }
  })

  test("restores primary on the next primary turn after cooldown expiry and drops fallback-only variants", async () => {
    const { host, cleanup } = await prepare([`anthropic/claude-foreign`, `${fallback}(high)`], {
      runtime_fallback: { enabled: true, cooldown_seconds: 0, restore_primary_after_cooldown: true },
    })
    try {
      await failToFallback(host)
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback", variant: "high" })
      await host.bus.emitAndWait({ type: "session.execution.succeeded", data: { sessionID } })
      expect(await host.resolve(resolveEvent(modelWithVariant(fallback, "high")))).toEqual(ref(worker))
      expect(await host.resolve(resolveEvent())).toEqual(ref(worker))
    } finally {
      await cleanup?.()
    }
  })

  test("keeps the fallback while primary is cooling and restores after a live config cooldown change", async () => {
    const { directory, host, cleanup } = await prepare([`${fallback}(high)`], {
      runtime_fallback: { enabled: true, cooldown_seconds: 60, restore_primary_after_cooldown: true },
    })
    try {
      await failToFallback(host)
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback", variant: "high" })
      await host.bus.emitAndWait({ type: "session.execution.succeeded", data: { sessionID } })
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback", variant: "high" })
      writeConfig(directory, {
        runtime_fallback: { enabled: true, cooldown_seconds: 0, restore_primary_after_cooldown: true },
        agents: { build: { model: worker, fallback_models: [`${fallback}(high)`] } },
      })
      expect(await host.resolve(resolveEvent())).toEqual(ref(worker))
    } finally {
      await cleanup?.()
    }
  })

  test("keeps an inherited configured primary variant when restoring primary", async () => {
    const { host, cleanup } = await prepare(
      [`${fallback}(high)`],
      { runtime_fallback: { enabled: true, cooldown_seconds: 0, restore_primary_after_cooldown: true } },
      { variant: "high" },
    )
    try {
      await failToFallback(host)
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback", variant: "high" })
      await host.bus.emitAndWait({ type: "session.execution.succeeded", data: { sessionID } })
      expect(await host.resolve(resolveEvent())).toEqual(modelWithVariant(worker, "high"))
    } finally {
      await cleanup?.()
    }
  })

  test("resets capped attempts on new input and clears fallback state on interrupt, terminal failure and deletion", async () => {
    const { host, cleanup } = await prepare([fallback], {
      runtime_fallback: { enabled: true, max_fallback_attempts: 1, cooldown_seconds: 60 },
    })
    try {
      await failToFallback(host)
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback" })
      await host.bus.emitAndWait({ type: "session.execution.succeeded", data: { sessionID } })
      await host.bus.emitAndWait({ type: "session.inbox.delivered", data: { sessionID } })
      await failToFallback(host)
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback" })

      await host.bus.emitAndWait({ type: "session.execution.interrupted", data: { sessionID, reason: "user" } })
      expect(await host.resolve(resolveEvent())).toEqual(ref(worker))

      await failToFallback(host)
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback" })
      await host.bus.emitAndWait({ type: "session.model.selected", data: { sessionID, model: ref(other) } })
      expect(await host.resolve(resolveEvent())).toEqual(ref(worker))

      await failToFallback(host)
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback" })
      await host.bus.emitAndWait({ type: "session.execution.failed", data: { sessionID } })
      expect(await host.resolve(resolveEvent())).toEqual(ref(worker))

      await failToFallback(host)
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback" })
      await host.bus.emitAndWait({ type: "session.deleted", data: { sessionID } })
      expect(await host.resolve(resolveEvent())).toEqual(ref(worker))
    } finally {
      await cleanup?.()
    }
  })

  test("stays inert for non-local workspaces, invalid runtime config and disabled hooks", async () => {
    const cases = [
      {
        label: "workspace",
        workspaceID: "wrk_fixture",
        config: {
          runtime_fallback: baseRuntime,
          agents: { build: { model: worker, fallback_models: [fallback] } },
        },
      },
      {
        label: "invalid cooldown",
        workspaceID: undefined,
        config: {
          runtime_fallback: { enabled: true, cooldown_seconds: -1, restore_primary_after_cooldown: true },
          agents: { build: { model: worker, fallback_models: [fallback] } },
        },
      },
      {
        label: "disabled hook",
        workspaceID: undefined,
        config: {
          runtime_fallback: baseRuntime,
          disabled_hooks: ["runtime-fallback"],
          agents: { build: { model: worker, fallback_models: [fallback] } },
        },
      },
    ]
    for (const item of cases) {
      const directory = project(item.config)
      const host = createHost(directory, { workspaceID: item.workspaceID })
      const cleanup = await opencodeV2Server.setup(host.ctx)
      try {
        await host.request(requestEvent(worker))
        const retry = retryEvent({ decision: { retry: false } })
        await host.retry(retry)
        expect(retry.decision).toEqual({ retry: false })
        expect(await host.resolve(resolveEvent())).toEqual(ref(worker))
      } finally {
        await cleanup?.()
      }
    }
  })

  test("preserves model_fallback mode resets and disposes runtime state cleanly", async () => {
    const directory = project({
      model_fallback: true,
      agents: { build: { model: worker, fallback_models: [fallback] } },
    })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await failToFallback(host)
      expect(await host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback" })
      await host.bus.emitAndWait({ type: "session.execution.succeeded", data: { sessionID } })
      expect(await host.resolve(resolveEvent())).toEqual(ref(worker))
    } finally {
      await cleanup?.()
    }

    const runtime = await prepare([fallback], {
      runtime_fallback: { enabled: true, cooldown_seconds: 60, restore_primary_after_cooldown: false },
    })
    await failToFallback(runtime.host)
    expect(await runtime.host.resolve(resolveEvent())).toEqual({ providerID: "fixture", id: "fallback" })
    await runtime.host.bus.emitAndWait({ type: "session.execution.succeeded", data: { sessionID } })
    await runtime.cleanup?.()
    expect(runtime.host.bus.listenerCount()).toBe(0)
    const after = retryEvent({ decision: { retry: false } })
    await runtime.host.retry(after)
    expect(after.decision).toEqual({ retry: false })
    expect(await runtime.host.resolve(resolveEvent())).toEqual(ref(worker))
  })
})
