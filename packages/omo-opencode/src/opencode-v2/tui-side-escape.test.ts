import { describe, expect, test } from "bun:test"
import type { KeyEvent } from "@opentui/core"
import type { Context, Route, ToastOptions } from "@opencode/plugin/tui/context"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { createSideEscapeCommand } from "./tui-side-escape"

type SessionRow = Awaited<ReturnType<Context["client"]["session"]["get"]>>

const parentID = "ses_parent"
const sideID = "ses_side"

function sessionRow(id: string, extra: Record<string, unknown> = {}): SessionRow {
  return unsafeTestValue<SessionRow>({
    id,
    projectID: "project",
    location: { directory: "/project" },
    time: { created: 1, updated: 2 },
    ...extra,
  })
}

function escapeEvent(eventType: "press" | "repeat" | "release" = "press", name = "escape"): KeyEvent {
  return unsafeTestValue<KeyEvent>({
    name,
    eventType,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    sequence: "",
    number: false,
    raw: "",
    source: "raw",
    preventDefault: () => undefined,
    stopPropagation: () => undefined,
  })
}

function createHost(
  options: { routeSessionID?: string; sideMetadata?: Record<string, unknown>; parent?: SessionRow } = {},
) {
  const parent = options.parent ?? sessionRow(parentID)
  const side = sessionRow(sideID, {
    metadata: options.sideMetadata ?? { omoV2SideParentID: parentID },
  })
  const sessions = new Map<string, SessionRow>([
    [parentID, parent],
    [sideID, side],
  ])
  let route: Route = { type: "session", sessionID: options.routeSessionID ?? sideID }
  let generation = 0
  let mode = "base"
  let pendingKeys: string[] = []
  let status: "idle" | "running" = "idle"
  let inbox: unknown[] = []
  let permissions: unknown[] = []
  let forms: unknown[] = []
  let active = true
  let now = 0
  const navigations: string[] = []
  const toasts: ToastOptions[] = []
  const session = {
    get: async ({ sessionID }: { sessionID: string }) => {
      const found = sessions.get(sessionID)
      if (!found) throw new Error("Missing session")
      return found
    },
  }
  const context = unsafeTestValue<Context>({
    client: { session },
    data: {
      session: {
        get: (id: string) => sessions.get(id),
        status: () => status,
        pending: { list: () => inbox },
        permission: { list: () => permissions },
        form: { list: () => forms },
      },
    },
    keymap: {
      mode: { current: () => mode },
      pending: () => pendingKeys.map((key) => ({ key })),
    },
    ui: {
      router: {
        current: () => route,
        navigate: (next: Route) => {
          if (next.type !== "session") return
          navigations.push(next.sessionID)
          route = next
          generation += 1
        },
      },
      toast: { show: (toast: ToastOptions) => toasts.push(toast) },
    },
  })
  const { command, reset } = createSideEscapeCommand(context, {
    isActive: () => active,
    routeGeneration: () => generation,
    now: () => now,
  })
  return {
    command,
    reset,
    sessions,
    navigations,
    toasts,
    route: () => route,
    setRoute: (next: Route) => {
      route = next
      generation += 1
    },
    setNow: (value: number) => {
      now = value
    },
    setMode: (value: string) => {
      mode = value
    },
    setPending: (keys: string[]) => {
      pendingKeys = keys
    },
    setStatus: (value: "idle" | "running") => {
      status = value
    },
    setInbox: (value: unknown[]) => {
      inbox = value
    },
    setPermissions: (value: unknown[]) => {
      permissions = value
    },
    setForms: (value: unknown[]) => {
      forms = value
    },
    setActive: (value: boolean) => {
      active = value
    },
    setSessionGet: (fn: typeof session.get) => {
      session.get = fn
    },
  }
}

async function doubleEscape(host: ReturnType<typeof createHost>) {
  const first = host.command.run(undefined, escapeEvent())
  const second = host.command.run(undefined, escapeEvent())
  await second
  return first
}

describe("OpenCode 2 TUI side Escape return", () => {
  test("#given an idle retained side #when Escape is pressed twice within one second #then the second press returns to the parent", async () => {
    // given
    const host = createHost()

    // when
    const first = host.command.run(undefined, escapeEvent())
    host.setNow(1_000)
    const second = host.command.run(undefined, escapeEvent())

    // then
    expect(first).toBe(false)
    await second
    expect(host.navigations).toEqual([parentID])
    expect(host.route()).toEqual({ type: "session", sessionID: parentID })
  })

  test("#given the first Escape expired #when Escape is pressed again #then a fresh pair is required", async () => {
    // given
    const host = createHost()

    // when
    host.setNow(0)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setNow(1_001)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setNow(1_100)
    await host.command.run(undefined, escapeEvent())

    // then
    expect(host.navigations).toEqual([parentID])
  })

  test.each(["repeat", "release"] as const)(
    "#given a pending Escape #when a %s Escape event arrives #then the pair resets",
    async (eventType) => {
      // given
      const host = createHost()

      // when
      host.setNow(0)
      expect(host.command.run(undefined, escapeEvent())).toBe(false)
      host.setNow(500)
      expect(host.command.run(undefined, escapeEvent(eventType))).toBe(false)
      host.setNow(600)
      expect(host.command.run(undefined, escapeEvent())).toBe(false)
      host.setNow(700)
      await host.command.run(undefined, escapeEvent())

      // then
      expect(host.navigations).toEqual([parentID])
    },
  )

  test("#given a pending Escape #when a non-Escape event reaches the command #then the pair resets", async () => {
    // given
    const host = createHost()

    // when
    host.setNow(0)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setNow(200)
    expect(host.command.run(undefined, escapeEvent("press", "a"))).toBe(false)
    host.setNow(300)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)

    // then
    expect(host.navigations).toEqual([])
  })

  test("#given a modal dialog #when Escape is pressed #then the command yields and resets the pair", async () => {
    // given
    const host = createHost()

    // when
    host.setNow(0)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setMode("modal")
    host.setNow(100)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setMode("base")
    host.setNow(200)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setNow(300)
    await host.command.run(undefined, escapeEvent())

    // then
    expect(host.navigations).toEqual([parentID])
  })

  test.each(["autocomplete", "modal"])(
    "#given %s input mode #when Escape is pressed twice #then the host keeps the key and no return happens",
    async (mode) => {
      // given
      const host = createHost()
      host.setMode(mode)

      // when
      await doubleEscape(host)

      // then
      expect(host.navigations).toEqual([])
    },
  )

  test("#given a pending key sequence #when Escape is pressed #then the command yields and resets the pair", async () => {
    // given
    const host = createHost()

    // when
    host.setNow(0)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setPending(["ctrl+x"])
    host.setNow(100)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setPending([])
    host.setNow(200)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setNow(300)
    await host.command.run(undefined, escapeEvent())

    // then
    expect(host.navigations).toEqual([parentID])
  })

  test.each([
    ["running status", (host: ReturnType<typeof createHost>) => host.setStatus("running")],
    ["pending inbox input", (host: ReturnType<typeof createHost>) => host.setInbox([{ id: "inbox" }])],
    ["pending permission", (host: ReturnType<typeof createHost>) => host.setPermissions([{ id: "permission" }])],
    ["pending form", (host: ReturnType<typeof createHost>) => host.setForms([{ id: "form" }])],
  ])("#given a side with %s #when Escape is pressed twice #then it does not return", async (_label, arrange) => {
    // given
    const host = createHost()
    arrange(host)

    // when
    await doubleEscape(host)

    // then
    expect(host.navigations).toEqual([])
    expect(host.toasts).toEqual([])
  })

  test("#given a busy side becomes idle #when Escape is pressed twice #then it returns", async () => {
    // given
    const host = createHost()
    host.setStatus("running")

    // when
    await doubleEscape(host)
    expect(host.navigations).toEqual([])
    host.setStatus("idle")
    await doubleEscape(host)

    // then
    expect(host.navigations).toEqual([parentID])
  })

  test("#given a non-side session #when Escape is pressed twice #then it stays open without toasts", async () => {
    // given
    const host = createHost({ routeSessionID: parentID })

    // when
    await doubleEscape(host)

    // then
    expect(host.navigations).toEqual([])
    expect(host.toasts).toEqual([])
  })

  test("#given a side session without a usable parent marker #when Escape is pressed twice #then it stays open", async () => {
    // given
    const host = createHost({ sideMetadata: { omoV2SideParentID: sideID } })

    // when
    await doubleEscape(host)

    // then
    expect(host.navigations).toEqual([])
  })

  test("#given navigation between Escapes #when the original side returns #then the pair was reset", async () => {
    // given
    const host = createHost()

    // when
    host.setNow(0)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setRoute({ type: "session", sessionID: "ses_other" })
    host.setRoute({ type: "session", sessionID: sideID })
    host.setNow(100)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setNow(200)
    await host.command.run(undefined, escapeEvent())

    // then
    expect(host.navigations).toEqual([parentID])
  })

  test("#given the parent read is pending #when navigation changes before it resolves #then the stale return is dropped", async () => {
    // given
    const host = createHost()
    const loaded = Promise.withResolvers<SessionRow>()
    const originalGet = host.sessions.get.bind(host.sessions)
    host.setSessionGet(async ({ sessionID }) => {
      if (sessionID === parentID) return loaded.promise
      const found = originalGet(sessionID)
      if (!found) throw new Error("Missing session")
      return found
    })

    // when
    host.setNow(0)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setNow(100)
    const pending = host.command.run(undefined, escapeEvent())
    host.setRoute({ type: "session", sessionID: "ses_other" })
    host.setRoute({ type: "session", sessionID: sideID })
    const parent = host.sessions.get(parentID)
    if (!parent) throw new Error("Missing parent fixture")
    loaded.resolve(parent)
    await pending

    // then
    expect(host.navigations).toEqual([])
  })

  test.each(["modal", "busy"] as const)(
    "#given the side becomes %s while the parent read is pending #then the return is dropped",
    async (change) => {
      // given
      const host = createHost()
      const loaded = Promise.withResolvers<SessionRow>()
      const originalGet = host.sessions.get.bind(host.sessions)
      host.setSessionGet(async ({ sessionID }) => {
        if (sessionID === parentID) return loaded.promise
        const found = originalGet(sessionID)
        if (!found) throw new Error("Missing session")
        return found
      })

      // when
      host.setNow(0)
      expect(host.command.run(undefined, escapeEvent())).toBe(false)
      host.setNow(100)
      const pending = host.command.run(undefined, escapeEvent())
      if (change === "modal") host.setMode("modal")
      else host.setStatus("running")
      const parent = host.sessions.get(parentID)
      if (!parent) throw new Error("Missing parent fixture")
      loaded.resolve(parent)
      await pending

      // then
      expect(host.navigations).toEqual([])
    },
  )

  test.each([
    [
      "missing parent",
      async () => {
        throw new Error("Missing session")
      },
      "Could not load the original session.",
    ],
    [
      "moved parent",
      async ({ sessionID }: { sessionID: string }) =>
        sessionID === parentID
          ? sessionRow(parentID, { location: { directory: "/other" } })
          : sessionRow(sideID, { metadata: { omoV2SideParentID: parentID } }),
      "The original session is unavailable in this location.",
    ],
    [
      "parent became a side",
      async ({ sessionID }: { sessionID: string }) =>
        sessionID === parentID
          ? sessionRow(parentID, { metadata: { omoV2SideParentID: "ses_other" } })
          : sessionRow(sideID, { metadata: { omoV2SideParentID: parentID } }),
      "The original session is unavailable in this location.",
    ],
  ])("#given %s #when Escape is pressed twice #then it stays and warns", async (_label, get, message) => {
    // given
    const host = createHost()
    host.setSessionGet(get)

    // when
    await doubleEscape(host)

    // then
    expect(host.navigations).toEqual([])
    expect(host.toasts).toEqual([{ message, variant: "warning" }])
  })

  test("#given the plugin deactivated #when Escape is pressed twice #then it does not return", async () => {
    // given
    const host = createHost()
    host.setActive(false)
    const enabled = host.command.enabled
    if (typeof enabled !== "function") throw new Error("Escape command must have a reactive enabled guard")

    // when
    await doubleEscape(host)

    // then
    expect(host.navigations).toEqual([])
    expect(enabled()).toBe(false)
  })

  test("#given the reset callback ran #when Escape is pressed again #then a fresh pair is required", async () => {
    // given
    const host = createHost()

    // when
    host.setNow(0)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.reset()
    host.setNow(100)
    expect(host.command.run(undefined, escapeEvent())).toBe(false)
    host.setNow(200)
    await host.command.run(undefined, escapeEvent())

    // then
    expect(host.navigations).toEqual([parentID])
  })

  test("#given the command is enabled #when the route leaves the session view #then it is disabled", () => {
    // given
    const host = createHost()
    const enabled = host.command.enabled
    if (typeof enabled !== "function") throw new Error("Escape command must have a reactive enabled guard")

    // then
    expect(enabled()).toBe(true)
    host.setRoute({ type: "home" })
    expect(enabled()).toBe(false)
  })
})
