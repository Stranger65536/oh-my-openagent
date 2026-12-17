import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import {
  SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL,
  SIDE_PARENT_CONTEXT_MAX_BYTES,
  SIDE_PARENT_CONTEXT_MAX_MESSAGES,
  SIDE_PARENT_CONTEXT_OPEN_TAG,
  registerSideParentContext,
} from "./side-parent-context"
import { createToolHookTestHost } from "./tool-hook-test-host"

type StoredMessage = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
type StoredRecord = Record<string, StoredMessage[]>

const parentID = "ses_parent"
const sideID = "ses_side"

function sessionRecord(
  id: string,
  options: {
    created?: number
    updated?: number
    projectID?: string
    directory?: string
    workspaceID?: string
    parentID?: string
    metadata?: Record<string, unknown>
    fork?: unknown
    archived?: number
  } = {},
): SessionInfo {
  const created = options.created ?? 100
  return unsafeTestValue<SessionInfo>({
    id,
    projectID: options.projectID ?? "project-fixture",
    location: {
      directory: options.directory ?? "/repo",
      ...(options.workspaceID === undefined ? {} : { workspaceID: options.workspaceID }),
    },
    time: {
      created,
      updated: options.updated ?? created,
      ...(options.archived === undefined ? {} : { archived: options.archived }),
    },
    ...(options.parentID === undefined ? {} : { parentID: options.parentID }),
    ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
    ...(options.fork === undefined ? {} : { fork: options.fork }),
  })
}

function sideRecord(options: Parameters<typeof sessionRecord>[1] = {}): SessionInfo {
  return sessionRecord(sideID, {
    created: 500,
    metadata: { omoV2SideParentID: parentID },
    ...options,
  })
}

function v1Metadata(parentSessionID = parentID, boundaryMessageID = "msg_p1"): Record<string, unknown> {
  return {
    omo_btw_side: {
      version: 1,
      parent_session_id: parentSessionID,
      boundary_message_id: boundaryMessageID,
    },
  }
}

function storedUser(id: string, created: number, text: string): StoredMessage {
  return unsafeTestValue<StoredMessage>({ id, type: "user", time: { created }, text })
}

function storedAssistant(id: string, created: number, content: unknown): StoredMessage {
  return unsafeTestValue<StoredMessage>({
    id,
    type: "assistant",
    time: { created },
    agent: "build",
    content,
  })
}

function storedText(id: string, created: number, text: string): StoredMessage {
  return storedAssistant(id, created, [{ type: "text", text }])
}

function userMessage(id: string | undefined, text: string): SessionContext["messages"][number] {
  return unsafeTestValue({
    role: "user",
    ...(id === undefined ? {} : { id }),
    content: [{ type: "text", text }],
  })
}

function assistantMessage(id: string, text: string): SessionContext["messages"][number] {
  return unsafeTestValue({ role: "assistant", id, content: [{ type: "text", text }] })
}

function contextEvent(
  sessionID: string,
  messages: SessionContext["messages"] = [userMessage("msg_side_1", "SIDE_QUESTION")],
): SessionContext {
  return unsafeTestValue<SessionContext>({
    sessionID,
    agent: "build",
    model: { providerID: "openai", id: "gpt-5.4" },
    system: [],
    messages,
    options: {},
    tools: {},
  })
}

function messageText(message: SessionContext["messages"][number] | undefined): string {
  if (!message) return ""
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
}

function createEventHost(directory: string) {
  type Event = {
    id: string
    type: string
    location?: { directory: string; workspaceID?: string }
    data: { sessionID: string }
  }
  type Subscriber = {
    types: readonly string[]
    queue: Array<{ event: Event; delivered: PromiseWithResolvers<void> }>
    wake?: () => void
    closed: boolean
  }
  const subscribers = new Set<Subscriber>()
  const wake = (subscriber: Subscriber) => {
    const resolve = subscriber.wake
    subscriber.wake = undefined
    resolve?.()
  }
  return {
    subscribe({ types = [], signal }: { types?: readonly string[]; signal?: AbortSignal }) {
      const subscriber: Subscriber = { types, queue: [], closed: false }
      subscribers.add(subscriber)
      const abort = () => {
        subscriber.closed = true
        wake(subscriber)
      }
      if (signal?.aborted) subscriber.closed = true
      else signal?.addEventListener("abort", abort, { once: true })
      return (async function* () {
        try {
          while (!subscriber.closed) {
            if (subscriber.queue.length === 0) {
              await new Promise<void>((resolve) => {
                subscriber.wake = resolve
                if (subscriber.closed) resolve()
              })
            }
            while (subscriber.queue.length > 0 && !subscriber.closed) {
              const item = subscriber.queue.shift()
              if (!item) break
              yield item.event
              item.delivered.resolve()
            }
          }
        } finally {
          signal?.removeEventListener("abort", abort)
          subscribers.delete(subscriber)
        }
      })()
    },
    async emitAndWait(type: string, sessionID: string) {
      const deliveries: Promise<void>[] = []
      for (const subscriber of subscribers) {
        if (!subscriber.types.includes(type)) continue
        const delivered = Promise.withResolvers<void>()
        subscriber.queue.push({
          event: {
            id: `evt_${type}`,
            type,
            location: { directory, workspaceID: undefined },
            data: { sessionID },
          },
          delivered,
        })
        wake(subscriber)
        deliveries.push(delivered.promise)
      }
      if (deliveries.length === 0) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all(deliveries),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`waited 2s for ${type} event`)), 2_000)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    },
    subscriberCount: () => subscribers.size,
  }
}

function createHost(options: {
  sessions: SessionInfo[]
  history?: StoredRecord
  directory?: string
  workspaceID?: string
  failGet?: string[]
  failContext?: string[]
  getReturns?: Record<string, SessionInfo>
  readContext?: (sessionID: string) => Promise<StoredMessage[]>
}) {
  const directory = options.directory ?? "/repo"
  const sessions = new Map(options.sessions.map((session) => [session.id, session]))
  const history = options.history ?? {}
  const failGet = new Set(options.failGet ?? [])
  const failContext = new Set(options.failContext ?? [])
  const calls = { get: [] as string[], context: [] as string[] }
  const readContext: Plugin.Context["session"]["context"] = async (input) => {
    calls.context.push(String(input.sessionID))
    const sessionID = String(input.sessionID)
    if (options.readContext) return options.readContext(sessionID)
    if (failContext.has(sessionID)) throw new Error("parent context read failed")
    return history[sessionID] ?? []
  }
  const hooks = createSessionHookTestHost(readContext)
  const events = createEventHost(directory)
  const get: Plugin.Context["session"]["get"] = async (input) => {
    calls.get.push(String(input.sessionID))
    const sessionID = String(input.sessionID)
    if (failGet.has(sessionID)) throw new Error("session read failed")
    const found = options.getReturns?.[sessionID] ?? sessions.get(sessionID)
    if (!found) throw new Error("session not found")
    return found
  }
  const ctx = unsafeTestValue<Pick<Plugin.Context, "location" | "session" | "event">>({
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    session: { ...hooks.session, get },
    event: events,
  })
  return { ctx, hooks, events, calls, readContext }
}

function emptyModelContext() {
  return {
    agent: {
      async transform() {
        return { async dispose() {} }
      },
      async reload() {},
    },
    model: {
      async list() {
        return { data: [] }
      },
      async default() {
        return { data: undefined }
      },
    },
    mcp: createMcpTestHost().mcp,
  }
}

const originalEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
  OMO_PROFILE: process.env.OMO_PROFILE,
  OCX_PROFILE: process.env.OCX_PROFILE,
} as const

function isolateHome(root: string): () => void {
  const home = join(root, "home")
  mkdirSync(home, { recursive: true })
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.OPENCODE_CONFIG_DIR
  delete process.env.OMO_PROFILE
  delete process.env.OCX_PROFILE
  return () => {
    for (const name of Object.keys(originalEnv) as Array<keyof typeof originalEnv>) {
      const value = originalEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function serverFixture(
  options: {
    config?: unknown
    preview?: boolean
    workspaceID?: string
    sessions?: SessionInfo[]
    history?: StoredRecord
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-side-parent-context-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const restoreHome = isolateHome(root)
  onTestFinished(restoreHome)
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": options.config ?? {} }))
  const sessions = options.sessions ?? [sessionRecord(parentID, { created: 100, directory }), sideRecord({ directory })]
  const history = options.history ?? { [parentID]: [storedUser("msg_p1", 110, "PARENT_CONTEXT_MARKER")] }
  const host = createHost({
    sessions,
    history,
    directory,
    ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}),
  })
  const tools = createToolHookTestHost()
  const context = unsafeTestValue<Plugin.Context>({
    app: { version: "2.5.1" },
    options: options.preview === undefined ? {} : { experimentalV2: options.preview },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: { ...host.hooks.session, get: host.ctx.session.get },
    event: host.events,
    ...emptyModelContext(),
  })
  return { root, directory, host, context }
}

describe("OpenCode 2 preview side parent context", () => {
  test("#given a side session with parent history #when context runs #then bounded read-only parent context precedes the side request without mutation", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sideRecord({ created: 500 })
    const parentMessages = [
      storedUser("msg_p1", 110, "PARENT_FIRST_QUESTION"),
      storedText("msg_p2", 120, "PARENT_FIRST_ANSWER"),
      storedUser("msg_p3", 200, "PARENT_SECOND_QUESTION"),
      storedText("msg_p4", 210, "PARENT_SECOND_ANSWER"),
      storedUser("msg_p5", 700, "LATER_PARENT_QUESTION"),
      storedText("msg_p6", 710, "LATER_PARENT_ANSWER"),
    ]
    const parentSnapshot = structuredClone(parentMessages)
    const host = createHost({ sessions: [parent, side], history: { [parentID]: parentMessages } })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const sidePrompt = userMessage("msg_side_1", "SIDE_QUESTION")
    const sidePromptSnapshot = structuredClone(sidePrompt)
    const event = contextEvent(sideID, [sidePrompt])

    // when
    await host.hooks.dispatch("context", event)

    // then
    expect(event.messages).toHaveLength(2)
    const injected = event.messages[0]
    expect(injected?.role).toBe("user")
    expect(injected && "id" in injected ? injected.id : undefined).toBeUndefined()
    const background = messageText(injected)
    expect(background).toContain(SIDE_PARENT_CONTEXT_OPEN_TAG)
    expect(background).toContain(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL)
    expect(background).toContain("PARENT_FIRST_QUESTION")
    expect(background).toContain("PARENT_FIRST_ANSWER")
    expect(background).toContain("PARENT_SECOND_QUESTION")
    expect(background).toContain("PARENT_SECOND_ANSWER")
    expect(background).not.toContain("LATER_PARENT_QUESTION")
    expect(background).not.toContain("LATER_PARENT_ANSWER")
    expect(background.split(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL).length - 1).toBe(1)
    expect(event.messages[1]).toBe(sidePrompt)
    expect(sidePrompt).toEqual(sidePromptSnapshot)
    expect(messageText(event.messages[1])).not.toContain(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL)
    expect(parentMessages).toEqual(parentSnapshot)
    expect(host.calls.get).toEqual([sideID, parentID])
    expect(host.calls.context).toEqual([parentID])

    // when: an ordinary parent request runs
    const parentPrompt = userMessage("msg_parent_live", "PARENT_REQUEST")
    const parentEvent = contextEvent(parentID, [parentPrompt])
    await host.hooks.dispatch("context", parentEvent)

    // then: parent requests stay unchanged and never load side context
    expect(parentEvent.messages).toEqual([parentPrompt])
    expect(host.calls.context).toEqual([parentID])
  })

  test("#given a later side turn with new parent turns #when context runs again #then parent context is injected once at the boundary without later parent turns", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sideRecord({ created: 500 })
    const parentMessages = [
      storedUser("msg_p1", 110, "PARENT_STABLE_QUESTION"),
      storedText("msg_p2", 120, "PARENT_STABLE_ANSWER"),
    ]
    const host = createHost({ sessions: [parent, side], history: { [parentID]: parentMessages } })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const firstTurn = contextEvent(sideID, [userMessage("msg_side_1", "FIRST_SIDE_QUESTION")])
    await host.hooks.dispatch("context", firstTurn)
    expect(firstTurn.messages).toHaveLength(2)
    parentMessages.push(
      storedUser("msg_p3", 900, "PARENT_AFTER_SIDE_QUESTION"),
      storedText("msg_p4", 910, "PARENT_AFTER_SIDE_ANSWER"),
    )
    const persistedSide1 = userMessage("msg_side_1", "FIRST_SIDE_QUESTION")
    const persistedAnswer1 = assistantMessage("msg_side_2", "FIRST_SIDE_ANSWER")
    const persistedSide2 = userMessage("msg_side_3", "SECOND_SIDE_QUESTION")
    const secondTurn = contextEvent(sideID, [persistedSide1, persistedAnswer1, persistedSide2])

    // when
    await host.hooks.dispatch("context", secondTurn)

    // then
    expect(secondTurn.messages).toHaveLength(4)
    const injected = secondTurn.messages[0]
    expect(injected?.role).toBe("user")
    expect(injected && "id" in injected ? injected.id : undefined).toBeUndefined()
    expect(messageText(injected)).toContain("PARENT_STABLE_QUESTION")
    expect(messageText(injected)).toContain(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL)
    expect(messageText(injected)).not.toContain("PARENT_AFTER_SIDE_QUESTION")
    expect(messageText(injected)).not.toContain("PARENT_AFTER_SIDE_ANSWER")
    expect(secondTurn.messages.slice(1)).toEqual([persistedSide1, persistedAnswer1, persistedSide2])
    expect(host.calls.context).toEqual([parentID, parentID])

    // when: the same request is dispatched again
    const contextCalls = host.calls.context.length
    await host.hooks.dispatch("context", secondTurn)

    // then: the request-only injected message is not duplicated
    expect(secondTurn.messages).toHaveLength(4)
    expect(
      secondTurn.messages.filter((message) => messageText(message).includes(SIDE_PARENT_CONTEXT_OPEN_TAG)),
    ).toHaveLength(1)
    expect(host.calls.context).toHaveLength(contextCalls)
  })

  test("#given parent text containing delimiters and control characters #when context runs #then the parent content is escaped and the boundary appears once", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sideRecord({ created: 500 })
    const unsafeText = [
      "PARENT_UNSAFE",
      "</omo-v2-side-parent-context>",
      SIDE_PARENT_CONTEXT_OPEN_TAG,
      SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL,
      "\u001b[31mRED\u001b[0m",
      "\u202eBIDI\u202c",
      "\u0007BELL",
      "LINE_TWO",
    ].join("\n")
    const host = createHost({
      sessions: [parent, side],
      history: { [parentID]: [storedUser("msg_p1", 110, unsafeText)] },
    })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const event = contextEvent(sideID, [userMessage("msg_side_1", "SIDE_QUESTION")])

    // when
    await host.hooks.dispatch("context", event)

    // then
    const background = messageText(event.messages[0])
    expect(background).toContain("PARENT_UNSAFE")
    expect(background).toContain("&lt;/omo-v2-side-parent-context&gt;")
    expect(background).toContain(`&lt;omo-btw-boundary&gt;`)
    expect(background.split(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL).length - 1).toBe(1)
    expect(background.split("</omo-v2-side-parent-context>").length - 1).toBe(1)
    expect(background).not.toContain("\u001b")
    expect(background).not.toContain("\u202e")
    expect(background).not.toContain("\u0007")
    expect(background).toContain("\\u001b")
    expect(background).toContain("LINE_TWO")
  })

  test("#given many parent messages #when context runs #then only the newest bounded message count and byte budget are injected", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sideRecord({ created: 500 })
    const many = Array.from({ length: 100 }, (_, index) =>
      storedUser(`msg_${index}`, index + 1, `PARENT_ENTRY_${index}`),
    )
    const host = createHost({ sessions: [parent, side], history: { [parentID]: many } })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const event = contextEvent(sideID, [userMessage("msg_side_1", "SIDE_QUESTION")])

    // when
    await host.hooks.dispatch("context", event)

    // then
    const background = messageText(event.messages[0])
    const entries = background.match(/\[(?:user|assistant)\]\n/g) ?? []
    expect(entries.length).toBe(SIDE_PARENT_CONTEXT_MAX_MESSAGES)
    expect(background).toContain("PARENT_ENTRY_36")
    expect(background).toContain("PARENT_ENTRY_99")
    expect(background).not.toContain("PARENT_ENTRY_35\n")
  })

  test("#given one oversized parent message #when context runs #then the injected background stays within the byte budget and keeps the newest tail", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sideRecord({ created: 500 })
    const host = createHost({
      sessions: [parent, side],
      history: {
        [parentID]: [storedUser("msg_huge", 110, `${"x".repeat(SIDE_PARENT_CONTEXT_MAX_BYTES * 2)}TAIL_MARKER`)],
      },
    })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const event = contextEvent(sideID, [userMessage("msg_side_1", "SIDE_QUESTION")])

    // when
    await host.hooks.dispatch("context", event)

    // then
    const background = messageText(event.messages[0])
    expect(new TextEncoder().encode(background).byteLength).toBeLessThanOrEqual(SIDE_PARENT_CONTEXT_MAX_BYTES)
    expect(background).toContain("TAIL_MARKER")
    expect(background).toContain("[Earlier parent message content truncated]")
  })

  test("#given mixed stored parent message kinds #when context runs #then readable text is included and raw tool output is omitted", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sideRecord({ created: 500 })
    const stored = [
      storedUser("msg_1", 110, "PARENT_USER_TEXT"),
      storedAssistant("msg_2", 120, [
        { type: "text", text: "PARENT_ASSISTANT_TEXT" },
        {
          type: "tool",
          id: "call_1",
          name: "read",
          state: {
            status: "completed",
            input: {},
            content: [{ type: "text", text: "TOOL_SECRET_IGNORED" }],
          },
        },
      ]),
      unsafeTestValue<StoredMessage>({
        id: "msg_3",
        type: "synthetic",
        time: { created: 130 },
        text: "PARENT_SYNTHETIC_TEXT",
      }),
      unsafeTestValue<StoredMessage>({
        id: "msg_4",
        type: "shell",
        time: { created: 140 },
        shellID: "sh_1",
        command: "echo PARENT_SHELL_COMMAND",
        status: "exited",
        output: { output: "PARENT_SHELL_OUTPUT", cursor: 0, size: 0, truncated: false },
      }),
      unsafeTestValue<StoredMessage>({
        id: "msg_5",
        type: "compaction",
        time: { created: 150 },
        status: "completed",
        reason: "auto",
        summary: "PARENT_COMPACTION_SUMMARY",
      }),
      unsafeTestValue<StoredMessage>({ id: "msg_6", type: "idle", time: { created: 160 }, outcome: "succeeded" }),
    ]
    const host = createHost({ sessions: [parent, side], history: { [parentID]: stored } })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const event = contextEvent(sideID, [userMessage("msg_side_1", "SIDE_QUESTION")])

    // when
    await host.hooks.dispatch("context", event)

    // then
    const background = messageText(event.messages[0])
    expect(background).toContain("PARENT_USER_TEXT")
    expect(background).toContain("PARENT_ASSISTANT_TEXT")
    expect(background).toContain("PARENT_SYNTHETIC_TEXT")
    expect(background).toContain("PARENT_SHELL_OUTPUT")
    expect(background).toContain("PARENT_COMPACTION_SUMMARY")
    expect(background).not.toContain("TOOL_SECRET_IGNORED")
  })

  test("#given a request-only injected marker or a human prompt quoting the delimiter #when context runs #then only the request-only marker suppresses injection", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sideRecord({ created: 500 })
    const host = createHost({
      sessions: [parent, side],
      history: { [parentID]: [storedUser("msg_p1", 110, "PARENT_CONTEXT_MARKER")] },
    })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const humanQuoted = userMessage(
      "msg_side_1",
      `Explain ${SIDE_PARENT_CONTEXT_OPEN_TAG} ${SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL}`,
    )
    const quotedEvent = contextEvent(sideID, [humanQuoted])

    // when: the human prompt quotes the delimiter but has a stored message id
    await host.hooks.dispatch("context", quotedEvent)

    // then: parent context is still injected before the human prompt
    expect(quotedEvent.messages).toHaveLength(2)
    expect(quotedEvent.messages[1]).toBe(humanQuoted)
    expect(messageText(quotedEvent.messages[0])).toContain("PARENT_CONTEXT_MARKER")

    // when: a request-only message already carries the open marker
    const requestOnly = userMessage(undefined, `${SIDE_PARENT_CONTEXT_OPEN_TAG}\nPARENT_CONTEXT_MARKER`)
    const nextHuman = userMessage("msg_side_2", "NEXT_SIDE_QUESTION")
    const duplicateEvent = contextEvent(sideID, [requestOnly, nextHuman])
    const contextCalls = host.calls.context.length
    await host.hooks.dispatch("context", duplicateEvent)

    // then: injection is skipped without rereading parent context
    expect(duplicateEvent.messages).toEqual([requestOnly, nextHuman])
    expect(host.calls.context).toHaveLength(contextCalls)
  })

  test("#given empty or assistant-only requests #when context runs #then no parent lookup or injection happens", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sideRecord({ created: 500 })
    const host = createHost({
      sessions: [parent, side],
      history: { [parentID]: [storedUser("msg_p1", 110, "PARENT_CONTEXT_MARKER")] },
    })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())

    // when
    const empty = contextEvent(sideID, [])
    const assistantOnly = contextEvent(sideID, [assistantMessage("msg_side_answer", "ONLY_ASSISTANT")])
    await host.hooks.dispatch("context", empty)
    await host.hooks.dispatch("context", assistantOnly)

    // then
    expect(empty.messages).toEqual([])
    expect(assistantOnly.messages).toHaveLength(1)
    expect(messageText(assistantOnly.messages[0])).toBe("ONLY_ASSISTANT")
    expect(host.calls.get).toEqual([])
    expect(host.calls.context).toEqual([])
  })

  const skipCases: Array<{
    label: string
    sessions: SessionInfo[]
    history?: StoredRecord
    failGet?: string[]
    failContext?: string[]
    getReturns?: Record<string, SessionInfo>
    eventSessionID?: string
    expectContextCalls?: number
  }> = [
    {
      label: "an ordinary session without side metadata",
      sessions: [sessionRecord(parentID, { created: 100 }), sessionRecord(sideID, { created: 500 })],
      expectContextCalls: 0,
    },
    {
      label: "invalid non-string side metadata",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, { created: 500, metadata: { omoV2SideParentID: { id: parentID } } }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a side marker pointing at itself",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, { created: 500, metadata: { omoV2SideParentID: sideID } }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a linked child session with side metadata",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, {
          created: 500,
          parentID,
          metadata: { omoV2SideParentID: parentID },
        }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a forked side session",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, {
          created: 500,
          metadata: { omoV2SideParentID: parentID },
          fork: { sessionID: sideID, boundary: { type: "through", messageID: "msg_p1" } },
        }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "an archived side session",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, { created: 500, archived: 600, metadata: { omoV2SideParentID: parentID } }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a missing parent session",
      sessions: [sideRecord({ created: 500 })],
      expectContextCalls: 0,
    },
    {
      label: "a parent session that is itself a side session",
      sessions: [
        sessionRecord(parentID, { created: 100, metadata: { omoV2SideParentID: "ses_other" } }),
        sideRecord({ created: 500 }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a foreign parent directory",
      sessions: [sessionRecord(parentID, { created: 100, directory: "/elsewhere" }), sideRecord({ created: 500 })],
      expectContextCalls: 0,
    },
    {
      label: "a foreign parent project",
      sessions: [sessionRecord(parentID, { created: 100, projectID: "other" }), sideRecord({ created: 500 })],
      expectContextCalls: 0,
    },
    {
      label: "a foreign parent workspace",
      sessions: [
        sessionRecord(parentID, { created: 100, workspaceID: "wrk_parent" }),
        sideRecord({ created: 500, workspaceID: "wrk_side" }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "an archived parent session",
      sessions: [sessionRecord(parentID, { created: 100, archived: 120 }), sideRecord({ created: 500 })],
      expectContextCalls: 0,
    },
    {
      label: "a parent created after the side session",
      sessions: [sessionRecord(parentID, { created: 600 }), sideRecord({ created: 500 })],
      expectContextCalls: 0,
    },
    {
      label: "a side session with an invalid creation time",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        unsafeTestValue<SessionInfo>({
          ...sideRecord(),
          time: { updated: 500 },
        }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a boundary with no parent messages before side creation",
      sessions: [sessionRecord(parentID, { created: 100 }), sideRecord({ created: 500 })],
      history: { [parentID]: [storedUser("msg_later", 700, "LATER_PARENT_MARKER")] },
      expectContextCalls: 1,
    },
    {
      label: "a parent context read error",
      sessions: [sessionRecord(parentID, { created: 100 }), sideRecord({ created: 500 })],
      failContext: [parentID],
      expectContextCalls: 1,
    },
    {
      label: "a parent session read error",
      sessions: [sessionRecord(parentID, { created: 100 }), sideRecord({ created: 500 })],
      failGet: [parentID],
      expectContextCalls: 0,
    },
    {
      label: "a side session read error",
      sessions: [sessionRecord(parentID, { created: 100 }), sideRecord({ created: 500 })],
      failGet: [sideID],
      expectContextCalls: 0,
    },
    {
      label: "a mismatched returned session id",
      sessions: [sessionRecord(parentID, { created: 100 }), sideRecord({ created: 500 })],
      getReturns: {
        [sideID]: sessionRecord("ses_other", { created: 500, metadata: { omoV2SideParentID: parentID } }),
      },
      expectContextCalls: 0,
    },
    {
      label: "a V1 side marker with a non-session parent id",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, { created: 500, metadata: v1Metadata("not_a_session", "msg_p1") }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a V1 side marker with a missing boundary message id",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, {
          created: 500,
          metadata: { omo_btw_side: { version: 1, parent_session_id: parentID } },
        }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a V1 side marker with an unsupported version",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, {
          created: 500,
          metadata: {
            omo_btw_side: { version: 2, parent_session_id: parentID, boundary_message_id: "msg_p1" },
          },
        }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a V1 side marker pointing at itself",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, { created: 500, metadata: v1Metadata(sideID, "msg_p1") }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a V1 side session with conflicting V2 parent metadata",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, {
          created: 500,
          metadata: { ...v1Metadata(parentID, "msg_p1"), omoV2SideParentID: "ses_other" },
        }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "invalid V1 side metadata paired with valid V2 metadata",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, {
          created: 500,
          metadata: {
            omoV2SideParentID: parentID,
            omo_btw_side: { version: 1, parent_session_id: parentID, boundary_message_id: "" },
          },
        }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a V1 side session with a linked child parentID",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, { created: 500, parentID, metadata: v1Metadata() }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a V1 side session forked from a parent",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, {
          created: 500,
          metadata: v1Metadata(),
          fork: { sessionID: sideID, boundary: { type: "through", messageID: "msg_p1" } },
        }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "an archived V1 side session",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, { created: 500, archived: 600, metadata: v1Metadata() }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "an archived V1 parent session",
      sessions: [
        sessionRecord(parentID, { created: 100, archived: 120 }),
        sessionRecord(sideID, { created: 500, metadata: v1Metadata() }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a missing V1 parent session",
      sessions: [sessionRecord(sideID, { created: 500, metadata: v1Metadata() })],
      expectContextCalls: 0,
    },
    {
      label: "a V1 parent session in a foreign directory",
      sessions: [
        sessionRecord(parentID, { created: 100, directory: "/elsewhere" }),
        sessionRecord(sideID, { created: 500, metadata: v1Metadata() }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a V1 parent session in a foreign workspace",
      sessions: [
        sessionRecord(parentID, { created: 100, workspaceID: "wrk_parent" }),
        sessionRecord(sideID, { created: 500, workspaceID: "wrk_side", metadata: v1Metadata() }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a parent session that is itself a V1 side session",
      sessions: [
        sessionRecord(parentID, { created: 100, metadata: v1Metadata("ses_other", "msg_x") }),
        sessionRecord(sideID, { created: 500, metadata: v1Metadata() }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a V1 parent created after the side session",
      sessions: [
        sessionRecord(parentID, { created: 600 }),
        sessionRecord(sideID, { created: 500, metadata: v1Metadata() }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a V1 side session with an invalid creation time",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        unsafeTestValue<SessionInfo>({
          ...sessionRecord(sideID, { created: 500, metadata: v1Metadata() }),
          time: { updated: 500 },
        }),
      ],
      expectContextCalls: 0,
    },
    {
      label: "a V1 boundary message id missing from the parent context",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, { created: 500, metadata: v1Metadata(parentID, "msg_missing") }),
      ],
      expectContextCalls: 1,
    },
    {
      label: "a V1 parent context read error",
      sessions: [
        sessionRecord(parentID, { created: 100 }),
        sessionRecord(sideID, { created: 500, metadata: v1Metadata() }),
      ],
      failContext: [parentID],
      expectContextCalls: 1,
    },
  ]

  test.each(skipCases)("skips $label without mutating the request", async (skipCase) => {
    // given
    const baseHistory = skipCase.history ?? { [parentID]: [storedUser("msg_p1", 110, "PARENT_CONTEXT_MARKER")] }
    const host = createHost({
      sessions: skipCase.sessions,
      history: baseHistory,
      ...(skipCase.failGet ? { failGet: skipCase.failGet } : {}),
      ...(skipCase.failContext ? { failContext: skipCase.failContext } : {}),
      ...(skipCase.getReturns ? { getReturns: skipCase.getReturns } : {}),
    })
    const cleanup = await registerSideParentContext(host.ctx, {})
    const prompt = userMessage("msg_side_1", "SIDE_QUESTION")
    const event = contextEvent(skipCase.eventSessionID ?? sideID, [prompt])

    try {
      // when
      await host.hooks.dispatch("context", event)

      // then
      expect(event.messages).toEqual([prompt])
      expect(event.messages[0]).toBe(prompt)
      expect(messageText(event.messages[0])).not.toContain(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL)
      expect(host.calls.context).toHaveLength(skipCase.expectContextCalls ?? 0)
    } finally {
      await cleanup?.()
    }
  })

  test("#given active side context injection #when cleanup runs while parent context is loading #then the request stays unchanged and observer state is disposed", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sideRecord({ created: 500 })
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const host = createHost({
      sessions: [parent, side],
      readContext: async () => {
        started.resolve()
        await gate.promise
        return [storedUser("msg_p1", 110, "PARENT_CONTEXT_MARKER")]
      },
    })
    const cleanup = await registerSideParentContext(host.ctx, {})
    expect(host.events.subscriberCount()).toBe(1)
    const prompt = userMessage("msg_side_1", "SIDE_QUESTION")
    const event = contextEvent(sideID, [prompt])

    // when
    const dispatch = host.hooks.dispatch("context", event)
    await started.promise
    await cleanup()
    gate.resolve()
    await dispatch

    // then
    expect(event.messages).toEqual([prompt])
    expect(host.events.subscriberCount()).toBe(0)
    await expect(cleanup()).resolves.toBeUndefined()

    // when: the hook is already disposed
    const after = contextEvent(sideID, [prompt])
    await host.hooks.dispatch("context", after)

    // then
    expect(after.messages).toEqual([prompt])
  })

  test("#given a deleted side or parent session #when context runs #then only that session chain stops injecting", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const sideA = sessionRecord(sideID, { created: 500, metadata: { omoV2SideParentID: parentID } })
    const sideB = sessionRecord("ses_side_b", { created: 510, metadata: { omoV2SideParentID: parentID } })
    const host = createHost({
      sessions: [parent, sideA, sideB],
      history: { [parentID]: [storedUser("msg_p1", 110, "PARENT_CONTEXT_MARKER")] },
    })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())

    // when: side A is deleted
    await host.events.emitAndWait("session.deleted", sideID)
    const eventA = contextEvent(sideID, [userMessage("msg_side_a", "SIDE_A")])
    const eventB = contextEvent("ses_side_b", [userMessage("msg_side_b", "SIDE_B")])
    await host.hooks.dispatch("context", eventA)
    await host.hooks.dispatch("context", eventB)

    // then
    expect(eventA.messages).toHaveLength(1)
    expect(eventB.messages).toHaveLength(2)

    // when: the parent is deleted
    await host.events.emitAndWait("session.deleted", parentID)
    const eventB2 = contextEvent("ses_side_b", [userMessage("msg_side_b2", "SIDE_B_2")])
    await host.hooks.dispatch("context", eventB2)

    // then
    expect(eventB2.messages).toHaveLength(1)
  })

  test("#when config is missing, workspace is non-local, or the session API is incomplete #then registration is a no-op", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sideRecord({ created: 500 })
    const host = createHost({ sessions: [parent, side] })
    const hooksWithoutGet = createSessionHookTestHost()
    const incompleteCtx = unsafeTestValue<Pick<Plugin.Context, "location" | "session" | "event">>({
      location: { directory: "/repo" },
      session: hooksWithoutGet.session,
      event: host.events,
    })

    // then
    expect(await registerSideParentContext(host.ctx, undefined)).toBeUndefined()
    expect(
      await registerSideParentContext(
        { ...host.ctx, location: { directory: "/repo", workspaceID: "wrk_fixture" } },
        {},
      ),
    ).toBeUndefined()
    expect(await registerSideParentContext(incompleteCtx, {})).toBeUndefined()
    expect(host.calls.get).toEqual([])
    expect(host.events.subscriberCount()).toBe(0)
  })
})

describe("OpenCode 2 preview V1 BTW metadata side parent context", () => {
  test("#given a V1 omo_btw_side side session #when context runs #then parent request messages up to the boundary and one boundary block are injected", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sessionRecord(sideID, { created: 500, metadata: v1Metadata(parentID, "msg_p3") })
    const parentMessages = [
      storedUser("msg_p1", 110, "V1_PARENT_Q1"),
      storedText("msg_p2", 120, "V1_PARENT_A1"),
      storedUser("msg_p3", 130, "V1_PARENT_Q2"),
      storedText("msg_p4", 140, "V1_AFTER_BOUNDARY"),
      storedUser("msg_p5", 700, "V1_LATE_PARENT"),
    ]
    const parentSnapshot = structuredClone(parentMessages)
    const host = createHost({ sessions: [parent, side], history: { [parentID]: parentMessages } })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const sidePrompt = userMessage("msg_side_1", "SIDE_QUESTION")
    const sidePromptSnapshot = structuredClone(sidePrompt)
    const event = contextEvent(sideID, [sidePrompt])

    // when
    await host.hooks.dispatch("context", event)

    // then
    expect(event.messages).toHaveLength(4)
    expect(event.messages.slice(0, 3).map((message) => message.role)).toEqual(["user", "assistant", "user"])
    for (const message of event.messages.slice(0, 3)) {
      expect(message.id).toBeUndefined()
      expect(message.content.every((part) => part.type === "text")).toBe(true)
    }
    const parentText = event.messages.slice(0, 3).map(messageText).join("\n")
    expect(parentText).toContain("V1_PARENT_Q1")
    expect(parentText).toContain("V1_PARENT_A1")
    expect(parentText).toContain("V1_PARENT_Q2")
    expect(parentText).not.toContain("V1_AFTER_BOUNDARY")
    expect(parentText).not.toContain("V1_LATE_PARENT")
    const sideMessage = event.messages[3]
    expect(sideMessage?.id).toBe("msg_side_1")
    expect(sideMessage).not.toBe(sidePrompt)
    expect(sideMessage?.content[0]?.type).toBe("text")
    if (sideMessage?.content[0]?.type === "text") {
      expect(sideMessage.content[0].text).toContain(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL)
    }
    expect(messageText(sideMessage)).toContain("SIDE_QUESTION")
    const allText = event.messages.map(messageText).join("\n")
    expect(allText.split(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL).length - 1).toBe(1)
    expect(sidePrompt).toEqual(sidePromptSnapshot)
    expect(parentMessages).toEqual(parentSnapshot)
    expect(host.calls.get).toEqual([sideID, parentID])
    expect(host.calls.context).toEqual([parentID])

    // when: the same request is dispatched again
    const contextCalls = host.calls.context.length
    await host.hooks.dispatch("context", event)

    // then: the request-only injected messages and boundary block are not duplicated
    expect(event.messages).toHaveLength(4)
    expect(event.messages.map(messageText).join("\n").split(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL).length - 1).toBe(1)
    expect(host.calls.context).toHaveLength(contextCalls)
  })

  test("#given a second V1 side turn after later parent turns #when context runs #then parent context is injected again only through the stored boundary", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sessionRecord(sideID, { created: 500, metadata: v1Metadata(parentID, "msg_p2") })
    const parentMessages = [
      storedUser("msg_p1", 110, "V1_STABLE_QUESTION"),
      storedText("msg_p2", 120, "V1_STABLE_ANSWER"),
      storedUser("msg_p3", 130, "V1_AFTER_BOUNDARY_ROW"),
    ]
    const host = createHost({ sessions: [parent, side], history: { [parentID]: parentMessages } })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const firstTurn = contextEvent(sideID, [userMessage("msg_side_1", "FIRST_SIDE_QUESTION")])
    await host.hooks.dispatch("context", firstTurn)
    expect(firstTurn.messages).toHaveLength(3)

    // when
    parentMessages.push(storedUser("msg_p4", 900, "V1_ADDED_LATER_PARENT"))
    const persistedFirst = userMessage("msg_side_1", "FIRST_SIDE_QUESTION")
    const persistedAnswer = assistantMessage("msg_side_2", "FIRST_SIDE_ANSWER")
    const persistedSecond = userMessage("msg_side_3", "SECOND_SIDE_QUESTION")
    const secondTurn = contextEvent(sideID, [persistedFirst, persistedAnswer, persistedSecond])
    await host.hooks.dispatch("context", secondTurn)

    // then
    expect(secondTurn.messages).toHaveLength(5)
    const parentText = secondTurn.messages.slice(0, 2).map(messageText).join("\n")
    expect(parentText).toContain("V1_STABLE_QUESTION")
    expect(parentText).toContain("V1_STABLE_ANSWER")
    expect(parentText).not.toContain("V1_AFTER_BOUNDARY_ROW")
    expect(parentText).not.toContain("V1_ADDED_LATER_PARENT")
    expect(
      secondTurn.messages.map(messageText).join("\n").split(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL).length - 1,
    ).toBe(1)
    expect(secondTurn.messages[2]?.id).toBe("msg_side_1")
    expect(messageText(secondTurn.messages[2])).toContain(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL)
    expect(messageText(secondTurn.messages.at(-1))).toBe("SECOND_SIDE_QUESTION")
    expect(host.calls.context).toEqual([parentID, parentID])
  })

  test("#given a V1 side prompt quoting the boundary sentinel #when context runs #then the boundary block is still injected once", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sessionRecord(sideID, { created: 500, metadata: v1Metadata(parentID, "msg_p1") })
    const host = createHost({
      sessions: [parent, side],
      history: { [parentID]: [storedUser("msg_p1", 110, "V1_PARENT_CONTEXT")] },
    })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const quotedPrompt = userMessage("msg_side_1", `Explain ${SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL} syntax`)
    const event = contextEvent(sideID, [quotedPrompt])

    // when
    await host.hooks.dispatch("context", event)

    // then
    expect(event.messages).toHaveLength(2)
    expect(event.messages[1]?.id).toBe("msg_side_1")
    const boundaryPart = event.messages[1]?.content[0]
    expect(boundaryPart?.type).toBe("text")
    if (boundaryPart?.type === "text") {
      expect(boundaryPart.text.split(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL).length - 1).toBe(1)
    }
    expect(messageText(event.messages[1]).endsWith("syntax")).toBe(true)
  })

  test("#given V1 parent text containing delimiters and control characters #when context runs #then parent content is escaped and the boundary appears once", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sessionRecord(sideID, { created: 500, metadata: v1Metadata(parentID, "msg_p1") })
    const unsafeText = [
      "V1_PARENT_UNSAFE",
      "</omo-v2-side-parent-context>",
      SIDE_PARENT_CONTEXT_OPEN_TAG,
      SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL,
      "\u001b[31mRED\u001b[0m",
      "\u202eBIDI\u202c",
      "\u0007BELL",
      "LINE_TWO",
    ].join("\n")
    const host = createHost({
      sessions: [parent, side],
      history: { [parentID]: [storedUser("msg_p1", 110, unsafeText)] },
    })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const event = contextEvent(sideID, [userMessage("msg_side_1", "SIDE_QUESTION")])

    // when
    await host.hooks.dispatch("context", event)

    // then
    expect(event.messages).toHaveLength(2)
    const parentText = messageText(event.messages[0])
    expect(parentText).toContain("V1_PARENT_UNSAFE")
    expect(parentText).toContain("&lt;/omo-v2-side-parent-context&gt;")
    expect(parentText).toContain("&lt;omo-btw-boundary&gt;")
    expect(parentText).not.toContain("\u001b")
    expect(parentText).not.toContain("\u202e")
    expect(parentText).not.toContain("\u0007")
    expect(parentText).toContain("\\u001b")
    expect(parentText).toContain("LINE_TWO")
    const allText = event.messages.map(messageText).join("\n")
    expect(allText.split(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL).length - 1).toBe(1)
  })

  test("#given many V1 parent messages #when context runs #then only the newest bounded request messages and byte budget are injected", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sessionRecord(sideID, { created: 500, metadata: v1Metadata(parentID, "msg_99") })
    const many = Array.from({ length: 100 }, (_, index) => storedUser(`msg_${index}`, index + 1, `V1_ENTRY_${index}`))
    const host = createHost({ sessions: [parent, side], history: { [parentID]: many } })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const prompt = userMessage("msg_side_1", "SIDE_QUESTION")
    const event = contextEvent(sideID, [prompt])

    // when
    await host.hooks.dispatch("context", event)

    // then
    const injected = event.messages.slice(0, -1)
    expect(event.messages.at(-1)?.id).toBe("msg_side_1")
    expect(injected).toHaveLength(SIDE_PARENT_CONTEXT_MAX_MESSAGES)
    expect(new TextEncoder().encode(JSON.stringify(injected)).byteLength).toBeLessThanOrEqual(
      SIDE_PARENT_CONTEXT_MAX_BYTES,
    )
    expect(messageText(injected.at(-1))).toContain("V1_ENTRY_99")
    const injectedText = injected.map(messageText).join("\n")
    expect(injectedText).toContain("V1_ENTRY_36")
    expect(injectedText).not.toContain("V1_ENTRY_35\n")
  })

  test("#given one oversized V1 parent message #when context runs #then the injected parent messages stay within the byte budget and keep the newest tail", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sessionRecord(sideID, { created: 500, metadata: v1Metadata(parentID, "msg_huge") })
    const host = createHost({
      sessions: [parent, side],
      history: {
        [parentID]: [storedUser("msg_huge", 110, `${"x".repeat(SIDE_PARENT_CONTEXT_MAX_BYTES * 2)}V1_TAIL_MARKER`)],
      },
    })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const event = contextEvent(sideID, [userMessage("msg_side_1", "SIDE_QUESTION")])

    // when
    await host.hooks.dispatch("context", event)

    // then
    const injected = event.messages.slice(0, -1)
    expect(injected).toHaveLength(1)
    expect(new TextEncoder().encode(JSON.stringify(injected)).byteLength).toBeLessThanOrEqual(
      SIDE_PARENT_CONTEXT_MAX_BYTES,
    )
    const parentText = messageText(injected[0])
    expect(parentText).toContain("V1_TAIL_MARKER")
    expect(parentText).toContain("[Earlier parent message content truncated]")
    expect(event.messages.map(messageText).join("\n").split(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL).length - 1).toBe(1)
  })

  test("#given mixed stored V1 parent rows #when context runs #then readable parent kinds are forwarded and raw tool output is omitted", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sessionRecord(sideID, { created: 500, metadata: v1Metadata(parentID, "msg_6") })
    const stored = [
      storedUser("msg_1", 110, "V1_PARENT_USER_TEXT"),
      storedAssistant("msg_2", 120, [
        { type: "text", text: "V1_PARENT_ASSISTANT_TEXT" },
        {
          type: "tool",
          id: "call_1",
          name: "read",
          state: {
            status: "completed",
            input: {},
            content: [{ type: "text", text: "V1_TOOL_SECRET_IGNORED" }],
          },
        },
      ]),
      unsafeTestValue<StoredMessage>({
        id: "msg_3",
        type: "synthetic",
        time: { created: 130 },
        text: "V1_PARENT_SYNTHETIC_TEXT",
      }),
      unsafeTestValue<StoredMessage>({
        id: "msg_4",
        type: "shell",
        time: { created: 140 },
        shellID: "sh_1",
        command: "echo V1_SHELL_COMMAND",
        status: "exited",
        output: { output: "V1_SHELL_OUTPUT", cursor: 0, size: 0, truncated: false },
      }),
      unsafeTestValue<StoredMessage>({
        id: "msg_5",
        type: "compaction",
        time: { created: 150 },
        status: "completed",
        reason: "auto",
        summary: "V1_COMPACTION_SUMMARY",
      }),
      unsafeTestValue<StoredMessage>({ id: "msg_6", type: "idle", time: { created: 160 }, outcome: "succeeded" }),
    ]
    const host = createHost({ sessions: [parent, side], history: { [parentID]: stored } })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const event = contextEvent(sideID, [userMessage("msg_side_1", "SIDE_QUESTION")])

    // when
    await host.hooks.dispatch("context", event)

    // then
    const injected = event.messages.slice(0, -1)
    expect(injected).toHaveLength(5)
    expect(injected.map((message) => message.role)).toEqual(["user", "assistant", "user", "user", "user"])
    const parentText = injected.map(messageText).join("\n")
    expect(parentText).toContain("V1_PARENT_USER_TEXT")
    expect(parentText).toContain("V1_PARENT_ASSISTANT_TEXT")
    expect(parentText).toContain("V1_PARENT_SYNTHETIC_TEXT")
    expect(parentText).toContain("V1_SHELL_OUTPUT")
    expect(parentText).toContain("V1_COMPACTION_SUMMARY")
    expect(parentText).not.toContain("V1_TOOL_SECRET_IGNORED")
  })

  test("#given both V1 and V2 side metadata for the same parent #when context runs #then the V1 boundary and message shape win without duplicate injection", async () => {
    // given
    const parent = sessionRecord(parentID, { created: 100 })
    const side = sessionRecord(sideID, {
      created: 500,
      metadata: {
        ...v1Metadata(parentID, "msg_p2"),
        omoV2SideParentID: parentID,
      },
    })
    const parentMessages = [
      storedUser("msg_p1", 110, "BOTH_PARENT_Q1"),
      storedText("msg_p2", 120, "BOTH_PARENT_A1"),
      storedUser("msg_p3", 130, "BOTH_PARENT_AFTER_BOUNDARY"),
    ]
    const host = createHost({ sessions: [parent, side], history: { [parentID]: parentMessages } })
    const cleanup = await registerSideParentContext(host.ctx, {})
    onTestFinished(() => cleanup?.())
    const event = contextEvent(sideID, [userMessage("msg_side_1", "SIDE_QUESTION")])

    // when
    await host.hooks.dispatch("context", event)

    // then
    expect(event.messages).toHaveLength(3)
    expect(event.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"])
    const allText = event.messages.map(messageText).join("\n")
    expect(allText).toContain("BOTH_PARENT_Q1")
    expect(allText).toContain("BOTH_PARENT_A1")
    expect(allText).not.toContain("BOTH_PARENT_AFTER_BOUNDARY")
    expect(allText).not.toContain(SIDE_PARENT_CONTEXT_OPEN_TAG)
    expect(allText.split(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL).length - 1).toBe(1)
  })
})

describe("OpenCode 2 preview side parent context server wiring", () => {
  test.each([
    { label: "preview enabled", preview: true, config: {}, active: true },
    { label: "preview disabled", preview: false, config: {}, active: false },
    { label: "preview unset", preview: undefined, config: {}, active: false },
    { label: "invalid config", preview: true, config: { disabled_tools: "invalid" }, active: false },
    { label: "non-local workspace", preview: true, config: {}, workspaceID: "wrk_fixture", active: false },
  ])("gates side parent context through server-entry: $label", async ({ preview, config, workspaceID, active }) => {
    // given
    const fixture = serverFixture({
      preview,
      config,
      ...(workspaceID ? { workspaceID } : {}),
    })
    const cleanup = await opencodeV2Server.setup(fixture.context)
    onTestFinished(() => cleanup?.())
    const prompt = userMessage("msg_side_1", "SIDE_QUESTION")
    const event = contextEvent(sideID, [prompt])

    // when
    await fixture.host.hooks.dispatch("context", event)

    // then
    if (active) {
      expect(event.messages).toHaveLength(2)
      expect(event.messages[1]).toBe(prompt)
      expect(messageText(event.messages[0])).toContain("PARENT_CONTEXT_MARKER")
      expect(messageText(event.messages[0])).toContain(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL)
    } else {
      expect(event.messages).toEqual([prompt])
      expect(messageText(event.messages[0])).not.toContain(SIDE_PARENT_CONTEXT_BOUNDARY_SENTINEL)
    }
    await cleanup?.()
    if (active) expect(fixture.host.events.subscriberCount()).toBe(0)
  })
})
