import { describe, expect, test } from "bun:test"
import type { KeyEvent } from "@opentui/core"
import type { Context, Route, ToastOptions } from "@opencode/plugin/tui/context"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { createSideCloseCommand } from "./tui-side-close"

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

function ctrlC(eventType: "press" | "repeat" | "release" = "press"): KeyEvent {
  return unsafeTestValue<KeyEvent>({
    name: "c",
    eventType,
    ctrl: true,
    meta: false,
    shift: false,
    option: false,
    sequence: "\u0003",
    number: false,
    raw: "",
    source: "raw",
    preventDefault: () => undefined,
    stopPropagation: () => undefined,
  })
}

function createHost(
  options: { routeSessionID?: string; sideExtra?: Record<string, unknown>; parent?: SessionRow } = {},
) {
  const parent = options.parent ?? sessionRow(parentID)
  const side = sessionRow(sideID, {
    metadata: { omoV2SideParentID: parentID },
    ...options.sideExtra,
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
  const navigations: string[] = []
  const calls: string[] = []
  const interruptInputs: Array<{ sessionID: string }> = []
  const removeInputs: Array<{ sessionID: string }> = []
  const toasts: ToastOptions[] = []
  const session = {
    get: async ({ sessionID }: { sessionID: string }) => {
      const found = sessions.get(sessionID)
      if (!found) throw new Error("Missing session")
      return found
    },
    interrupt: async (input: { sessionID: string }) => {
      calls.push("interrupt")
      interruptInputs.push(input)
      return unsafeTestValue<Awaited<ReturnType<Context["client"]["session"]["interrupt"]>>>({})
    },
    remove: async (input: { sessionID: string }) => {
      calls.push("remove")
      removeInputs.push(input)
      sessions.delete(input.sessionID)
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
          calls.push("navigate")
          navigations.push(next.sessionID)
          route = next
          generation += 1
        },
      },
      toast: { show: (toast: ToastOptions) => toasts.push(toast) },
    },
  })
  const command = createSideCloseCommand(context, {
    isActive: () => active,
    routeGeneration: () => generation,
  })
  return {
    command,
    sessions,
    calls,
    interruptInputs,
    removeInputs,
    navigations,
    toasts,
    route: () => route,
    setRoute: (next: Route) => {
      route = next
      generation += 1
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
    setSessionInterrupt: (fn: typeof session.interrupt) => {
      session.interrupt = fn
    },
    setSessionRemove: (fn: typeof session.remove) => {
      session.remove = fn
    },
  }
}

describe("OpenCode 2 TUI side close command", () => {
  test("#when the command registers #then it binds Ctrl+C and /omo-side-close without claiming /btw", () => {
    // given
    const host = createHost()

    // then
    expect(host.command.id).toBe("omo.side.close")
    expect(host.command.bind).toBe("ctrl+c")
    expect(host.command.palette).toBe(true)
    expect(host.command.slash).toEqual({ name: "omo-side-close" })
  })

  test("#given an idle retained side #when /omo-side-close runs #then it interrupts, returns to the parent, and removes the side", async () => {
    // given
    const host = createHost()

    // when
    await host.command.run()

    // then
    expect(host.interruptInputs).toEqual([{ sessionID: sideID }])
    expect(host.navigations).toEqual([parentID])
    expect(host.removeInputs).toEqual([{ sessionID: sideID }])
    expect(host.calls).toEqual(["interrupt", "navigate", "remove"])
    expect(host.route()).toEqual({ type: "session", sessionID: parentID })
    expect(host.toasts).toEqual([])
  })

  test("#given an idle retained side with an empty prompt #when Ctrl+C arrives #then it closes the side", async () => {
    // given
    const host = createHost()

    // when
    const pending = host.command.run(undefined, ctrlC())

    // then
    expect(pending).not.toBe(false)
    await pending
    expect(host.interruptInputs).toEqual([{ sessionID: sideID }])
    expect(host.removeInputs).toEqual([{ sessionID: sideID }])
    expect(host.route()).toEqual({ type: "session", sessionID: parentID })
  })

  test("#given a non-side session #when Ctrl+C arrives #then it yields to the host without toasts", () => {
    // given
    const host = createHost({ routeSessionID: parentID })

    // when
    const result = host.command.run(undefined, ctrlC())

    // then
    expect(result).toBe(false)
    expect(host.calls).toEqual([])
    expect(host.toasts).toEqual([])
    expect(host.route()).toEqual({ type: "session", sessionID: parentID })
  })

  test("#given a non-side session #when /omo-side-close runs #then it warns without side effects", async () => {
    // given
    const host = createHost({ routeSessionID: parentID })

    // when
    await host.command.run()

    // then
    expect(host.calls).toEqual([])
    expect(host.toasts).toEqual([{ message: "This is not an OmO side session.", variant: "warning" }])
  })

  test.each([
    ["linked child", { parentID }],
    ["forked side", { fork: { sessionID: sideID, boundary: { type: "through", messageID: "msg_fork" } } }],
    ["archived side", { time: { created: 1, updated: 2, archived: 3 } }],
    ["invalid side marker", { metadata: { omoV2SideParentID: sideID } }],
  ])(
    "#given a session with %s #when Ctrl+C or slash close runs #then it is not closable",
    async (_label, sideExtra) => {
      // given
      const host = createHost({ sideExtra })

      // when
      const keyResult = host.command.run(undefined, ctrlC())
      await host.command.run()

      // then
      expect(keyResult).toBe(false)
      expect(host.calls).toEqual([])
      expect(host.toasts).toEqual([{ message: "This is not an OmO side session.", variant: "warning" }])
    },
  )

  test("#given a running retained side #when /omo-side-close runs #then it interrupts, returns to the parent, and removes the side", async () => {
    // given
    const host = createHost()
    host.setStatus("running")

    // when
    await host.command.run()

    // then
    expect(host.interruptInputs).toEqual([{ sessionID: sideID }])
    expect(host.navigations).toEqual([parentID])
    expect(host.removeInputs).toEqual([{ sessionID: sideID }])
    expect(host.calls).toEqual(["interrupt", "navigate", "remove"])
    expect(host.route()).toEqual({ type: "session", sessionID: parentID })
    expect(host.toasts).toEqual([])
  })

  test.each([
    [
      "pending inbox input",
      (host: ReturnType<typeof createHost>) => host.setInbox([{ id: "inbox" }]),
      "The side session has pending input. Clear it before closing.",
    ],
    [
      "pending permission",
      (host: ReturnType<typeof createHost>) => host.setPermissions([{ id: "permission" }]),
      "The side session is waiting for permission. Resolve it before closing.",
    ],
    [
      "pending form",
      (host: ReturnType<typeof createHost>) => host.setForms([{ id: "form" }]),
      "The side session is waiting for a form. Resolve it before closing.",
    ],
    [
      "modal dialog",
      (host: ReturnType<typeof createHost>) => host.setMode("modal"),
      "Close is unavailable while a dialog is open.",
    ],
    [
      "autocomplete mode",
      (host: ReturnType<typeof createHost>) => host.setMode("autocomplete"),
      "Close is unavailable while a dialog is open.",
    ],
    [
      "pending key sequence",
      (host: ReturnType<typeof createHost>) => host.setPending(["ctrl+x"]),
      "Close is unavailable while a key sequence is pending.",
    ],
  ])(
    "#given %s #when Ctrl+C and slash close run #then it blocks and yields Ctrl+C",
    async (_label, arrange, message) => {
      // given
      const host = createHost()
      arrange(host)

      // when
      const keyResult = host.command.run(undefined, ctrlC())
      await host.command.run()

      // then
      expect(keyResult).toBe(false)
      expect(host.calls).toEqual([])
      expect(host.toasts).toEqual([{ message, variant: "warning" }])
      expect(host.route()).toEqual({ type: "session", sessionID: sideID })
    },
  )

  test.each([
    [
      "modal",
      (host: ReturnType<typeof createHost>) => host.setMode("modal"),
      "Close is unavailable while a dialog is open.",
    ],
    [
      "pending inbox",
      (host: ReturnType<typeof createHost>) => host.setInbox([{ id: "inbox" }]),
      "The side session has pending input. Clear it before closing.",
    ],
  ])(
    "#given the side becomes %s while the parent read is pending #then close is dropped",
    async (_label, change, message) => {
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
      const pending = host.command.run()
      change(host)
      const parent = host.sessions.get(parentID)
      if (!parent) throw new Error("Missing parent fixture")
      loaded.resolve(parent)
      await pending

      // then
      expect(host.calls).toEqual([])
      expect(host.navigations).toEqual([])
      expect(host.toasts).toEqual([{ message, variant: "warning" }])
    },
  )

  test("#given route leaves and returns to the side while interrupt is pending #when close resumes #then it navigates to the parent before removing", async () => {
    // given
    const host = createHost()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    host.setSessionInterrupt(async () => {
      host.calls.push("interrupt")
      started.resolve()
      await release.promise
      return unsafeTestValue<Awaited<ReturnType<Context["client"]["session"]["interrupt"]>>>({})
    })

    // when
    const pending = host.command.run()
    await started.promise
    host.setRoute({ type: "session", sessionID: "ses_other" })
    host.setRoute({ type: "session", sessionID: sideID })
    release.resolve()
    await pending

    // then
    expect(host.calls).toEqual(["interrupt", "navigate", "remove"])
    expect(host.navigations).toEqual([parentID])
    expect(host.route()).toEqual({ type: "session", sessionID: parentID })
    expect(host.removeInputs).toEqual([{ sessionID: sideID }])
  })

  test("#given navigation changes while the parent read is pending #when the side returns #then the stale close is dropped", async () => {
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
    const pending = host.command.run()
    host.setRoute({ type: "session", sessionID: "ses_other" })
    host.setRoute({ type: "session", sessionID: sideID })
    const parent = host.sessions.get(parentID)
    if (!parent) throw new Error("Missing parent fixture")
    loaded.resolve(parent)
    await pending

    // then
    expect(host.calls).toEqual([])
    expect(host.toasts).toEqual([])
  })

  test("#given the plugin deactivates while the parent read is pending #then close is dropped and disabled", async () => {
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
    const enabled = host.command.enabled
    if (typeof enabled !== "function") throw new Error("Close command must have an enabled guard")

    // when
    const pending = host.command.run()
    host.setActive(false)
    const parent = host.sessions.get(parentID)
    if (!parent) throw new Error("Missing parent fixture")
    loaded.resolve(parent)
    await pending

    // then
    expect(enabled()).toBe(false)
    expect(host.calls).toEqual([])
    expect(host.toasts).toEqual([])
  })

  test.each([
    [
      "missing side",
      async ({ sessionID }: { sessionID: string }) => {
        if (sessionID === sideID) throw new Error("Missing session")
        return sessionRow(parentID)
      },
      "Could not load the side session.",
    ],
    [
      "side without retained marker on readback",
      async ({ sessionID }: { sessionID: string }) =>
        sessionID === sideID ? sessionRow(sideID, { metadata: { omoV2SideParentID: sideID } }) : sessionRow(parentID),
      "This is not an OmO side session.",
    ],
    [
      "missing parent",
      async ({ sessionID }: { sessionID: string }) => {
        if (sessionID === parentID) throw new Error("Missing session")
        return sessionRow(sideID, { metadata: { omoV2SideParentID: parentID } })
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
  ])("#given %s #when close runs #then it stays on the side and warns", async (_label, get, message) => {
    // given
    const host = createHost()
    host.setSessionGet(get)

    // when
    await host.command.run()

    // then
    expect(host.calls).toEqual([])
    expect(host.navigations).toEqual([])
    expect(host.toasts).toEqual([{ message, variant: "warning" }])
    expect(host.route()).toEqual({ type: "session", sessionID: sideID })
  })

  test("#given the interrupt fails #when close runs #then it still returns to the parent and removes the side", async () => {
    // given
    const host = createHost()
    host.setSessionInterrupt(async () => {
      host.calls.push("interrupt")
      throw new Error("Interrupt unavailable")
    })

    // when
    await host.command.run()

    // then
    expect(host.calls).toEqual(["interrupt", "navigate", "remove"])
    expect(host.navigations).toEqual([parentID])
    expect(host.removeInputs).toEqual([{ sessionID: sideID }])
    expect(host.toasts).toEqual([
      { message: "The side session could not be stopped. Closing it anyway.", variant: "warning" },
    ])
  })

  test("#given the delete fails #when close runs #then it stays on the parent and warns manually", async () => {
    // given
    const host = createHost()
    host.setSessionRemove(async (input) => {
      host.calls.push("remove")
      host.removeInputs.push(input)
      throw new Error("Delete unavailable")
    })

    // when
    await host.command.run()

    // then
    expect(host.navigations).toEqual([parentID])
    expect(host.route()).toEqual({ type: "session", sessionID: parentID })
    expect(host.toasts).toEqual([
      {
        message: "Unable to delete the side session. Delete the abandoned side session manually.",
        variant: "warning",
      },
    ])
  })

  test("#given navigation changes while the interrupt is pending #then close skips parent navigation and still removes the side", async () => {
    // given
    const host = createHost()
    const interrupted = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    host.setSessionInterrupt(async (input) => {
      host.interruptInputs.push(input)
      host.calls.push("interrupt")
      interrupted.resolve()
      await release.promise
      return unsafeTestValue<Awaited<ReturnType<Context["client"]["session"]["interrupt"]>>>({})
    })

    // when
    const pending = host.command.run()
    await interrupted.promise
    host.setRoute({ type: "session", sessionID: "ses_other" })
    release.resolve()
    await pending

    // then
    expect(host.navigations).toEqual([])
    expect(host.route()).toEqual({ type: "session", sessionID: "ses_other" })
    expect(host.removeInputs).toEqual([{ sessionID: sideID }])
    expect(host.toasts).toEqual([])
  })

  test("#given a close is already pending #when close is triggered again #then only one interrupt and remove run", async () => {
    // given
    const host = createHost()
    const interrupted = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    host.setSessionInterrupt(async (input) => {
      host.interruptInputs.push(input)
      host.calls.push("interrupt")
      interrupted.resolve()
      await release.promise
      return unsafeTestValue<Awaited<ReturnType<Context["client"]["session"]["interrupt"]>>>({})
    })

    // when
    const first = host.command.run(undefined, ctrlC())
    await interrupted.promise
    const secondKey = host.command.run(undefined, ctrlC())
    await host.command.run()
    release.resolve()
    await Promise.all([first, secondKey])

    // then
    expect(secondKey).toBeUndefined()
    expect(host.interruptInputs).toEqual([{ sessionID: sideID }])
    expect(host.removeInputs).toEqual([{ sessionID: sideID }])
    expect(host.navigations).toEqual([parentID])
    expect(host.toasts).toEqual([{ message: "The side session is already closing.", variant: "warning" }])
  })
})
