import { describe, expect, test } from "bun:test"
import type { Context, Route, ToastOptions } from "@opencode/plugin/tui/context"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import type { NudgeState, NudgeStateRead, NudgeStateStore } from "../hooks/native-edition-nudge"
import { NATIVE_NUDGE_TOAST_TITLE } from "../hooks/native-edition-nudge/hook"
import { registerTuiStartupHooks } from "./tui-startup"
import type { TuiStartupDeps } from "./tui-startup"

const NOW = 1_700_000_000_000
const LEGACY_TOAST_TITLE = "Plugin Entry Migrated"

type SessionRow = { readonly parentID?: string }
type Listener = (event: { id: string; data: { sessionID: string; parentID?: string } }) => void

function createHost(
  options: {
    route?: Route
    sessions?: Map<string, SessionRow>
    sessionGet?: (input: { sessionID: string }) => Promise<SessionRow>
  } = {},
) {
  const sessions = options.sessions ?? new Map<string, SessionRow>()
  const listeners = new Map<string, Set<Listener>>()
  const toasts: ToastOptions[] = []
  let route: Route = options.route ?? { type: "home" }
  const context = unsafeTestValue<Context>({
    app: { version: "2.5.1", channel: "latest" },
    data: {
      on: (type: string, listener: Listener) => {
        const set = listeners.get(type) ?? new Set<Listener>()
        set.add(listener)
        listeners.set(type, set)
        return () => {
          set.delete(listener)
          if (set.size === 0) listeners.delete(type)
        }
      },
      session: {
        get: (sessionID: string) => sessions.get(sessionID),
      },
    },
    client: {
      session: {
        get:
          options.sessionGet ??
          (async ({ sessionID }) => {
            const found = sessions.get(sessionID)
            if (!found) throw new Error("Missing session")
            return found
          }),
      },
    },
    ui: {
      router: {
        current: () => route,
      },
      toast: {
        show: (toast: ToastOptions) => toasts.push(toast),
      },
    },
  })
  return {
    context,
    toasts,
    listeners,
    setRoute: (next: Route) => {
      route = next
    },
    emit: (type: string, data: { sessionID: string; parentID?: string }) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener({ id: "evt_1", data })
    },
    listenerCount: () => [...listeners.values()].reduce((total, set) => total + set.size, 0),
  }
}

function noopLog(): void {}

function startupDeps(options: { legacy?: boolean } = {}) {
  const writes: NudgeState[] = []
  let legacyChecks = 0
  let legacyMigrations = 0
  const store: NudgeStateStore = {
    read: () => writes.at(-1) ?? "missing",
    write: (state) => {
      writes.push(state)
      return true
    },
    probeWritable: () => true,
  }
  const deps: TuiStartupDeps = {
    directory: "/project",
    nativeNudge: {
      store,
      detectNativeEdition: () => false,
      now: () => NOW,
      interactive: () => true,
      version: "test",
      log: noopLog,
    },
    legacyPlugin: {
      checkForLegacyPluginEntry: () => {
        legacyChecks += 1
        return options.legacy
          ? {
              hasLegacyEntry: true,
              hasCanonicalEntry: false,
              legacyEntries: ["oh-my-opencode"],
              configPath: "/tmp/opencode.json",
            }
          : { hasLegacyEntry: false, hasCanonicalEntry: true, legacyEntries: [], configPath: null }
      },
      autoMigrateLegacyPluginEntry: () => {
        legacyMigrations += 1
        return {
          migrated: true,
          from: "oh-my-opencode",
          to: "oh-my-openagent",
          configPath: "/tmp/opencode.json",
        }
      },
      log: noopLog,
    },
    startupVersion: {
      getLocalDevVersion: () => null,
      getBundledVersion: () => "5.1.121",
      getCachedVersion: () => "5.0.0",
      log: noopLog,
    },
    log: noopLog,
  }
  return {
    deps,
    writes,
    legacyChecks: () => legacyChecks,
    legacyMigrations: () => legacyMigrations,
  }
}

function titles(toasts: readonly ToastOptions[]): string[] {
  return toasts.map((toast) => toast.title ?? "")
}

describe("OpenCode 2 TUI startup hook orchestration", () => {
  test("#given a main session.created event #when enabled #then all startup hooks run once", () => {
    // given
    const host = createHost()
    const fixture = startupDeps({ legacy: true })
    const cleanup = registerTuiStartupHooks(host.context, undefined, fixture.deps)

    // when
    host.emit("session.created", { sessionID: "ses_main" })
    host.emit("session.created", { sessionID: "ses_main_2" })

    // then
    expect(titles(host.toasts)).toEqual([NATIVE_NUDGE_TOAST_TITLE, LEGACY_TOAST_TITLE, "OhMyOpenCode 5.1.121"])
    expect(fixture.writes).toHaveLength(1)
    expect(fixture.legacyChecks()).toBe(1)
    expect(fixture.legacyMigrations()).toBe(1)
    cleanup()
  })

  test("#given child session events #when emitted #then startup hooks wait for a main session", () => {
    // given
    const host = createHost({ route: { type: "home" } })
    const fixture = startupDeps({ legacy: true })
    const cleanup = registerTuiStartupHooks(host.context, undefined, fixture.deps)

    // when
    host.emit("session.created", { sessionID: "ses_child", parentID: "ses_parent" })
    expect(host.toasts).toHaveLength(0)
    expect(fixture.writes).toHaveLength(0)
    host.emit("session.created", { sessionID: "ses_main" })

    // then
    expect(host.toasts).toHaveLength(3)
    cleanup()
  })

  test("#given a startup route session #when cached as main or child #then only the main route triggers", () => {
    const mainSessions = new Map<string, SessionRow>([["ses_main", { parentID: undefined }]])
    const mainHost = createHost({ route: { type: "session", sessionID: "ses_main" }, sessions: mainSessions })
    const mainFixture = startupDeps({ legacy: true })
    const mainCleanup = registerTuiStartupHooks(mainHost.context, undefined, mainFixture.deps)
    expect(mainHost.toasts).toHaveLength(3)
    expect(mainFixture.writes).toHaveLength(1)
    mainCleanup()

    const childSessions = new Map<string, SessionRow>([["ses_child", { parentID: "ses_parent" }]])
    const childHost = createHost({ route: { type: "session", sessionID: "ses_child" }, sessions: childSessions })
    const childFixture = startupDeps()
    const childCleanup = registerTuiStartupHooks(childHost.context, undefined, childFixture.deps)
    expect(childHost.toasts).toHaveLength(0)
    expect(childFixture.writes).toHaveLength(0)
    childCleanup()
  })

  test("#given an unknown startup route session #when client lookup resolves main #then hooks run after resolution", async () => {
    // given
    const pending = Promise.withResolvers<SessionRow>()
    const host = createHost({
      route: { type: "session", sessionID: "ses_main" },
      sessionGet: () => pending.promise,
    })
    const fixture = startupDeps({ legacy: true })
    const cleanup = registerTuiStartupHooks(host.context, undefined, fixture.deps)
    expect(host.toasts).toHaveLength(0)

    // when
    pending.resolve({ parentID: undefined })
    await pending.promise
    await Promise.resolve()
    await Promise.resolve()

    // then
    expect(host.toasts).toHaveLength(3)
    cleanup()
  })

  test("#given cleanup before the startup lookup settles #when it resolves #then nothing runs", async () => {
    // given
    const pending = Promise.withResolvers<SessionRow>()
    const host = createHost({
      route: { type: "session", sessionID: "ses_main" },
      sessionGet: () => pending.promise,
    })
    const fixture = startupDeps()
    const cleanup = registerTuiStartupHooks(host.context, undefined, fixture.deps)

    // when
    cleanup()
    pending.resolve({ parentID: undefined })
    await pending.promise
    await Promise.resolve()
    await Promise.resolve()
    host.emit("session.created", { sessionID: "ses_main" })

    // then
    expect(host.toasts).toHaveLength(0)
    expect(host.listenerCount()).toBe(0)
    cleanup()
  })

  test("#given the startup route changed while lookup is pending #when it resolves #then nothing runs", async () => {
    // given
    const pending = Promise.withResolvers<SessionRow>()
    const host = createHost({
      route: { type: "session", sessionID: "ses_main" },
      sessionGet: () => pending.promise,
    })
    const fixture = startupDeps()
    const cleanup = registerTuiStartupHooks(host.context, undefined, fixture.deps)

    // when
    host.setRoute({ type: "home" })
    pending.resolve({ parentID: undefined })
    await pending.promise
    await Promise.resolve()
    await Promise.resolve()

    // then
    expect(host.toasts).toHaveLength(0)
    cleanup()
  })

  test("#given cached session lookup throws #when startup evaluates #then it falls back to client lookup", async () => {
    // given
    const sessions = new Map<string, SessionRow>()
    const host = createHost({ route: { type: "session", sessionID: "ses_main" }, sessions })
    host.context.data.session.get = () => {
      throw new Error("cache unavailable")
    }
    const pending = Promise.withResolvers<SessionRow>()
    const fixture = startupDeps({ legacy: true })
    const options = { ...fixture.deps }
    const context = unsafeTestValue<Context>({
      ...host.context,
      client: {
        ...host.context.client,
        session: { ...host.context.client.session, get: () => pending.promise },
      },
    })
    const cleanup = registerTuiStartupHooks(context, undefined, options)

    // when
    pending.resolve({ parentID: undefined })
    await pending.promise
    await Promise.resolve()
    await Promise.resolve()

    // then
    expect(host.toasts).toHaveLength(3)
    cleanup()
  })

  test.each([
    { disabled: [] as string[], nudged: true, legacy: true, version: true },
    { disabled: ["native-edition-nudge"], nudged: false, legacy: true, version: true },
    { disabled: ["legacy-plugin-toast"], nudged: true, legacy: false, version: true },
    { disabled: ["startup-toast"], nudged: true, legacy: true, version: false },
    { disabled: ["auto-update-checker"], nudged: true, legacy: true, version: false },
    {
      disabled: ["native-edition-nudge", "legacy-plugin-toast", "auto-update-checker"],
      nudged: true,
      legacy: true,
      version: true,
    },
  ])("#given disabled_hooks $disabled #when a main session arrives #then each startup hook is gated", (row) => {
    // given
    const host = createHost()
    const fixture = startupDeps({ legacy: true })
    const config = { disabled_hooks: row.disabled } as OhMyOpenCodeConfig
    const cleanup = registerTuiStartupHooks(host.context, config, fixture.deps)

    // when
    host.emit("session.created", { sessionID: "ses_main" })

    // then
    const allDisabled = row.disabled.length === 3
    if (allDisabled) {
      expect(host.toasts).toHaveLength(0)
      expect(host.listenerCount()).toBe(0)
      cleanup()
      return
    }
    expect(host.toasts.some((toast) => toast.title === NATIVE_NUDGE_TOAST_TITLE)).toBe(row.nudged)
    expect(host.toasts.some((toast) => toast.title === LEGACY_TOAST_TITLE)).toBe(row.legacy)
    expect(host.toasts.some((toast) => toast.title === "OhMyOpenCode 5.1.121")).toBe(row.version)
    expect(fixture.legacyChecks()).toBe(row.legacy ? 1 : 0)
    cleanup()
  })

  test("#given an injected toast gate #when startup hooks fire #then every startup toast goes through it", () => {
    // given
    const host = createHost()
    const fixture = startupDeps({ legacy: true })
    const shown: ToastOptions[] = []
    const cleanup = registerTuiStartupHooks(host.context, undefined, {
      ...fixture.deps,
      toast: {
        show: (toast: ToastOptions) => {
          shown.push(toast)
        },
      },
    })

    // when
    host.emit("session.created", { sessionID: "ses_main" })

    // then
    expect(host.toasts).toHaveLength(0)
    expect(shown.map((toast) => toast.title)).toEqual([
      NATIVE_NUDGE_TOAST_TITLE,
      LEGACY_TOAST_TITLE,
      "OhMyOpenCode 5.1.121",
    ])
    cleanup()
  })

  test("#given one handler throws #when handled #then later handlers still run and the error is logged", () => {
    // given
    const logs: unknown[][] = []
    const host = createHost()
    const fixture = startupDeps({ legacy: true })
    const store: NudgeStateStore = {
      read: (): NudgeStateRead => {
        throw new Error("store read boom")
      },
      write: () => true,
      probeWritable: () => true,
    }
    const cleanup = registerTuiStartupHooks(host.context, undefined, {
      ...fixture.deps,
      nativeNudge: { ...fixture.deps.nativeNudge, store },
      log: (...args: unknown[]) => {
        logs.push(args)
      },
    })

    // when
    host.emit("session.created", { sessionID: "ses_main" })

    // then
    expect(titles(host.toasts)).toEqual([LEGACY_TOAST_TITLE, "OhMyOpenCode 5.1.121"])
    expect(logs).toHaveLength(1)
    cleanup()
  })
})
