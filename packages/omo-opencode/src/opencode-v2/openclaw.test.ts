import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as tmuxModule from "@oh-my-opencode/openclaw-core/tmux"
import { lookupByMessageId, removeSession } from "@oh-my-opencode/openclaw-core/session-registry"
import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { registerOpenClaw, type OpenClawRegistrationDeps } from "./openclaw"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type OpenClawSchemaConfig = NonNullable<OhMyOpenCodeConfig["openclaw"]>
type DispatchParams = Parameters<NonNullable<OpenClawRegistrationDeps["dispatchOpenClawEvent"]>>[0]
type DispatchContext = DispatchParams["context"]

function openclawConfig(overrides: Partial<OpenClawSchemaConfig> = {}): OpenClawSchemaConfig {
  return { enabled: true, gateways: {}, hooks: {}, ...overrides }
}

function createConfig(openclaw: OpenClawSchemaConfig): OhMyOpenCodeConfig {
  return { openclaw } as OhMyOpenCodeConfig
}

function createDeps(overrides: OpenClawRegistrationDeps = {}) {
  const dispatches: Array<{ rawEvent: string; context: DispatchContext }> = []
  const logs: Array<{ message: string; data?: Record<string, unknown> }> = []
  const listener = { initialized: [] as unknown[] }
  const deps: OpenClawRegistrationDeps = {
    initializeOpenClaw: async (config) => {
      listener.initialized.push(config)
    },
    dispatchOpenClawEvent: async (params) => {
      dispatches.push({ rawEvent: params.rawEvent, context: params.context })
      return null
    },
    getTmuxPaneId: () => "%7",
    getTmuxSession: () => "session-1",
    log: (message, data) => {
      logs.push({ message, data })
    },
    ...overrides,
  }
  return { deps, dispatches, logs, listener }
}

async function mount(
  options: {
    config?: OhMyOpenCodeConfig
    workspaceID?: string
    deps?: OpenClawRegistrationDeps
    directory?: string
  } = {},
) {
  const root = options.directory ?? mkdtempSync(join(tmpdir(), "omo-v2-openclaw-"))
  if (!options.directory) onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const events = createEventBusTestHost({ directory: root, workspaceID: options.workspaceID })
  const context = {
    location: { directory: root, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    event: { subscribe: events.subscribe },
  } as unknown as Pick<Plugin.Context, "location" | "event">
  const fake = createDeps(options.deps)
  const cleanup = await registerOpenClaw(context, options.config ?? createConfig(openclawConfig()), fake.deps)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { root, events, cleanup, ...fake }
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("unexpected server address")
  return address.port
}

async function close(server: ReturnType<typeof createServer>): Promise<void> {
  if (!server.listening) return
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

describe("OpenCode 2 OpenClaw registration", () => {
  test("#given openclaw is absent, disabled, or non-local #when mounted #then it does nothing", async () => {
    const cases: Array<{ label: string; options: Parameters<typeof mount>[0] }> = [
      { label: "absent config", options: { config: {} } },
      { label: "disabled", options: { config: createConfig(openclawConfig({ enabled: false })) } },
      { label: "workspace", options: { workspaceID: "wrk_fixture" } },
    ]

    for (const spec of cases) {
      const host = await mount(spec.options)
      expect(host.cleanup, spec.label).toBeUndefined()
      expect(host.events.subscriberCount(), spec.label).toBe(0)
      expect(host.dispatches, spec.label).toEqual([])
      expect(host.listener.initialized, spec.label).toEqual([])
    }
  })

  test("#given reply listener credentials #when cleaned up #then the user-scoped listener is left running", async () => {
    const openclaw = openclawConfig({ replyListener: { discordBotToken: "unit-test-token" } })
    const host = await mount({ config: createConfig(openclaw) })

    expect(host.listener.initialized).toEqual([openclaw])
    await host.cleanup?.()
    await host.cleanup?.()
    expect(host.events.subscriberCount()).toBe(0)
  })

  test("#given no reply listener credentials #when mounted and cleaned up #then initialize still runs", async () => {
    const host = await mount()

    expect(host.listener.initialized).toHaveLength(1)
    await host.cleanup?.()
  })

  test("#given reply listener initialization throws #when mounted #then the failure is logged and dispatch continues", async () => {
    const fake = createDeps({
      initializeOpenClaw: async () => {
        throw new Error("listener boom")
      },
    })
    const host = await mount({ deps: fake.deps })

    expect(fake.logs.some((entry) => entry.message.includes("reply listener initialization failed"))).toBe(true)
    expect(fake.logs[0]?.data?.error).toBe("listener boom")
    await host.events.emitAndWait({ type: "session.deleted", data: { sessionID: "ses_after_listener_error" } })
    expect(fake.dispatches.map((entry) => entry.rawEvent)).toEqual(["session.deleted"])
  })

  test("#given two registrations share a reply listener #when one cleans up #then the other keeps its subscription", async () => {
    const openclaw = openclawConfig({ replyListener: { discordBotToken: "unit-test-token" } })
    const first = await mount({ config: createConfig(openclaw) })
    const second = await mount({ config: createConfig(openclaw) })

    await first.cleanup?.()
    expect(first.events.subscriberCount()).toBe(0)
    expect(second.events.subscriberCount()).toBe(1)
    await second.events.emitAndWait({ type: "session.deleted", data: { sessionID: "ses_shared_listener" } })
    expect(second.dispatches.map((entry) => entry.rawEvent)).toEqual(["session.deleted"])
  })

  test("#given a main and child session.created #when both fire #then only the main session dispatches", async () => {
    const host = await mount()

    await host.events.emitAndWait({ type: "session.created", data: { sessionID: "ses_main" } })
    await host.events.emitAndWait({ type: "session.created", data: { sessionID: "ses_child", parentID: "ses_main" } })

    expect(host.dispatches).toEqual([
      {
        rawEvent: "session.created",
        context: {
          sessionId: "ses_main",
          projectPath: host.root,
          tmuxPaneId: "%7",
          tmuxSession: "session-1",
        },
      },
    ])
  })

  test("#given execution lifecycle #when succeeded and session.idle fire in one turn #then idle dispatches once and resets on the next turn", async () => {
    const host = await mount()

    await host.events.emitAndWait({ type: "session.execution.started", data: { sessionID: "ses_a" } })
    await host.events.emitAndWait({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } })
    await host.events.emitAndWait({ type: "session.idle", data: { sessionID: "ses_a" } })
    await host.events.emitAndWait({ type: "session.execution.started", data: { sessionID: "ses_a" } })
    await host.events.emitAndWait({ type: "session.idle", data: { sessionID: "ses_a" } })
    await host.events.emitAndWait({ type: "session.idle", data: { sessionID: "ses_a" } })

    expect(host.dispatches.map((entry) => entry.rawEvent)).toEqual(["session.idle", "session.idle", "session.idle"])
    expect(host.dispatches.every((entry) => entry.context.sessionId === "ses_a")).toBe(true)
  })

  test("#given other directories, failures, and a deleted session #when events fire #then unrelated or post-delete idle events do not dispatch", async () => {
    const host = await mount()

    await host.events.emitAndWait(
      { type: "session.created", data: { sessionID: "ses_other" } },
      { directory: join(host.root, "other"), workspaceID: undefined },
    )
    await host.events.emitAndWait({ type: "session.execution.failed", data: { sessionID: "ses_failed" } })
    await host.events.emitAndWait({ type: "session.execution.interrupted", data: { sessionID: "ses_interrupted" } })
    await host.events.emitAndWait({ type: "session.execution.started", data: { sessionID: "ses_deleted" } })
    await host.events.emitAndWait({ type: "session.deleted", data: { sessionID: "ses_deleted" } })
    await host.events.emitAndWait({ type: "session.execution.succeeded", data: { sessionID: "ses_deleted" } })

    expect(host.dispatches.map((entry) => entry.rawEvent)).toEqual(["session.deleted"])
  })

  test("#given an active observer #when cleaned up #then the event subscription is removed", async () => {
    const host = await mount()
    expect(host.events.subscriberCount()).toBe(1)

    await host.cleanup?.()

    expect(host.events.subscriberCount()).toBe(0)
  })

  test("#given real openclaw-core listener #when enabled without credentials and a stale pid exists #then initialize stops the stale listener", async () => {
    const root = mkdtempSync(join(tmpdir(), "omo-v2-openclaw-listener-"))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const stateDir = join(root, ".omo", "openclaw", "state")
    mkdirSync(stateDir, { recursive: true })
    const pidFile = join(stateDir, "reply-listener.pid")
    writeFileSync(pidFile, "999999")
    const previousHome = process.env.HOME
    const previousProfile = process.env.USERPROFILE
    process.env.HOME = root
    process.env.USERPROFILE = root
    onTestFinished(() => {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = previousProfile
    })
    const events = createEventBusTestHost({ directory: root })
    const context = {
      location: { directory: root },
      event: { subscribe: events.subscribe },
    } as unknown as Pick<Plugin.Context, "location" | "event">

    const cleanup = await registerOpenClaw(context, createConfig(openclawConfig()), {
      dispatchOpenClawEvent: async () => null,
      log: () => {},
    })
    onTestFinished(async () => {
      await cleanup?.()
    })

    expect(existsSync(pidFile)).toBe(false)
  })

  test("#given loopback gateway and tmux fake #when lifecycle events fire #then aliases, context, tail, reply correlation, and deletion cleanup work", async () => {
    const payloads: Array<Record<string, unknown>> = []
    const messageId = `msg_${Date.now()}`
    let requestId = 0
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      payloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>)
      requestId += 1
      res.writeHead(200, { "content-type": "application/json" })
      if (payloads.at(-1)?.event === "stop") {
        res.end(JSON.stringify({ messageId, platform: "discord", channelId: "chan_1", threadId: "thread_1" }))
        return
      }
      res.end(JSON.stringify({ ok: true, requestId }))
    })
    onTestFinished(async () => {
      await close(server)
    })
    const port = await listen(server)
    const gateway = { type: "http" as const, url: `http://127.0.0.1:${port}/hook`, method: "POST" }
    const openclaw = openclawConfig({
      gateways: { gateway },
      hooks: {
        "session-start": { enabled: true, gateway: "gateway", instruction: "start {{event}} {{sessionId}}" },
        stop: { enabled: true, gateway: "gateway", instruction: "stop {{event}} {{tmuxSession}} {{tmuxTail}}" },
        "session-end": { enabled: true, gateway: "gateway", instruction: "end {{event}} {{sessionId}}" },
      },
    })
    const previousTmux = process.env.TMUX
    const previousPane = process.env.TMUX_PANE
    process.env.TMUX = "/tmp/tmux-1000/default,1,2"
    process.env.TMUX_PANE = "%7"
    onTestFinished(() => {
      if (previousTmux === undefined) delete process.env.TMUX
      else process.env.TMUX = previousTmux
      if (previousPane === undefined) delete process.env.TMUX_PANE
      else process.env.TMUX_PANE = previousPane
    })
    const captureSpy = spyOn(tmuxModule, "captureTmuxPane").mockResolvedValue("fake-tmux-tail")
    onTestFinished(() => {
      captureSpy.mockRestore()
    })
    const root = mkdtempSync(join(tmpdir(), "omo-v2-openclaw-loopback-"))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const events = createEventBusTestHost({ directory: root })
    const context = {
      location: { directory: root },
      event: { subscribe: events.subscribe },
    } as unknown as Pick<Plugin.Context, "location" | "event">
    const cleanup = await registerOpenClaw(context, createConfig(openclaw), {
      initializeOpenClaw: async () => {},
      log: () => {},
    })
    onTestFinished(async () => {
      await cleanup?.()
    })
    const sessionID = `ses_openclaw_${Date.now()}`
    onTestFinished(() => {
      removeSession(sessionID)
    })

    await events.emitAndWait({ type: "session.created", data: { sessionID } })
    await events.emitAndWait({ type: "session.execution.started", data: { sessionID } })
    await events.emitAndWait({ type: "session.execution.succeeded", data: { sessionID } })
    await events.emitAndWait({ type: "session.idle", data: { sessionID } })
    const mapping = lookupByMessageId("discord-bot", messageId)
    await events.emitAndWait({ type: "session.deleted", data: { sessionID } })

    expect(payloads.map((payload) => payload.event)).toEqual(["session-start", "stop", "session-end"])
    expect(payloads[0]?.text).toBe(`start session-start ${sessionID}`)
    expect(payloads[0]?.context).toMatchObject({ sessionId: sessionID, projectPath: root })
    expect(payloads[1]?.text).toBe("stop stop session-2 fake-tmux-tail")
    expect(payloads[1]?.tmuxTail).toBe("fake-tmux-tail")
    expect(payloads[1]?.context).toMatchObject({ sessionId: sessionID, projectPath: root })
    expect(payloads[2]?.text).toBe(`end session-end ${sessionID}`)
    expect(captureSpy).toHaveBeenCalledWith("%7", 15)
    expect(mapping).toMatchObject({
      sessionId: sessionID,
      tmuxSession: "session-2",
      tmuxPaneId: "%7",
      projectPath: root,
      platform: "discord-bot",
      messageId,
      channelId: "chan_1",
      threadId: "thread_1",
    })
    expect(lookupByMessageId("discord-bot", messageId)).toBeNull()
  })
})

function serverFixture(options: { config?: unknown; experimentalV2?: boolean; workspaceID?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-openclaw-server-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? { "[opencode]": {} }))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const hooks = createSessionHookTestHost(async () => [])
  const tools = createToolHookTestHost()
  const events = createEventBusTestHost({ directory, workspaceID: options.workspaceID })
  const context = {
    app: { version: "2.5.1" },
    options:
      options.experimentalV2 === undefined ? { experimentalV2: true } : { experimentalV2: options.experimentalV2 },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: {
      ...hooks.session,
      async get({ sessionID }: { sessionID: string }) {
        return { id: sessionID, location: { directory }, time: { created: 1, updated: 1 }, cost: 0, tokens: {} }
      },
      async context() {
        return []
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
        return { data: [] }
      },
      async default() {
        return { data: undefined }
      },
    },
    event: { subscribe: events.subscribe },
  } as unknown as Plugin.Context
  return { directory, context, events }
}

function hasOpenClawSubscriber(events: ReturnType<typeof createEventBusTestHost>): boolean {
  return events
    .subscriberTypes()
    .some(
      (types) =>
        types.length === 5 &&
        types.includes("session.created") &&
        types.includes("session.idle") &&
        types.includes("session.execution.started") &&
        types.includes("session.execution.succeeded"),
    )
}

describe("OpenCode 2 OpenClaw server entry", () => {
  test("#given preview on and openclaw enabled #when server mounts #then the subscription is registered and cleanup removes it", async () => {
    const host = serverFixture({
      config: { "[opencode]": { openclaw: openclawConfig() } },
    })

    const cleanup = await opencodeV2Server.setup(host.context)
    expect(hasOpenClawSubscriber(host.events)).toBe(true)
    await cleanup?.()
    expect(host.events.subscriberCount()).toBe(0)
  })

  test("#given preview off, openclaw disabled, or non-local workspace #when server mounts #then no openclaw subscription is registered", async () => {
    const cases: Array<{ label: string; options: Parameters<typeof serverFixture>[0] }> = [
      {
        label: "preview off",
        options: { experimentalV2: false, config: { "[opencode]": { openclaw: openclawConfig() } } },
      },
      {
        label: "disabled",
        options: { config: { "[opencode]": { openclaw: openclawConfig({ enabled: false }) } } },
      },
      {
        label: "workspace",
        options: { workspaceID: "wrk_fixture", config: { "[opencode]": { openclaw: openclawConfig() } } },
      },
    ]

    for (const spec of cases) {
      const host = serverFixture(spec.options)
      const cleanup = await opencodeV2Server.setup(host.context)
      expect(hasOpenClawSubscriber(host.events), spec.label).toBe(false)
      await cleanup?.()
    }
  })
})
