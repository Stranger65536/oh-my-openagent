import { describe, expect, test } from "bun:test"
import type { Context, Route } from "@opencode/plugin/tui/context"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { BTW_SIDE_METADATA_KEY } from "../features/btw-side/metadata"
import { createSideSessionCommands, isUsableSideParent, sideParentID } from "./tui-side-session"

type SessionRow = Awaited<ReturnType<Context["client"]["session"]["get"]>>
type SessionMessageInfo = Awaited<ReturnType<Context["client"]["session"]["context"]>>[number]
type SessionCreateInput = Parameters<Context["client"]["session"]["create"]>[0]

const parentID = "ses_parent"
const sideID = "ses_side"

function sessionRow(id: string, metadata?: Record<string, unknown>): SessionRow {
  return unsafeTestValue<SessionRow>({
    id,
    projectID: "project",
    location: { directory: "/project" },
    time: { created: 1, updated: 2 },
    ...(metadata === undefined ? {} : { metadata }),
  })
}

function v1SideMetadata(parent = parentID, boundary = "msg_3"): Record<string, unknown> {
  return {
    [BTW_SIDE_METADATA_KEY]: {
      version: 1,
      parent_session_id: parent,
      boundary_message_id: boundary,
    },
  }
}

function userMessage(id: string, created = 1): SessionMessageInfo {
  return unsafeTestValue<SessionMessageInfo>({ id, type: "user", time: { created }, text: `text ${id}` })
}

function assistantMessage(id: string, time: { created: number; completed?: number }): SessionMessageInfo {
  return unsafeTestValue<SessionMessageInfo>({
    id,
    type: "assistant",
    time,
    agent: "build",
    model: { providerID: "openai", id: "gpt-fixture" },
    content: [{ type: "text", text: "reply" }],
  })
}

function createHost(
  options: {
    context?: () => Promise<SessionMessageInfo[]>
    sideMetadata?: Record<string, unknown>
    routeSessionID?: string
  } = {},
) {
  const parent = sessionRow(parentID)
  const side = sessionRow(sideID, options.sideMetadata ?? { omoV2SideParentID: parentID })
  const sessions = new Map<string, SessionRow>([
    [parentID, parent],
    [sideID, side],
  ])
  let route: Route = { type: "session", sessionID: options.routeSessionID ?? parentID }
  const createInputs: Array<SessionCreateInput | undefined> = []
  const prompts: Array<Parameters<Context["client"]["session"]["prompt"]>[0]> = []
  const toasts: Array<Parameters<Context["ui"]["toast"]["show"]>[0]> = []
  const defaultMessages = [
    userMessage("msg_1", 1),
    assistantMessage("msg_2", { created: 2, completed: 3 }),
    userMessage("msg_3", 4),
  ]
  const session = {
    get: async ({ sessionID }: { sessionID: string }) => {
      const found = sessions.get(sessionID)
      if (!found) throw new Error("Missing session")
      return found
    },
    context: async ({ sessionID }: { sessionID: string }) =>
      sessionID === parentID && options.context ? options.context() : defaultMessages,
    create: async (input?: SessionCreateInput) => {
      createInputs.push(input)
      return unsafeTestValue<SessionRow>({
        ...side,
        ...(input?.metadata === undefined ? {} : { metadata: input.metadata }),
      })
    },
    prompt: async (input: Parameters<Context["client"]["session"]["prompt"]>[0]) => {
      prompts.push(input)
    },
  }
  const context = unsafeTestValue<Context>({
    options: {},
    location: { directory: "/project" },
    client: { session },
    data: { session: { get: (sessionID: string) => sessions.get(sessionID) } },
    ui: {
      router: {
        current: () => route,
        navigate: (next: Route) => {
          route = next
        },
      },
      dialog: { prompt: async () => "dialog question" },
      toast: {
        show: (toast: Parameters<Context["ui"]["toast"]["show"]>[0]) => {
          toasts.push(toast)
        },
      },
    },
  })
  const commands = createSideSessionCommands(
    context,
    () => true,
    () => 0,
  )
  const command = (id: string) => {
    const found = commands.find((candidate) => candidate.id === id)
    if (!found) throw new Error(`Missing command: ${id}`)
    return found
  }
  return {
    commands,
    command,
    createInputs,
    prompts,
    toasts,
    route: () => route,
    sessions,
  }
}

describe("OpenCode 2 TUI side session metadata", () => {
  test("#given parent context with a trailing user row #when /omo-side runs #then V1 and V2 side metadata are written", async () => {
    // given
    const host = createHost()

    // when
    await host.command("omo.side").run("question")

    // then
    expect(host.createInputs).toHaveLength(1)
    expect(host.createInputs[0]?.metadata).toEqual({
      omoV2SideParentID: parentID,
      omo_btw_side: {
        version: 1,
        parent_session_id: parentID,
        boundary_message_id: "msg_3",
      },
    })
    expect(host.prompts).toEqual([{ sessionID: sideID, text: "question", delivery: "queue" }])
    expect(host.route()).toEqual({ type: "session", sessionID: sideID })
  })

  test("#given a trailing unfinished assistant row #when /omo-side runs #then the last completed assistant row is the boundary", async () => {
    // given
    const host = createHost({
      context: async () => [
        userMessage("msg_1", 1),
        assistantMessage("msg_2", { created: 2, completed: 3 }),
        assistantMessage("msg_3", { created: 4 }),
      ],
    })

    // when
    await host.command("omo.side").run("question")

    // then
    expect(host.createInputs[0]?.metadata).toEqual({
      omoV2SideParentID: parentID,
      omo_btw_side: {
        version: 1,
        parent_session_id: parentID,
        boundary_message_id: "msg_2",
      },
    })
  })

  test.each([
    ["empty", async () => []],
    [
      "failing",
      async (): Promise<SessionMessageInfo[]> => {
        throw new Error("Context unavailable")
      },
    ],
  ])(
    "#given %s parent boundary context #when /omo-side runs #then only the V2 marker is written",
    async (_label, context) => {
      // given
      const host = createHost({ context })

      // when
      await host.command("omo.side").run("question")

      // then
      expect(host.createInputs).toHaveLength(1)
      expect(host.createInputs[0]?.metadata).toEqual({ omoV2SideParentID: parentID })
      expect(host.prompts).toHaveLength(1)
      expect(host.route()).toEqual({ type: "session", sessionID: sideID })
    },
  )

  test("#given a V1-only metadata side session #when /omo-side-back runs #then the parent session is opened", async () => {
    // given
    const host = createHost({
      sideMetadata: v1SideMetadata(),
      routeSessionID: sideID,
    })

    // when
    await host.command("omo.side.back").run()

    // then
    expect(host.route()).toEqual({ type: "session", sessionID: parentID })
    expect(host.toasts).toEqual([])
  })

  test("#when side commands register #then /omo-btw aliases omo-side without claiming stock /btw", () => {
    // given
    const host = createHost()

    // then
    expect(host.command("omo.side").slash).toEqual({
      name: "omo-side",
      aliases: ["omo-btw"],
      arguments: true,
    })
    const slashNames = host.commands.flatMap((command) =>
      command.slash ? [command.slash.name, ...(command.slash.aliases ?? [])] : [],
    )
    expect(slashNames).not.toContain("btw")
  })
})

describe("OpenCode 2 TUI side parent metadata validation", () => {
  test("#when sideParentID reads V1, V2, and combined metadata #then valid parent ids resolve", () => {
    expect(sideParentID(sessionRow(sideID, { omoV2SideParentID: parentID }))).toBe(parentID)
    expect(sideParentID(sessionRow(sideID, v1SideMetadata()))).toBe(parentID)
    expect(sideParentID(sessionRow(sideID, { omoV2SideParentID: parentID, ...v1SideMetadata() }))).toBe(parentID)
  })

  test.each([
    ["self V1 parent", { ...v1SideMetadata(sideID) }],
    ["non-session V1 parent", { ...v1SideMetadata("not_a_session") }],
    ["empty V1 boundary", { ...v1SideMetadata(parentID, "") }],
    [
      "invalid V1 version",
      { [BTW_SIDE_METADATA_KEY]: { version: 2, parent_session_id: parentID, boundary_message_id: "msg_1" } },
    ],
    ["conflicting V1 and V2 parents", { omoV2SideParentID: "ses_other", ...v1SideMetadata() }],
    ["invalid V2 marker with valid V1", { omoV2SideParentID: { id: parentID }, ...v1SideMetadata() }],
    ["non-session V2 parent", { omoV2SideParentID: "not_a_session" }],
    ["self V2 parent", { omoV2SideParentID: sideID }],
  ])("#when sideParentID reads %s #then it fails closed", (_label, metadata) => {
    expect(sideParentID(sessionRow(sideID, metadata))).toBeUndefined()
  })

  test("#when a parent session carries V1 or V2 side metadata #then it is not a usable side parent", () => {
    expect(isUsableSideParent(sessionRow(parentID), parentID)).toBe(true)
    expect(isUsableSideParent(sessionRow(parentID, { omoV2SideParentID: "ses_other" }), parentID)).toBe(false)
    expect(isUsableSideParent(sessionRow(parentID, v1SideMetadata("ses_other")), parentID)).toBe(false)
  })
})
