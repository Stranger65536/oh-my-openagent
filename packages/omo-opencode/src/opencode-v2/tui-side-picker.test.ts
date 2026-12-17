import { describe, expect, test } from "bun:test"
import type { KeyEvent } from "@opentui/core"
import type { Context, DialogSelectOptions, Route, ToastOptions } from "@opencode/plugin/tui/context"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { BTW_SIDE_METADATA_KEY } from "../features/btw-side/metadata"
import { createPickerInvocations } from "./tui-picker-invocation"
import { createSidePickerCommand } from "./tui-side-picker"

type SessionRow = Awaited<ReturnType<Context["client"]["session"]["get"]>>
type SessionListPage = { data: SessionRow[]; cursor: { next?: string | null } }
type SessionCreateInput = Parameters<Context["client"]["session"]["create"]>[0]
type SessionPromptInput = Parameters<Context["client"]["session"]["prompt"]>[0]

const parentID = "ses_parent"
const sideID = "ses_side"
const secondID = "ses_second"
const createdID = "ses_created"

function sessionRow(id: string, extra: Record<string, unknown> = {}): SessionRow {
  return unsafeTestValue<SessionRow>({
    id,
    projectID: "project",
    location: { directory: "/project" },
    time: { created: 1, updated: 2 },
    ...extra,
  })
}

function sideRow(id: string, extra: Record<string, unknown> = {}): SessionRow {
  return sessionRow(id, {
    title: `Side ${id}`,
    metadata: { omoV2SideParentID: parentID },
    time: { created: 2, updated: 3 },
    ...extra,
  })
}

function v1SideMetadata(parent = parentID, boundary = "msg_1"): Record<string, unknown> {
  return {
    [BTW_SIDE_METADATA_KEY]: { version: 1, parent_session_id: parent, boundary_message_id: boundary },
  }
}

function keyEvent(name: string): KeyEvent {
  return unsafeTestValue<KeyEvent>({
    name,
    eventType: "press",
    ctrl: true,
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
  options: {
    routeSessionID?: string
    parent?: SessionRow
    sides?: SessionRow[]
    sideCreator?: Parameters<typeof createSidePickerCommand>[4]
  } = {},
) {
  const parent = options.parent ?? sessionRow(parentID, { title: "Parent title", time: { created: 0, updated: 1 } })
  const sides = options.sides ?? [sideRow(sideID), sideRow(secondID, { time: { created: 3, updated: 4 } })]
  const sessions = new Map<string, SessionRow>([[parent.id, parent], ...sides.map((side) => [side.id, side] as const)])
  let route: Route = { type: "session", sessionID: options.routeSessionID ?? parentID }
  let generation = 0
  let mode = "base"
  let pendingKeys: string[] = []
  const activation = new AbortController()
  const navigations: string[] = []
  const toasts: ToastOptions[] = []
  const choices: Array<DialogSelectOptions<string>> = []
  const promptDialogs: Array<Parameters<Context["ui"]["dialog"]["prompt"]>[0]> = []
  const createInputs: Array<SessionCreateInput | undefined> = []
  const prompts: Array<SessionPromptInput> = []
  const removeInputs: Array<{ sessionID: string }> = []
  const onPickerOpenCalls: string[] = []
  let selectValue: string | undefined
  let promptValue: string | undefined = "new side question"
  const defaultList = async () => ({
    data: [...sessions.values()].filter((row) => row.id !== parent.id),
    cursor: {},
  })
  let listPages: (input: Parameters<Context["client"]["session"]["list"]>[0]) => Promise<SessionListPage> = defaultList
  let activeStatus:
    | Awaited<ReturnType<Context["client"]["session"]["active"]>>
    | (() => Promise<Awaited<ReturnType<Context["client"]["session"]["active"]>>>) = {}

  const session = {
    get: async ({ sessionID }: { sessionID: string }) => {
      const found = sessions.get(sessionID)
      if (!found) throw new Error("Missing session")
      return found
    },
    list: (input: Parameters<Context["client"]["session"]["list"]>[0]) => listPages(input),
    active: async () => (typeof activeStatus === "function" ? activeStatus() : activeStatus),
    create: async (input?: SessionCreateInput) => {
      createInputs.push(input)
      const created = sessionRow(createdID, {
        title: input?.title,
        location: input?.location ?? parent.location,
        agent: input?.agent,
        model: input?.model,
        permissions: input?.permissions,
        metadata: input?.metadata,
        time: { created: 10, updated: 10 },
      })
      sessions.set(createdID, created)
      return created
    },
    prompt: async (input: SessionPromptInput) => {
      prompts.push(input)
    },
    remove: async (input: { sessionID: string }) => {
      removeInputs.push(input)
      sessions.delete(input.sessionID)
    },
    context: async () => [],
  }

  const context = unsafeTestValue<Context>({
    client: { session },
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
      dialog: {
        select: async (selectOptions: DialogSelectOptions<string>) => {
          choices.push(selectOptions)
          return selectValue
        },
        prompt: async (promptOptions: Parameters<Context["ui"]["dialog"]["prompt"]>[0]) => {
          promptDialogs.push(promptOptions)
          return promptValue
        },
      },
      toast: { show: (toast: ToastOptions) => toasts.push(toast) },
    },
  })
  const beginPicker = createPickerInvocations(() => generation)
  const command = createSidePickerCommand(
    context,
    activation.signal,
    () => beginPicker("side"),
    () => onPickerOpenCalls.push("open"),
    options.sideCreator,
  )
  return {
    command,
    context,
    sessions,
    defaultList,
    choices,
    toasts,
    navigations,
    promptDialogs,
    createInputs,
    prompts,
    removeInputs,
    onPickerOpenCalls,
    route: () => route,
    generation: () => generation,
    setRoute: (next: Route) => {
      route = next
      generation += 1
    },
    setMode: (next: string) => {
      mode = next
    },
    setPending: (next: string[]) => {
      pendingKeys = next
    },
    setSelect: (value: string | undefined) => {
      selectValue = value
    },
    setPrompt: (value: string | undefined) => {
      promptValue = value
    },
    setList: (next: typeof listPages) => {
      listPages = next
    },
    setActiveStatus: (next: typeof activeStatus) => {
      activeStatus = next
    },
    setSessionGet: (next: typeof session.get) => {
      session.get = next
    },
    setSessionPrompt: (next: typeof session.prompt) => {
      session.prompt = next
    },
    abort: () => activation.abort(),
  }
}

function assertNoSideEffects(host: ReturnType<typeof createHost>, routeSessionID: string) {
  expect(host.navigations).toEqual([])
  expect(host.createInputs).toEqual([])
  expect(host.prompts).toEqual([])
  expect(host.route()).toEqual({ type: "session", sessionID: routeSessionID })
}

describe("OpenCode 2 retained side picker", () => {
  test("#when the command registers #then Ctrl slash aliases slash name and session-only enablement are preserved", () => {
    // given
    const host = createHost()

    // then
    expect(host.command.id).toBe("omo.sides")
    expect(host.command.palette).toBe(true)
    expect(host.command.bind).toBe("ctrl+/,ctrl+_,ctrl+7")
    expect(host.command.slash).toEqual({ name: "omo-sides" })
    const enabled = host.command.enabled
    if (typeof enabled !== "function") throw new Error("Picker must have an enabled guard")
    expect(enabled()).toBe(true)
    host.setRoute({ type: "home" })
    expect(enabled()).toBe(false)
  })

  test("#given a parent with retained sides #when the picker opens #then Main status described sides and New side are offered with the current destination selected", async () => {
    // given
    const host = createHost({
      sides: [
        sideRow(sideID, { title: "BTW · first question", time: { created: 2, updated: 3 } }),
        sideRow(secondID, { title: "Follow-up \n note", outcome: "succeeded", time: { created: 3, updated: 4 } }),
        sideRow("ses_failed", { title: "Failed side", outcome: "failed", time: { created: 4, updated: 5 } }),
        sideRow("ses_interrupted", {
          title: "Interrupted side",
          outcome: "interrupted",
          time: { created: 5, updated: 6 },
        }),
        sideRow("ses_linked", { parentID: parentID }),
        sideRow("ses_wrong_parent", { metadata: { omoV2SideParentID: "ses_other" } }),
        sideRow("ses_invalid_marker", { metadata: { omoV2SideParentID: { id: parentID } } }),
        sideRow("ses_archived", { time: { created: 6, updated: 7, archived: 8 } }),
        sideRow("ses_fork", { fork: { sessionID: sideID, boundary: { type: "through", messageID: "msg_fork" } } }),
        sideRow("ses_other_directory", { location: { directory: "/other" } }),
        sideRow("ses_other_project", { projectID: "other" }),
        sessionRow(parentID, { title: "Parent title", time: { created: 0, updated: 1 } }),
      ],
    })
    host.setActiveStatus({ [sideID]: { type: "running" } })
    host.setSelect(`session:${sideID}`)

    // when
    await host.command.run()

    // then
    expect(host.choices).toHaveLength(1)
    expect(host.choices[0]?.title).toBe("OmO side sessions")
    expect(host.choices[0]?.current).toBe(`session:${parentID}`)
    expect(host.choices[0]?.options).toEqual([
      {
        title: "Main · Parent title",
        value: `session:${parentID}`,
        description: parentID,
        category: "Main conversation",
      },
      {
        title: "OmO side #1 · first question",
        value: `session:${sideID}`,
        description: `Running · ${sideID}`,
        category: "Retained OmO side sessions",
      },
      {
        title: "OmO side #2 · Follow-up note",
        value: `session:${secondID}`,
        description: `Succeeded · ${secondID}`,
        category: "Retained OmO side sessions",
      },
      {
        title: "OmO side #3 · Failed side",
        value: "session:ses_failed",
        description: "Failed · ses_failed",
        category: "Retained OmO side sessions",
      },
      {
        title: "OmO side #4 · Interrupted side",
        value: "session:ses_interrupted",
        description: "Interrupted · ses_interrupted",
        category: "Retained OmO side sessions",
      },
      {
        title: "New OmO side",
        value: `new:${parentID}`,
        description: "Start another retained side conversation",
        category: "Actions",
      },
    ])
    expect(host.route()).toEqual({ type: "session", sessionID: sideID })
    expect(host.createInputs).toEqual([])
    expect(host.prompts).toEqual([])
  })

  test("#given a V1-only metadata retained side #when the picker opens #then it resolves the parent and lists retained siblings with the side selected", async () => {
    // given
    const v1Side = sideRow(sideID, { metadata: v1SideMetadata() })
    const host = createHost({
      routeSessionID: sideID,
      sides: [v1Side, sideRow(secondID, { time: { created: 3, updated: 4 } })],
    })
    host.setSelect(`session:${secondID}`)

    // when
    await host.command.run()

    // then
    expect(host.choices).toHaveLength(1)
    expect(host.choices[0]?.current).toBe(`session:${sideID}`)
    expect(host.choices[0]?.options.map((option) => option.value)).toEqual([
      `session:${parentID}`,
      `session:${sideID}`,
      `session:${secondID}`,
      `new:${parentID}`,
    ])
    expect(host.route()).toEqual({ type: "session", sessionID: secondID })
  })

  test("#given the picker is opened from a retained side #when Main is selected #then it navigates to the validated parent", async () => {
    // given
    const host = createHost({ routeSessionID: sideID })
    host.setSelect(`session:${parentID}`)

    // when
    await host.command.run()

    // then
    expect(host.choices[0]?.current).toBe(`session:${sideID}`)
    expect(host.route()).toEqual({ type: "session", sessionID: parentID })
    expect(host.toasts).toEqual([])
  })

  test.each(["archived", "moved", "became side", "missing"])(
    "#given the parent becomes %s while Main is read back #then navigation is refused",
    async (change) => {
      // given
      const host = createHost({ routeSessionID: sideID })
      const originalGet = host.context.client.session.get
      let reads = 0
      host.setSessionGet(async (input) => {
        if (input.sessionID !== parentID) return originalGet(input)
        reads += 1
        if (reads <= 1) return originalGet(input)
        if (change === "missing") throw new Error("Missing parent")
        if (change === "archived") return sessionRow(parentID, { time: { created: 0, updated: 1, archived: 2 } })
        if (change === "moved") return sessionRow(parentID, { location: { directory: "/other" } })
        return sessionRow(parentID, { metadata: { omoV2SideParentID: "ses_other" } })
      })
      host.setSelect(`session:${parentID}`)

      // when
      await host.command.run()

      // then
      expect(host.navigations).toEqual([])
      expect(host.route()).toEqual({ type: "session", sessionID: sideID })
      expect(host.toasts).toHaveLength(1)
      expect(host.toasts[0]?.variant).toBe("warning")
    },
  )

  test.each([
    "linked child",
    "fork",
    "archived",
    "invalid marker",
    "unusable parent",
    "moved parent",
    "missing parent",
  ])(
    "#given the current session is an unusable retained side candidate because of %s #then the picker warns without opening",
    async (scenario) => {
      // given
      const currentExtra: Record<string, unknown> = {}
      if (scenario === "linked child") currentExtra.parentID = parentID
      if (scenario === "fork")
        currentExtra.fork = { sessionID: sideID, boundary: { type: "through", messageID: "msg_fork" } }
      if (scenario === "archived") currentExtra.time = { created: 2, updated: 3, archived: 4 }
      if (scenario === "invalid marker") currentExtra.metadata = { omoV2SideParentID: sideID }
      const host = createHost({
        routeSessionID: sideID,
        sides: [sideRow(sideID, currentExtra)],
      })
      const originalGet = host.context.client.session.get
      if (scenario === "missing parent") {
        host.setSessionGet(async (input) => {
          if (input.sessionID === parentID) throw new Error("Missing parent")
          return originalGet(input)
        })
      } else if (scenario === "unusable parent" || scenario === "moved parent") {
        host.setSessionGet(async (input) => {
          if (input.sessionID !== parentID) return originalGet(input)
          return scenario === "unusable parent"
            ? sessionRow(parentID, { metadata: { omoV2SideParentID: "ses_other" } })
            : sessionRow(parentID, { location: { directory: "/other" } })
        })
      }

      // when
      await host.command.run()

      // then
      expect(host.choices).toEqual([])
      expect(host.toasts).toHaveLength(1)
      expect(host.toasts[0]?.variant).toBe("warning")
      assertNoSideEffects(host, sideID)
    },
  )

  test.each(["missing", "wrong id", "archived parent", "parent became side"])(
    "#given the original parent is %s #when the picker opens from it #then it warns without opening",
    async (scenario) => {
      // given
      const parent = sessionRow(
        parentID,
        scenario === "archived parent"
          ? { time: { created: 0, updated: 1, archived: 2 } }
          : scenario === "parent became side"
            ? { metadata: { omoV2SideParentID: "ses_other" } }
            : scenario === "wrong id"
              ? { id: "ses_wrong" }
              : {},
      )
      const host = createHost({ parent })
      const originalGet = host.context.client.session.get
      if (scenario === "missing") {
        host.setSessionGet(async () => {
          throw new Error("Missing session")
        })
      } else {
        host.setSessionGet(async (input) => {
          if (input.sessionID !== parentID) return originalGet(input)
          return parent
        })
      }

      // when
      await host.command.run()

      // then
      expect(host.choices).toEqual([])
      expect(host.toasts).toHaveLength(1)
      expect(host.toasts[0]?.variant).toBe("warning")
      assertNoSideEffects(host, parentID)
    },
  )

  test("#given the status lookup rejects #when the picker opens #then side status falls back to unavailable and selection still works", async () => {
    // given
    const host = createHost()
    host.setActiveStatus(async () => {
      throw new Error("Status unavailable")
    })
    host.setSelect(`session:${sideID}`)

    // when
    await host.command.run()

    // then
    expect(host.choices[0]?.options[1]?.description).toBe(`Status unavailable · ${sideID}`)
    expect(host.route()).toEqual({ type: "session", sessionID: sideID })
  })

  test.each(["parent", "side"] as const)(
    "#given the picker is opened from the %s #when New side is selected #then the shared flow prompts creates under the parent queues the question and navigates",
    async (origin) => {
      // given
      const host = createHost({ routeSessionID: origin === "side" ? sideID : parentID })
      host.setSelect(`new:${parentID}`)

      // when
      await host.command.run()

      // then
      expect(host.promptDialogs).toEqual([
        {
          title: "OmO side session",
          description: "Start a separate conversation without the original session's context.",
          placeholder: "Ask a question",
        },
      ])
      expect(host.createInputs).toHaveLength(1)
      expect(host.createInputs[0]).toEqual(
        expect.objectContaining({
          title: "OmO side session",
          location: { directory: "/project" },
          metadata: { omoV2SideParentID: parentID },
          permissions: [{ action: "subagent", resource: "*", effect: "deny" }],
        }),
      )
      expect(host.createInputs[0]).not.toHaveProperty("parentID")
      expect(host.prompts).toEqual([{ sessionID: createdID, text: "new side question", delivery: "queue" }])
      expect(host.route()).toEqual({ type: "session", sessionID: createdID })
    },
  )

  test("#given side prompt admission fails #when New side is selected #then the created side is removed and the parent stays current", async () => {
    // given
    const host = createHost()
    host.setSelect(`new:${parentID}`)
    host.setSessionPrompt(async (input) => {
      host.prompts.push(input)
      throw new Error("prompt admission failed")
    })

    // when
    await host.command.run()

    // then
    expect(host.createInputs).toHaveLength(1)
    expect(host.prompts).toEqual([{ sessionID: createdID, text: "new side question", delivery: "queue" }])
    expect(host.removeInputs).toEqual([{ sessionID: createdID }])
    expect(host.sessions.has(createdID)).toBe(false)
    expect(host.route()).toEqual({ type: "session", sessionID: parentID })
    expect(host.toasts).toEqual([
      { message: "Could not open the side session. Check the session list before retrying.", variant: "warning" },
    ])
  })

  test("#given the route changes after side creation #when the parent read returns #then the created side is removed", async () => {
    // given
    const host = createHost()
    host.setSelect(`new:${parentID}`)
    const originalGet = host.context.client.session.get
    host.setSessionGet(async (input) => {
      if (host.createInputs.length > 0 && input.sessionID === parentID) {
        host.setRoute({ type: "session", sessionID: "ses_other" })
      }
      return originalGet(input)
    })

    // when
    await host.command.run()

    // then
    expect(host.createInputs).toHaveLength(1)
    expect(host.removeInputs).toEqual([{ sessionID: createdID }])
    expect(host.sessions.has(createdID)).toBe(false)
    expect(host.navigations).toEqual([])
    expect(host.route()).toEqual({ type: "session", sessionID: "ses_other" })
  })

  test("#given the New side prompt is cancelled #when the picker runs again #then no side is created and the invocation lock was released", async () => {
    // given
    const host = createHost()
    host.setPrompt(undefined)
    host.setSelect(`new:${parentID}`)

    // when
    await host.command.run()
    host.setPrompt("second question")
    host.setSelect(`session:${sideID}`)
    await host.command.run()

    // then
    expect(host.createInputs).toEqual([])
    expect(host.prompts).toEqual([])
    expect(host.choices).toHaveLength(2)
    expect(host.route()).toEqual({ type: "session", sessionID: sideID })
  })

  test("#given the route changes while the New side prompt is open #then no side is created or navigated", async () => {
    // given
    const host = createHost()
    host.setSelect(`new:${parentID}`)
    const entered = Promise.withResolvers<void>()
    const confirmed = Promise.withResolvers<string | undefined>()
    host.context.ui.dialog.prompt = () => {
      entered.resolve()
      return confirmed.promise
    }

    // when
    const pending = host.command.run()
    await entered.promise
    host.setRoute({ type: "session", sessionID: "ses_other" })
    confirmed.resolve("late question")
    await pending

    // then
    expect(host.createInputs).toEqual([])
    expect(host.prompts).toEqual([])
    expect(host.navigations).toEqual([])
    expect(host.route()).toEqual({ type: "session", sessionID: "ses_other" })
  })

  test("#given no retained sides #when the picker opens #then Main the disabled empty row and New side are still offered", async () => {
    // given
    const host = createHost({ sides: [] })
    host.setList(async () => ({ data: [], cursor: {} }))
    host.setSelect(undefined)

    // when
    await host.command.run()

    // then
    expect(host.choices).toHaveLength(1)
    expect(host.choices[0]?.options).toEqual([
      expect.objectContaining({ title: "Main · Parent title", value: `session:${parentID}` }),
      expect.objectContaining({
        title: "No retained OmO side sessions yet",
        value: "empty",
        disabled: true,
      }),
      expect.objectContaining({ title: "New OmO side", value: `new:${parentID}` }),
    ])
    expect(host.toasts).toEqual([])
    assertNoSideEffects(host, parentID)
  })

  test.each([
    "unlisted",
    "marker",
    "linked",
    "archived",
    "fork",
    "directory",
    "project",
    "moved pair",
    "wrong id",
    "parent became side",
  ])("#given a side selection readback where the side is %s #then navigation is refused", async (change) => {
    // given
    const host = createHost()
    const originalGet = host.context.client.session.get
    host.setSessionGet(async (input) => {
      if (input.sessionID === parentID) {
        if (change === "parent became side")
          return sessionRow(parentID, { metadata: { omoV2SideParentID: "ses_other" } })
        if (change === "moved pair") return sessionRow(parentID, { location: { directory: "/other" } })
        return originalGet(input)
      }
      if (input.sessionID !== sideID) return originalGet(input)
      switch (change) {
        case "unlisted":
          return originalGet(input)
        case "marker":
          return sideRow(sideID, { metadata: { omoV2SideParentID: "ses_other" } })
        case "linked":
          return sideRow(sideID, { parentID })
        case "archived":
          return sideRow(sideID, { time: { created: 2, updated: 3, archived: 4 } })
        case "fork":
          return sideRow(sideID, { fork: { sessionID: sideID, boundary: { type: "through", messageID: "msg_fork" } } })
        case "directory":
          return sideRow(sideID, { location: { directory: "/other" } })
        case "project":
          return sideRow(sideID, { projectID: "other" })
        case "moved pair":
          return sideRow(sideID, { location: { directory: "/other" } })
        case "wrong id":
          return sideRow("ses_wrong")
        default:
          return originalGet(input)
      }
    })
    host.setSelect(change === "unlisted" ? "session:ses_unlisted" : `session:${sideID}`)

    // when
    await host.command.run()

    // then
    expect(host.navigations).toEqual([])
    expect(host.route()).toEqual({ type: "session", sessionID: parentID })
    expect(host.toasts).toHaveLength(1)
    expect(host.toasts[0]?.variant).toBe("warning")
  })

  test.each(["malformed", "unknown", "wrong new parent"])(
    "#given a %s picker value #then no navigation happens",
    async (scenario) => {
      // given
      const host = createHost()
      host.setSelect(
        scenario === "malformed" ? "session:" : scenario === "unknown" ? "session:ses_unknown" : "new:ses_other",
      )

      // when
      await host.command.run()

      // then
      expect(host.navigations).toEqual([])
      expect(host.createInputs).toEqual([])
      expect(host.route()).toEqual({ type: "session", sessionID: parentID })
    },
  )

  test("#given the key event arrives outside base mode #then the picker yields before resetting or opening", async () => {
    // given
    const host = createHost()
    host.setSelect(undefined)

    // when
    host.setMode("modal")
    expect(host.command.run(undefined, keyEvent("_"))).toBe(false)
    host.setMode("autocomplete")
    expect(host.command.run(undefined, keyEvent("_"))).toBe(false)
    host.setMode("base")
    await host.command.run(undefined, keyEvent("_"))

    // then
    expect(host.onPickerOpenCalls).toEqual(["open"])
    expect(host.choices).toHaveLength(1)
  })

  test("#given the picker is already pending #when invoked again #then the duplicate is dropped and the lock releases after completion", async () => {
    // given
    const host = createHost()
    const listed = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const originalList = host.defaultList
    let listings = 0
    host.setList(async (input) => {
      listings += 1
      listed.resolve()
      await release.promise
      return originalList(input)
    })
    host.setSelect(`session:${sideID}`)

    // when
    const first = host.command.run()
    await listed.promise
    const second = host.command.run()
    release.resolve()
    await Promise.all([first, second])

    // then
    expect(await second).toBeUndefined()
    expect(listings).toBe(1)
    expect(host.choices).toHaveLength(1)
    expect(host.route()).toEqual({ type: "session", sessionID: sideID })
  })

  test.each(["listing", "parent read", "select", "readback"])(
    "#given the route changes while %s is pending #then the stale picker work is dropped",
    async (phase) => {
      // given
      const host = createHost({ routeSessionID: phase === "parent read" ? sideID : parentID })
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const hold = async () => {
        entered.resolve()
        await release.promise
      }
      if (phase === "listing") {
        const list = host.defaultList
        host.setList(async (input) => {
          await hold()
          return list(input)
        })
      } else if (phase === "parent read") {
        const get = host.context.client.session.get
        host.setSessionGet(async (input) => {
          if (input.sessionID === parentID) await hold()
          return get(input)
        })
      } else if (phase === "select") {
        host.context.ui.dialog.select = async (options) => {
          host.choices.push(options)
          await hold()
          return `session:${sideID}`
        }
      } else {
        const get = host.context.client.session.get
        host.setSessionGet(async (input) => {
          if (input.sessionID === sideID) await hold()
          return get(input)
        })
        host.setSelect(`session:${sideID}`)
      }

      // when
      const pending = host.command.run()
      await entered.promise
      host.setRoute({ type: "session", sessionID: "ses_other" })
      host.setRoute({ type: "session", sessionID: parentID })
      release.resolve()
      await pending

      // then
      expect(host.route()).toEqual({ type: "session", sessionID: parentID })
      expect(host.navigations).toEqual([])
      expect(host.toasts).toEqual([])
      expect(host.choices).toHaveLength(phase === "listing" || phase === "parent read" ? 0 : 1)
    },
  )

  test.each(["listing", "readback"])(
    "#given the host becomes modal while %s is pending #then the picker does not present or navigate",
    async (phase) => {
      // given
      const host = createHost()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      if (phase === "listing") {
        const list = host.defaultList
        host.setList(async (input) => {
          entered.resolve()
          await release.promise
          return list(input)
        })
      } else {
        const get = host.context.client.session.get
        host.setSessionGet(async (input) => {
          if (input.sessionID === sideID) {
            entered.resolve()
            await release.promise
          }
          return get(input)
        })
        host.setSelect(`session:${sideID}`)
      }

      // when
      const pending = host.command.run()
      await entered.promise
      host.setMode("modal")
      release.resolve()
      await pending

      // then
      expect(host.choices).toHaveLength(phase === "listing" ? 0 : 1)
      expect(host.navigations).toEqual([])
      expect(host.toasts).toEqual([])
    },
  )

  test.each(["empty", "repeated cursor", "listing error"])(
    "#given the retained side listing fails with %s #then the picker closes without navigation",
    async (scenario) => {
      // given
      const host = createHost()
      let pages = 0
      host.setList(async () => {
        pages += 1
        if (scenario === "empty") return { data: [], cursor: {} }
        if (scenario === "repeated cursor") return { data: [sideRow(sideID)], cursor: { next: "repeat" } }
        throw new Error("Listing failed")
      })
      host.setSelect(undefined)

      // when
      await host.command.run()

      // then
      if (scenario === "empty") {
        expect(pages).toBe(1)
        expect(host.choices).toHaveLength(1)
        expect(host.toasts).toEqual([])
      } else {
        expect(pages).toBe(scenario === "repeated cursor" ? 2 : 1)
        expect(host.choices).toEqual([])
        expect(host.toasts).toEqual([{ message: "Could not load retained OmO side sessions.", variant: "warning" }])
      }
      assertNoSideEffects(host, parentID)
    },
  )

  test("#given the picker is aborted while loading #then pending work is dropped and the command is disabled", async () => {
    // given
    const host = createHost()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const list = host.defaultList
    host.setList(async (input) => {
      entered.resolve()
      await release.promise
      return list(input)
    })
    host.setSelect(`session:${sideID}`)

    // when
    const pending = host.command.run()
    await entered.promise
    host.abort()
    release.resolve()
    await pending

    // then
    expect(host.choices).toEqual([])
    expect(host.navigations).toEqual([])
    const enabled = host.command.enabled
    if (typeof enabled !== "function") throw new Error("Picker must have an enabled guard")
    expect(enabled()).toBe(false)
  })
})
