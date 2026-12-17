import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import type { SessionIdle } from "@opencode/plugin/promise/session"
import { CallID, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { setContinuationMarkerSource } from "../features/run-continuation-state"
import type { Platform } from "../hooks/session-notification-platform"
import { clearOpencodePluginsCache } from "../shared/load-opencode-plugins"
import { createEventBusTestHost, type TestBusEvent } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { buildSessionReadyNotificationContent } from "./session-notification-content"
import { registerSessionNotification } from "./session-notification-register"
import {
  createIdleNotificationScheduler,
  type NotificationTimer,
  type SchedulerClock,
} from "./session-notification-scheduler"
import {
  SESSION_NOTIFICATION_DEFAULTS,
  createSessionNotification,
  type SessionNotificationOptions,
} from "./session-notification"
import type { SessionNotificationSender } from "./session-notification-sender"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { opencodeV2Server } from "./server-entry"
import { createToolHookTestHost } from "./tool-hook-test-host"

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type BeforeEvent = ToolHooks["execute.before"]
type AfterEvent = ToolHooks["execute.after"]

type FakeTimerRecord = {
  readonly id: number
  readonly at: number
  readonly run: () => void
  unrefCalled: boolean
  cleared: boolean
}

function createFakeClock() {
  let now = 0
  let nextId = 1
  const timers = new Map<NotificationTimer, FakeTimerRecord>()
  const clock: SchedulerClock = {
    now: () => now,
    setTimeout: (callback, delayMs) => {
      const id = nextId++
      const record: FakeTimerRecord = { id, at: now + delayMs, run: callback, unrefCalled: false, cleared: false }
      const handle = unsafeTestValue<NotificationTimer>({
        unref() {
          record.unrefCalled = true
        },
      })
      timers.set(handle, record)
      return handle
    },
    clearTimeout: (handle) => {
      const record = timers.get(handle)
      if (!record) return
      record.cleared = true
      timers.delete(handle)
    },
  }
  async function settle(): Promise<void> {
    for (let index = 0; index < 40; index++) await Promise.resolve()
  }
  async function advance(ms: number): Promise<void> {
    now += ms
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, record]) => record.at <= now)
        .sort((left, right) => left[1].at - right[1].at || left[1].id - right[1].id)[0]
      if (!due) break
      timers.delete(due[0])
      due[1].run()
      await settle()
    }
  }
  return {
    clock,
    advance,
    settle,
    now: () => now,
    pendingCount: () => timers.size,
    timerRecords: () => [...timers.values()],
  }
}

type SenderRecord =
  | { readonly kind: "initialize" }
  | { readonly kind: "send"; readonly platform: Platform; readonly title: string; readonly message: string }
  | { readonly kind: "sound"; readonly platform: Platform; readonly soundPath: string }

function createFakeSender(options: { platform?: Platform; defaultSoundPath?: string } = {}) {
  const records: SenderRecord[] = []
  const sender: SessionNotificationSender = {
    initialize: () => {
      records.push({ kind: "initialize" })
      return { platform: options.platform ?? "win32", defaultSoundPath: options.defaultSoundPath ?? "" }
    },
    send: async (platform, title, message) => {
      records.push({ kind: "send", platform, title, message })
    },
    playSound: async (platform, soundPath) => {
      records.push({ kind: "sound", platform, soundPath })
    },
  }
  return {
    sender,
    records,
    sends: () => records.filter((record): record is Extract<SenderRecord, { kind: "send" }> => record.kind === "send"),
    sounds: () =>
      records.filter((record): record is Extract<SenderRecord, { kind: "sound" }> => record.kind === "sound"),
    initializeCount: () => records.filter((record) => record.kind === "initialize").length,
  }
}

function createEventHost(directory: string, workspaceID?: string) {
  return createEventBusTestHost({ directory, workspaceID })
}

function userMessage(text: string, id = "msg_user"): Stored {
  return unsafeTestValue<Stored>({ id, type: "user", text, time: { created: 1 } })
}

function assistantMessage(text: string, options: { id?: string; error?: unknown } = {}): Stored {
  return unsafeTestValue<Stored>({
    id: options.id ?? "msg_assistant",
    type: "assistant",
    content: [{ type: "text", text }],
    ...(options.error === undefined ? {} : { error: options.error }),
  })
}

function todoAssistant(id: string, todos: unknown[]): Stored {
  return unsafeTestValue<Stored>({
    id,
    type: "assistant",
    content: [
      {
        type: "tool",
        name: "todowrite",
        state: { status: "completed", input: { todos } },
      },
    ],
  })
}

function createSessionHost(directory: string) {
  const infos = new Map<string, Partial<SessionInfo> | Error>()
  const contexts = new Map<string, Stored[] | Error>()
  const getCalls: string[] = []
  const contextCalls: string[] = []
  const session = {
    async get({ sessionID }: { sessionID: string }) {
      getCalls.push(sessionID)
      const entry = infos.get(sessionID)
      if (entry instanceof Error) throw entry
      return unsafeTestValue<SessionInfo>({
        id: sessionID,
        time: { created: 1, updated: 1 },
        cost: 0,
        tokens: {},
        location: { directory },
        ...entry,
      })
    },
    async context({ sessionID }: { sessionID: string }) {
      contextCalls.push(sessionID)
      const entry = contexts.get(sessionID)
      if (entry instanceof Error) throw entry
      return entry ?? []
    },
  } satisfies Pick<Plugin.Context["session"], "get" | "context">
  return { session, infos, contexts, getCalls, contextCalls }
}

function toolBefore(tool: string, input: unknown, sessionID = "ses_main"): BeforeEvent {
  return {
    tool,
    input,
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID: sessionID as BeforeEvent["sessionID"],
    messageID: "msg_1" as BeforeEvent["messageID"],
    id: CallID.make("call_1"),
  }
}

function toolAfter(tool: string, sessionID = "ses_main"): AfterEvent {
  return {
    tool,
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID: sessionID as AfterEvent["sessionID"],
    messageID: "msg_1" as AfterEvent["messageID"],
    id: CallID.make("call_1"),
    input: {},
    status: "completed",
    result: { content: "ok" },
  }
}

async function setupRegister(
  options: {
    directory?: string
    workspaceID?: string
    config?: OhMyOpenCodeConfig | null | undefined
    sender?: SessionNotificationSender
    clock?: SchedulerClock
    platform?: Platform
    defaultSoundPath?: string
    notificationConfig?: Partial<SessionNotificationOptions>
    scheduler?: SessionNotificationOptions["scheduler"]
    detector?: (directory: string) => { detected: boolean; pluginName: string | null; allPlugins: string[] }
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-session-notification-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const directory = options.directory ?? root
  const fakeClock = createFakeClock()
  const fakeSender = createFakeSender({
    platform: options.platform ?? "win32",
    defaultSoundPath: options.defaultSoundPath ?? "",
  })
  const sessions = createSessionHost(directory)
  const sessionHooks = createSessionHookTestHost(sessions.session.context)
  const tools = createToolHookTestHost()
  const events = createEventHost(directory, options.workspaceID)
  const context = {
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    session: { ...sessionHooks.session, ...sessions.session },
    tool: tools.tool,
    event: { subscribe: events.subscribe },
  } as unknown as Parameters<typeof registerSessionNotification>[0]
  const notification: SessionNotificationOptions = {
    sender: options.sender ?? fakeSender.sender,
    clock: options.clock ?? fakeClock.clock,
    ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
    ...(options.notificationConfig ?? {}),
  }
  const cleanup = await registerSessionNotification(
    context,
    options.config === null ? undefined : (options.config ?? {}),
    {
      ...(options.detector ? { detectExternalNotifier: options.detector } : {}),
      notification,
    },
  )
  onTestFinished(async () => {
    await cleanup?.()
  })
  return {
    directory,
    context,
    sessions,
    sessionHooks,
    tools,
    events,
    clock: fakeClock,
    sender: fakeSender,
    cleanup,
    notification,
    emit: (type: string, data: unknown, extra: Partial<TestBusEvent> = {}) =>
      events.emitAndWait({ type, data, ...extra }),
  }
}

describe("OpenCode 2 session notification scheduler", () => {
  const baseConfig = {
    idleConfirmationDelay: 1500,
    skipIfIncompleteTodos: false,
    maxTrackedSessions: 100,
    activityGracePeriodMs: 100,
    playSound: false,
    soundPath: "",
  }

  test("#given idle scheduled #when delay elapses #then one send fires, timer unrefs, and repeat idle does not notify twice", async () => {
    // given
    const fake = createFakeClock()
    const sent: string[] = []
    const scheduler = createIdleNotificationScheduler(baseConfig, {
      clock: fake.clock,
      hasIncompleteTodos: async () => false,
      send: async (sessionID) => {
        sent.push(sessionID)
      },
      playSound: async () => {},
    })

    // when
    scheduler.scheduleIdleNotification("ses_a")
    scheduler.scheduleIdleNotification("ses_a")
    const pendingRecord = fake.timerRecords()[0]
    await fake.advance(1499)
    const before = sent.length
    await fake.advance(1)
    scheduler.scheduleIdleNotification("ses_a")
    await fake.advance(2000)

    // then
    expect(pendingRecord?.unrefCalled).toBe(true)
    expect(before).toBe(0)
    expect(sent).toEqual(["ses_a"])
    expect(fake.timerRecords()).toHaveLength(0)
    expect(scheduler.pendingCount()).toBe(0)
    expect(scheduler.trackedCount()).toBe(1)
  })

  test("#given idle timer pending #when activity arrives after grace #then notification is cancelled and a later idle can notify again", async () => {
    // given
    const fake = createFakeClock()
    const sent: string[] = []
    const scheduler = createIdleNotificationScheduler(baseConfig, {
      clock: fake.clock,
      hasIncompleteTodos: async () => false,
      send: async (sessionID) => {
        sent.push(sessionID)
      },
      playSound: async () => {},
    })

    // when
    scheduler.scheduleIdleNotification("ses_a")
    await fake.advance(500)
    scheduler.markSessionActivity("ses_a")
    await fake.advance(2000)
    const cancelledCount = sent.length
    scheduler.scheduleIdleNotification("ses_a")
    await fake.advance(1500)

    // then
    expect(cancelledCount).toBe(0)
    expect(sent).toEqual(["ses_a"])
  })

  test("#given activity arrives inside the grace period #when idle timer is pending #then the scheduled notification still fires", async () => {
    // given
    const fake = createFakeClock()
    const sent: string[] = []
    const scheduler = createIdleNotificationScheduler(baseConfig, {
      clock: fake.clock,
      hasIncompleteTodos: async () => false,
      send: async (sessionID) => {
        sent.push(sessionID)
      },
      playSound: async () => {},
    })

    // when
    scheduler.scheduleIdleNotification("ses_a")
    await fake.advance(50)
    scheduler.markSessionActivity("ses_a")
    await fake.advance(1450)

    // then
    expect(sent).toEqual(["ses_a"])
  })

  test("#given incomplete todos #when delay elapses #then send is skipped and playSound is not called", async () => {
    // given
    const fake = createFakeClock()
    const sent: string[] = []
    const sounds: string[] = []
    const scheduler = createIdleNotificationScheduler(
      { ...baseConfig, skipIfIncompleteTodos: true, playSound: true, soundPath: "/sound.wav" },
      {
        clock: fake.clock,
        hasIncompleteTodos: async () => true,
        send: async (sessionID) => {
          sent.push(sessionID)
        },
        playSound: async (soundPath) => {
          sounds.push(soundPath)
        },
      },
    )

    // when
    scheduler.scheduleIdleNotification("ses_a")
    await fake.advance(1500)

    // then
    expect(sent).toHaveLength(0)
    expect(sounds).toHaveLength(0)
  })

  test("#given send reports false #when delay elapses #then playSound is skipped and a later idle can retry", async () => {
    // given
    const fake = createFakeClock()
    const sounds: string[] = []
    let attempts = 0
    const scheduler = createIdleNotificationScheduler(
      { ...baseConfig, playSound: true, soundPath: "/sound.wav" },
      {
        clock: fake.clock,
        hasIncompleteTodos: async () => false,
        send: async () => {
          attempts += 1
          return attempts > 1
        },
        playSound: async (soundPath) => {
          sounds.push(soundPath)
        },
      },
    )

    // when
    scheduler.scheduleIdleNotification("ses_a")
    await fake.advance(1500)
    scheduler.scheduleIdleNotification("ses_a")
    await fake.advance(1500)

    // then
    expect(attempts).toBe(2)
    expect(sounds).toEqual(["/sound.wav"])
  })

  test("#given session deleted or scheduler disposed #when a timer is pending #then timers are cleared and nothing sends", async () => {
    // given
    const fake = createFakeClock()
    const sent: string[] = []
    const scheduler = createIdleNotificationScheduler(baseConfig, {
      clock: fake.clock,
      hasIncompleteTodos: async () => false,
      send: async (sessionID) => {
        sent.push(sessionID)
      },
      playSound: async () => {},
    })

    // when
    scheduler.scheduleIdleNotification("ses_deleted")
    scheduler.scheduleIdleNotification("ses_disposed")
    scheduler.deleteSession("ses_deleted")
    const afterDelete = fake.pendingCount()
    scheduler.dispose()
    const afterDispose = fake.pendingCount()
    await fake.advance(3000)

    // then
    expect(afterDelete).toBe(1)
    expect(afterDispose).toBe(0)
    expect(sent).toHaveLength(0)
    expect(scheduler.trackedCount()).toBe(0)
  })

  test("#given activity during the todo scan #when the scan resolves #then the stale version does not send", async () => {
    // given
    const fake = createFakeClock()
    const sent: string[] = []
    const scanStarted = Promise.withResolvers<void>()
    let resolveScan: (value: boolean) => void = () => {}
    const scheduler = createIdleNotificationScheduler(
      { ...baseConfig, skipIfIncompleteTodos: true },
      {
        clock: fake.clock,
        hasIncompleteTodos: () => {
          scanStarted.resolve()
          return new Promise<boolean>((resolve) => {
            resolveScan = resolve
          })
        },
        send: async (sessionID) => {
          sent.push(sessionID)
        },
        playSound: async () => {},
      },
    )

    // when
    scheduler.scheduleIdleNotification("ses_a")
    await fake.advance(1500)
    await scanStarted.promise
    await fake.advance(200)
    scheduler.markSessionActivity("ses_a")
    resolveScan(false)
    await fake.settle()

    // then
    expect(sent).toHaveLength(0)
    expect(scheduler.pendingCount()).toBe(0)
  })

  test("#given tracked sessions exceed the cap #when a new session schedules idle #then the oldest timer is evicted", async () => {
    // given
    const fake = createFakeClock()
    const sent: string[] = []
    const scheduler = createIdleNotificationScheduler(
      { ...baseConfig, maxTrackedSessions: 2 },
      {
        clock: fake.clock,
        hasIncompleteTodos: async () => false,
        send: async (sessionID) => {
          sent.push(sessionID)
        },
        playSound: async () => {},
      },
    )

    // when
    scheduler.scheduleIdleNotification("ses_old")
    scheduler.scheduleIdleNotification("ses_mid")
    const firstTimer = fake.timerRecords()[0]
    scheduler.scheduleIdleNotification("ses_new")
    await fake.advance(1500)

    // then
    expect(firstTimer?.cleared).toBe(true)
    expect(scheduler.trackedCount()).toBe(2)
    expect(sent).toEqual(["ses_mid", "ses_new"])
  })
})

describe("OpenCode 2 session notification content", () => {
  test("#given public V2 session context #when content is built #then title, last user text, and last assistant line match V1 detail logic", async () => {
    // given
    const sessions = createSessionHost("/tmp/content")
    sessions.contexts.set("ses_1", [
      userMessage("Investigate\nthis flaky test"),
      assistantMessage("First line\nFinal answer line"),
    ])
    const info = await sessions.session.get({ sessionID: "ses_1" })

    // when
    const content = await buildSessionReadyNotificationContent(
      sessions.session,
      "/tmp/content",
      { sessionID: "ses_1", baseTitle: "OpenCode", baseMessage: "Agent is ready for input" },
      { ...info, title: "Bugfix session" },
    )

    // then
    expect(content).toEqual({
      title: "OpenCode · Bugfix session",
      message: "Agent is ready for input\nUser: Investigate this flaky test\nAssistant: Final answer line",
    })
  })

  test("#given errored assistant and blank title #when content is built #then earlier assistant text is used and session id is the title suffix", async () => {
    // given
    const sessions = createSessionHost("/tmp/content")
    sessions.contexts.set("ses_2", [
      assistantMessage("usable answer", { id: "msg_a1" }),
      assistantMessage("hidden failure", { id: "msg_a2", error: { type: "provider" } }),
    ])
    const info = await sessions.session.get({ sessionID: "ses_2" })

    // when
    const content = await buildSessionReadyNotificationContent(
      sessions.session,
      "/tmp/content",
      { sessionID: "ses_2", baseTitle: "OpenCode", baseMessage: "Agent is ready for input" },
      { ...info, title: "   " },
    )

    // then
    expect(content).toEqual({
      title: "OpenCode · ses_2",
      message: "Agent is ready for input\nAssistant: usable answer",
    })
  })

  test("#given context read fails #when content is built #then base message is returned", async () => {
    // given
    const sessions = createSessionHost("/tmp/content")
    sessions.contexts.set("ses_3", new Error("context failed"))
    const info = await sessions.session.get({ sessionID: "ses_3" })

    // when
    const content = await buildSessionReadyNotificationContent(
      sessions.session,
      "/tmp/content",
      { sessionID: "ses_3", baseTitle: "OpenCode", baseMessage: "Agent is ready for input" },
      { ...info, title: "Title" },
    )

    // then
    expect(content).toEqual({ title: "OpenCode · Title", message: "Agent is ready for input" })
  })
})

describe("OpenCode 2 preview session notification", () => {
  test("#given defaults #when configuration is read #then V1 defaults are preserved", () => {
    // given / when / then
    expect(SESSION_NOTIFICATION_DEFAULTS).toEqual({
      title: "OpenCode",
      message: "Agent is ready for input",
      questionMessage: "Agent is asking a question",
      permissionMessage: "Agent needs permission to continue",
      playSound: false,
      soundPath: "",
      idleConfirmationDelay: 1500,
      skipIfIncompleteTodos: true,
      maxTrackedSessions: 100,
      activityGracePeriodMs: 100,
    })
  })

  test("#given idle event #when confirmation delay elapses #then ready notification uses public session title and context", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", { title: "Ship release" })
    host.sessions.contexts.set("ses_main", [userMessage("Finish\nthe work"), assistantMessage("Done now")])

    // when
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.clock.advance(1499)
    const early = host.sender.sends().length
    await host.clock.advance(1)

    // then
    expect(early).toBe(0)
    expect(host.sender.sends()).toEqual([
      {
        kind: "send",
        platform: "win32",
        title: "OpenCode · Ship release",
        message: "Agent is ready for input\nUser: Finish the work\nAssistant: Done now",
      },
    ])
    expect(host.sender.sounds()).toHaveLength(0)
    expect(host.clock.pendingCount()).toBe(0)
  })

  test("#given experimental.idle session hook #when background work is empty or owned by the session #then idle is scheduled only without own background work", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", { title: "Idle hook" })
    const sessionID = "ses_main" as SessionIdle["sessionID"]

    // when
    await host.sessionHooks.dispatch("experimental.idle", { sessionID, background: [] })
    await host.clock.advance(1500)
    const firstCount = host.sender.sends().length
    await host.sessionHooks.dispatch("experimental.idle", {
      sessionID,
      background: [{ kind: "shell", sessionID, shellID: "sh_1", command: "sleep 1" }],
    })
    await host.clock.advance(1500)

    // then
    expect(firstCount).toBe(1)
    expect(host.sender.sends()).toHaveLength(1)
  })

  test("#given session.idle and session.status idle both fire #when delay elapses #then only one notification is sent; busy status cancels pending", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", { title: "Session" })

    // when
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.emit("session.status", { sessionID: "ses_main", status: { type: "idle" } })
    await host.clock.advance(1500)
    const firstCount = host.sender.sends().length
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.clock.advance(500)
    await host.emit("session.status", { sessionID: "ses_main", status: { type: "busy" } })
    await host.clock.advance(2000)

    // then
    expect(firstCount).toBe(1)
    expect(host.sender.sends()).toHaveLength(1)
  })

  test("#given activity event after idle #when grace period has passed #then pending idle notification is cancelled", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", { title: "Session" })

    // when
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.clock.advance(300)
    await host.emit("session.text.delta", { sessionID: "ses_main", delta: "working" })
    await host.clock.advance(2000)

    // then
    expect(host.sender.sends()).toHaveLength(0)
  })

  test("#given tool activity after idle #when execute.after fires #then pending idle notification is cancelled", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", { title: "Session" })

    // when
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.clock.advance(300)
    await host.tools.dispatch("execute.after", toolAfter("read"))
    await host.clock.advance(2000)

    // then
    expect(host.sender.sends()).toHaveLength(0)
  })

  test("#given tool hooks #when execute.before/after fire #then activity is marked and only question tools notify", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", { title: "Questions" })

    // when
    await host.tools.dispatch("execute.before", toolBefore("read", { path: "a.ts" }))
    const afterRead = host.sender.sends().length
    await host.tools.dispatch("execute.after", toolAfter("read"))
    await host.tools.dispatch("execute.before", toolBefore("question", { questions: [{ question: "Pick a file?" }] }))
    const afterQuestion = host.sender.sends().length
    await host.tools.dispatch(
      "execute.before",
      toolBefore("ask_user_question", { questions: [{ question: "Approve permission to continue?" }] }),
    )
    await host.tools.dispatch(
      "execute.before",
      toolBefore("AskUserQuestion", { questions: [{ question: "Allow this action?" }] }),
    )

    // then
    expect(afterRead).toBe(0)
    expect(afterQuestion).toBe(1)
    expect(host.sender.sends()).toEqual([
      {
        kind: "send",
        platform: "win32",
        title: "OpenCode",
        message: "Agent is asking a question",
      },
      {
        kind: "send",
        platform: "win32",
        title: "OpenCode",
        message: "Agent needs permission to continue",
      },
      {
        kind: "send",
        platform: "win32",
        title: "OpenCode",
        message: "Agent needs permission to continue",
      },
    ])
  })

  test("#given permission.asked event #when emitted #then permission notification is sent, activity is marked, and replied does not notify", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", { title: "Permissions" })

    // when
    await host.emit("permission.asked", { sessionID: "ses_main", action: "bash", resources: [] })
    await host.emit("permission.replied", { sessionID: "ses_main", requestID: "per_1", reply: "once" })

    // then
    expect(host.sender.sends()).toEqual([
      {
        kind: "send",
        platform: "win32",
        title: "OpenCode",
        message: "Agent needs permission to continue",
      },
    ])
    await host.clock.advance(1500)
    expect(host.sender.sends()).toHaveLength(1)
    expect(host.sender.sounds()).toHaveLength(0)
  })

  test("#given playSound enabled #when permission and question notifications fire #then default sound is played; idle uses configured sound path", async () => {
    // given
    const host = await setupRegister({
      defaultSoundPath: "/system/sound.wav",
      notificationConfig: { config: { playSound: true, soundPath: "/custom/sound.wav" } },
    })
    host.sessions.infos.set("ses_main", { title: "Sounds" })

    // when
    await host.emit("permission.asked", { sessionID: "ses_main" })
    await host.tools.dispatch("execute.before", toolBefore("question", { questions: [{ question: "Question?" }] }))
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.clock.advance(1500)

    // then
    expect(host.sender.sounds()).toEqual([
      { kind: "sound", platform: "win32", soundPath: "/system/sound.wav" },
      { kind: "sound", platform: "win32", soundPath: "/system/sound.wav" },
      { kind: "sound", platform: "win32", soundPath: "/custom/sound.wav" },
    ])
  })

  test("#given incomplete native todos #when idle delay elapses #then ready notification is skipped unless skipIfIncompleteTodos is false", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", { title: "Todos" })
    host.sessions.contexts.set("ses_main", [
      todoAssistant("msg_todo", [
        { content: "Pending work", status: "pending" },
        { content: "Done work", status: "completed" },
        { content: "Dropped work", status: "cancelled" },
      ]),
    ])

    // when
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.clock.advance(1500)
    const skipped = host.sender.sends().length

    // then
    expect(skipped).toBe(0)
    expect(host.sessions.contextCalls).toContain("ses_main")

    const disabled = await setupRegister({ notificationConfig: { config: { skipIfIncompleteTodos: false } } })
    disabled.sessions.infos.set("ses_main", { title: "Todos" })
    disabled.sessions.contexts.set("ses_main", [
      todoAssistant("msg_todo", [{ content: "Pending work", status: "pending" }]),
    ])
    await disabled.emit("session.idle", { sessionID: "ses_main" })
    await disabled.clock.advance(1500)
    expect(disabled.sender.sends()).toHaveLength(1)
  })

  test("#given only completed/cancelled todos or failed context read #when idle delay elapses #then notification still fires", async () => {
    // given
    const completed = await setupRegister()
    completed.sessions.infos.set("ses_main", { title: "Todos" })
    completed.sessions.contexts.set("ses_main", [
      todoAssistant("msg_todo", [
        { content: "Done work", status: "completed" },
        { content: "Dropped work", status: "cancelled" },
      ]),
    ])
    const failed = await setupRegister()
    failed.sessions.infos.set("ses_main", { title: "Todos" })
    failed.sessions.contexts.set("ses_main", new Error("context unavailable"))

    // when
    await completed.emit("session.idle", { sessionID: "ses_main" })
    await completed.clock.advance(1500)
    await failed.emit("session.idle", { sessionID: "ses_main" })
    await failed.clock.advance(1500)

    // then
    expect(completed.sender.sends()).toHaveLength(1)
    expect(failed.sender.sends()).toHaveLength(1)
  })

  test("#given active background continuation marker #when idle delay elapses #then notification is skipped", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", { title: "Background" })
    setContinuationMarkerSource(host.directory, "ses_main", "background-task", "active", "1 background task active")

    // when
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.clock.advance(1500)

    // then
    expect(host.sender.sends()).toHaveLength(0)
  })

  test("#given child session metadata #when idle, question, or permission fires #then no notification is sent", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_child", { title: "Child", parentID: "ses_parent" as SessionInfo["parentID"] })

    // when
    await host.emit("session.idle", { sessionID: "ses_child" })
    await host.clock.advance(1500)
    await host.tools.dispatch(
      "execute.before",
      toolBefore("question", { questions: [{ question: "Question?" }] }, "ses_child"),
    )
    await host.emit("permission.asked", { sessionID: "ses_child" })

    // then
    expect(host.sender.sends()).toHaveLength(0)
  })

  test("#given child announced by session.created #when idle fires #then no timer is scheduled and deleted clears child state", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_child", { title: "Child", parentID: "ses_parent" as SessionInfo["parentID"] })

    // when
    await host.emit("session.created", { sessionID: "ses_child", parentID: "ses_parent" })
    await host.emit("session.idle", { sessionID: "ses_child" })
    const pending = host.clock.pendingCount()
    await host.emit("session.deleted", { sessionID: "ses_child" })
    await host.emit("session.idle", { sessionID: "ses_child" })
    const pendingAfterDelete = host.clock.pendingCount()
    await host.clock.advance(1500)

    // then
    expect(pending).toBe(0)
    expect(pendingAfterDelete).toBe(1)
    expect(host.sender.sends()).toHaveLength(0)
  })

  test("#given session fetch failure #when idle, question, or permission fires #then no notification is sent", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", new Error("session unavailable"))

    // when
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.clock.advance(1500)
    await host.tools.dispatch("execute.before", toolBefore("question", { questions: [{ question: "Question?" }] }))
    await host.emit("permission.asked", { sessionID: "ses_main" })

    // then
    expect(host.sender.sends()).toHaveLength(0)
  })

  test("#given unsupported platform #when idle and permission events fire #then sender is never called", async () => {
    // given
    const host = await setupRegister({ platform: "unsupported" })

    // when
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.clock.advance(1500)
    await host.emit("permission.asked", { sessionID: "ses_main" })
    await host.tools.dispatch("execute.before", toolBefore("question", { questions: [{ question: "Question?" }] }))

    // then
    expect(host.sender.sends()).toHaveLength(0)
    expect(host.clock.pendingCount()).toBe(0)
  })

  test("#given session.deleted #when idle timer pending #then pending notification is cancelled and cleanup stops further work", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", { title: "Deleted" })

    // when
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.emit("session.deleted", { sessionID: "ses_main" })
    const pendingAfterDelete = host.clock.pendingCount()
    await host.clock.advance(2000)
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.cleanup?.()
    const pendingAfterCleanup = host.clock.pendingCount()
    await host.clock.advance(2000)

    // then
    expect(pendingAfterDelete).toBe(0)
    expect(pendingAfterCleanup).toBe(0)
    expect(host.sender.sends()).toHaveLength(0)
    expect(host.events.subscriberCount()).toBe(0)
    expect(host.tools.registered("execute.before")).toBe(0)
    expect(host.tools.registered("execute.after")).toBe(0)
    expect(await host.cleanup?.()).toBeUndefined()
  })

  test("#given combined session.idle and session.status idle #when session.status busy arrives after grace #then pending timer is cancelled", async () => {
    // given
    const host = await setupRegister()
    host.sessions.infos.set("ses_main", { title: "Status" })

    // when
    await host.emit("session.status", { sessionID: "ses_main", status: { type: "idle" } })
    await host.clock.advance(200)
    await host.emit("session.status", { sessionID: "ses_main", status: { type: "retry" } })
    await host.clock.advance(2000)

    // then
    expect(host.sender.sends()).toHaveLength(0)
  })

  test("#given injected scheduler #when events and tool hooks fire #then scheduler receives mapped calls", async () => {
    // given
    const calls: string[] = []
    const scheduler = {
      markSessionActivity: (sessionID: string) => calls.push(`activity:${sessionID}`),
      scheduleIdleNotification: (sessionID: string) => calls.push(`idle:${sessionID}`),
      deleteSession: (sessionID: string) => calls.push(`delete:${sessionID}`),
      trackedCount: () => 0,
      pendingCount: () => 0,
      dispose: () => calls.push("dispose"),
    }
    const host = await setupRegister({ notificationConfig: { scheduler } })

    // when
    await host.emit("session.created", { sessionID: "ses_main" })
    await host.emit("session.idle", { sessionID: "ses_main" })
    await host.tools.dispatch("execute.after", toolAfter("read", "ses_main"))
    await host.emit("session.deleted", { sessionID: "ses_main" })
    await host.cleanup?.()

    // then
    expect(calls).toEqual(["activity:ses_main", "idle:ses_main", "activity:ses_main", "delete:ses_main", "dispose"])
  })

  test("#given external notification plugin detected #when hook is registered #then it auto-disables unless force_enable is true", async () => {
    // given
    const detected = { detected: true, pluginName: "opencode-notifier", allPlugins: ["opencode-notifier"] }

    // when
    const autoDisabled = await setupRegister({ detector: () => detected })
    const forced = await setupRegister({
      config: unsafeTestValue<OhMyOpenCodeConfig>({ notification: { force_enable: true } }),
      detector: () => detected,
    })

    // then
    expect(autoDisabled.cleanup).toBeUndefined()
    expect(autoDisabled.events.subscriberCount()).toBe(0)
    expect(forced.cleanup).toBeFunction()
    expect(forced.events.subscriberTypes().some((types) => types.includes("permission.asked"))).toBe(true)
  })

  test("#given project OpenCode config lists opencode-notifier #when real detector runs #then auto-disable and force_enable both work", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-v2-session-notification-detector-"))
    const directory = join(root, "project")
    const configDir = join(root, "config", "opencode")
    mkdirSync(join(directory, ".opencode"), { recursive: true })
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(directory, ".opencode", "opencode.json"), JSON.stringify({ plugin: ["opencode-notifier"] }))
    const previousXdg = process.env.XDG_CONFIG_HOME
    const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
    process.env.XDG_CONFIG_HOME = join(root, "config")
    delete process.env.OPENCODE_CONFIG_DIR
    onTestFinished(() => {
      clearOpencodePluginsCache()
      rmSync(root, { recursive: true, force: true })
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previousXdg
      if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
    })
    const fakeClock = createFakeClock()
    const fakeSender = createFakeSender()
    const sessions = createSessionHost(directory)
    const sessionHooks = createSessionHookTestHost(sessions.session.context)
    const tools = createToolHookTestHost()
    const events = createEventHost(directory)
    const context = {
      location: { directory },
      session: { ...sessionHooks.session, ...sessions.session },
      tool: tools.tool,
      event: { subscribe: events.subscribe },
    } as unknown as Parameters<typeof registerSessionNotification>[0]

    // when
    const autoDisabled = await registerSessionNotification(
      context,
      {},
      {
        notification: { sender: fakeSender.sender, clock: fakeClock.clock },
      },
    )
    const forced = await registerSessionNotification(
      context,
      unsafeTestValue<OhMyOpenCodeConfig>({ notification: { force_enable: true } }),
      { notification: { sender: fakeSender.sender, clock: fakeClock.clock } },
    )

    // then
    expect(autoDisabled).toBeUndefined()
    expect(forced).toBeFunction()
    await forced?.()
    expect(events.subscriberCount()).toBe(0)
  })

  test("#given missing config, disabled hook, or non-local workspace #when registered #then no hooks or subscribers are created", async () => {
    // given
    const missingConfig = await setupRegister({ config: null })
    const disabled = await setupRegister({
      config: unsafeTestValue<OhMyOpenCodeConfig>({ disabled_hooks: ["session-notification"] }),
    })
    const remote = await setupRegister({ workspaceID: "wrk_fixture" })

    // when / then
    for (const host of [missingConfig, disabled, remote]) {
      expect(host.cleanup).toBeUndefined()
      expect(host.events.subscriberCount()).toBe(0)
      expect(host.tools.registered("execute.before")).toBe(0)
      expect(host.tools.registered("execute.after")).toBe(0)
    }
  })

  test("#given controller created directly #when idle fires repeatedly #then sender initializes once and one timer is pending", async () => {
    // given
    const directory = mkdtempSync(join(tmpdir(), "omo-v2-session-notification-controller-"))
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
    const fakeSender = createFakeSender({ platform: "linux" })
    const fakeClock = createFakeClock()
    const sessions = createSessionHost(directory)
    const controller = createSessionNotification(
      {
        location: { directory },
        session: sessions.session,
      } as unknown as Parameters<typeof createSessionNotification>[0],
      { sender: fakeSender.sender, clock: fakeClock.clock, config: { skipIfIncompleteTodos: false } },
    )
    onTestFinished(() => controller.dispose())

    // when
    controller.onIdle("ses_main")
    controller.onIdle("ses_main")
    controller.onIdle("ses_main")

    // then
    expect(fakeSender.initializeCount()).toBe(1)
    expect(fakeClock.pendingCount()).toBe(1)
  })
})

function serverFixture(
  options: { config?: unknown; experimentalV2?: boolean; workspaceID?: string; projectPlugin?: string[] } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-session-notification-server-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? { "[opencode]": {} }))
  if (options.projectPlugin) {
    mkdirSync(join(directory, ".opencode"), { recursive: true })
    writeFileSync(join(directory, ".opencode", "opencode.json"), JSON.stringify({ plugin: options.projectPlugin }))
  }
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const sessions = createSessionHost(directory)
  const hooks = createSessionHookTestHost(async () => [])
  const tools = createToolHookTestHost()
  const events = createEventHost(directory, options.workspaceID)
  const context = {
    app: { version: "2.5.1" },
    options:
      options.experimentalV2 === undefined ? { experimentalV2: true } : { experimentalV2: options.experimentalV2 },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: {
      ...hooks.session,
      ...sessions.session,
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
        return { data: [] }
      },
      async default() {
        return { data: undefined }
      },
    },
    event: { subscribe: events.subscribe },
  } as unknown as Plugin.Context
  return { directory, context, events, tools, sessions }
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

describe("OpenCode 2 preview session notification server gates", () => {
  test("#given preview on and valid config #when server mounts #then notification event subscription includes permission.asked and cleanup removes it", async () => {
    // given / when
    const host = await mounted()

    // then
    expect(host.events.subscriberTypes().some((types) => types.includes("permission.asked"))).toBe(true)
    await host.cleanup()
    expect(host.events.subscriberCount()).toBe(0)
  })

  test("#given preview off, invalid config, disabled hook, or non-local workspace #when server mounts #then notification subscription is absent", async () => {
    // given
    const cases = [
      { label: "preview off", options: { experimentalV2: false } },
      { label: "invalid config", options: { config: { "[opencode]": { disabled_hooks: "session-notification" } } } },
      {
        label: "disabled hook",
        options: { config: { "[opencode]": { disabled_hooks: ["session-notification"] } } },
      },
      { label: "non-local workspace", options: { workspaceID: "wrk_fixture" } },
    ] as const

    for (const spec of cases) {
      // when
      const host = await mounted(spec.options)

      // then
      expect(
        host.events.subscriberTypes().some((types) => types.includes("permission.asked")),
        spec.label,
      ).toBe(false)
      await host.cleanup()
    }
  })

  test("#given external notifier in project config #when server mounts with and without force_enable #then auto-disable composes with config gate", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-v2-session-notification-server-detector-"))
    const configDir = join(root, "config", "opencode")
    mkdirSync(configDir, { recursive: true })
    const previousXdg = process.env.XDG_CONFIG_HOME
    const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
    process.env.XDG_CONFIG_HOME = join(root, "config")
    delete process.env.OPENCODE_CONFIG_DIR
    onTestFinished(() => {
      clearOpencodePluginsCache()
      rmSync(root, { recursive: true, force: true })
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previousXdg
      if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
    })

    // when
    const autoDisabled = await mounted({ projectPlugin: ["opencode-notifier"] })
    const autoDisabledTypes = autoDisabled.events.subscriberTypes().some((types) => types.includes("permission.asked"))
    await autoDisabled.cleanup()
    const forced = await mounted({
      config: { "[opencode]": { notification: { force_enable: true } } },
      projectPlugin: ["opencode-notifier"],
    })
    const forcedTypes = forced.events.subscriberTypes().some((types) => types.includes("permission.asked"))
    await forced.cleanup()

    // then
    expect(autoDisabledTypes).toBe(false)
    expect(forcedTypes).toBe(true)
  })
})
