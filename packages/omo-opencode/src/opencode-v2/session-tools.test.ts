import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, type ToolContext, type ToolHooks } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { createSessionManagerTools } from "../tools/session-manager/tools"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { registerSessionTools } from "./session-tools"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type V2SessionRecord = Awaited<ReturnType<Plugin.Context["session"]["list"]>>["data"][number]
type V2SessionMessage = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type SessionListInput = Parameters<Plugin.Context["session"]["list"]>[0]
type SessionContextInput = Parameters<Plugin.Context["session"]["context"]>[0]
type RequestOptions = Parameters<Plugin.Context["session"]["list"]>[1]

const SESSION_TOOL_NAMES = ["session_list", "session_read", "session_search", "session_info"] as const
const projectDir = resolve("omo-v2-session-fixture")
const otherDir = resolve("omo-v2-session-fixture-other")
const day = (isoDate: string, hour = 0) => new Date(`${isoDate}T${String(hour).padStart(2, "0")}:00:00Z`).getTime()

function sessionRecord(
  id: string,
  updated: number,
  options: { created?: number; directory?: string; parentID?: string; projectID?: string } = {},
): V2SessionRecord {
  return unsafeTestValue<V2SessionRecord>({
    id,
    projectID: options.projectID ?? "project-fixture",
    location: { directory: options.directory ?? projectDir },
    time: { created: options.created ?? updated, updated },
    ...(options.parentID ? { parentID: options.parentID } : {}),
  })
}

function userMessage(id: string, created: number, text: string): V2SessionMessage {
  return unsafeTestValue<V2SessionMessage>({ id, type: "user", time: { created }, text })
}

function assistantMessage(id: string, created: number, agent: string, content: unknown[]): V2SessionMessage {
  return unsafeTestValue<V2SessionMessage>({
    id,
    type: "assistant",
    time: { created },
    agent,
    model: { id: "gpt-fixture", providerID: "fixture" },
    content,
  })
}

function todoMessage(
  id: string,
  created: number,
  todos: unknown[],
  options: { status?: string; agent?: string } = {},
): V2SessionMessage {
  return assistantMessage(id, created, options.agent ?? "build", [{
    type: "tool",
    id: `${id}:todo`,
    name: "todowrite",
    state: {
      status: options.status ?? "completed",
      input: { todos },
      content: [{ type: "text", text: "Todos updated" }],
    },
  }])
}

let todoEventSequence = 0

function todoAfterEvent(sessionID: string, todos: unknown[], messageID = "msg_todo_event"): ToolHooks["execute.after"] {
  return unsafeTestValue<ToolHooks["execute.after"]>({
    tool: "todowrite",
    input: { todos },
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID,
    messageID,
    id: CallID.make(`call_session_todo_${++todoEventSequence}`),
    status: "completed",
    result: {
      output: { todos },
      content: [{ type: "text", text: "Todos updated" }],
      metadata: { todos, truncated: false },
    },
  })
}

function notFound(sessionID: string): Error {
  const error = new Error("")
  error.name = "Session.NotFoundError"
  Object.assign(error, { _tag: "Session.NotFoundError", sessionID })
  return error
}

type FakeSession = {
  info: V2SessionRecord
  messages: V2SessionMessage[]
  fail?: unknown
}

function createFakeSessionApi(sessions: FakeSession[], pageSize = 2) {
  const calls = {
    list: [] as SessionListInput[],
    get: [] as string[],
    context: [] as Array<{ sessionID: string; signal?: AbortSignal }>,
  }

  const list: Plugin.Context["session"]["list"] = async (input?: SessionListInput, options?: RequestOptions) => {
    calls.list.push(input ?? {})
    options?.signal?.throwIfAborted()
    let rows = sessions.map(({ info }) => info)
    if (input?.parentID === null) rows = rows.filter((info) => !info.parentID)
    else if (typeof input?.parentID === "string") rows = rows.filter((info) => info.parentID === input.parentID)
    const start = input?.cursor ? Number(input.cursor) : 0
    const data = rows.slice(start, start + pageSize)
    const next = start + pageSize < rows.length ? String(start + pageSize) : null
    return unsafeTestValue<Awaited<ReturnType<Plugin.Context["session"]["list"]>>>({
      data,
      cursor: { next, previous: null },
    })
  }

  const get: Plugin.Context["session"]["get"] = async (input) => {
    calls.get.push(input.sessionID)
    const found = sessions.find(({ info }) => info.id === input.sessionID)
    if (!found) throw notFound(input.sessionID)
    return found.info
  }

  const context: Plugin.Context["session"]["context"] = async (
    input: SessionContextInput,
    options?: RequestOptions,
  ) => {
    calls.context.push({ sessionID: input.sessionID, signal: options?.signal })
    options?.signal?.throwIfAborted()
    const found = sessions.find(({ info }) => info.id === input.sessionID)
    if (!found) throw notFound(input.sessionID)
    if (found.fail !== undefined) throw found.fail
    options?.signal?.throwIfAborted()
    return found.messages
  }

  return { list, get, context, calls }
}

function toolContext(sessionID = "ses_caller", signal = new AbortController().signal): ToolContext {
  return {
    sessionID: sessionID as ToolContext["sessionID"],
    agent: "build" as ToolContext["agent"],
    messageID: "msg_caller" as ToolContext["messageID"],
    id: CallID.make("call-session-fixture"),
    signal,
    progress: async () => {},
  } as ToolContext
}

function project(options: {
  config?: unknown
  experimentalV2?: boolean
  workspaceID?: string
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-session-tools-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  if (options.config !== undefined) {
    writeFileSync(
      join(directory, ".omo", "omo.json"),
      JSON.stringify(options.config === "default" ? { "[opencode]": {} } : { "[opencode]": options.config }),
    )
  }
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const tools = createToolHookTestHost()
  const hooks = createSessionHookTestHost()
  const sessions = createFakeSessionApi([])
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.experimentalV2 ?? true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: { ...hooks.session, list: sessions.list, get: sessions.get, context: sessions.context },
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
    event: {
      async *subscribe() {
        yield* []
      },
    },
  } as Plugin.Context
  return { directory, tools, context }
}

async function mounted(
  sessions: FakeSession[],
  options: Parameters<typeof project>[0] = {},
  pageSize = 2,
) {
  const fixture = project(options)
  const api = createFakeSessionApi(sessions, pageSize)
  const ctx = {
    ...fixture.context,
    location: {
      ...fixture.context.location,
      ...(options.config === undefined ? { directory: projectDir } : {}),
    },
    session: {
      ...fixture.context.session,
      list: api.list,
      get: api.get,
      context: api.context,
    },
  } as Plugin.Context
  let cleanup: Awaited<ReturnType<typeof registerSessionTools>>
  if (options.config !== undefined) {
    cleanup = await opencodeV2Server.setup(ctx)
  } else {
    cleanup = await registerSessionTools(ctx, {})
  }
  onTestFinished(async () => {
    const current = cleanup
    cleanup = undefined
    await current?.()
  })
  const run = async (name: string, input: Record<string, unknown>, signal?: AbortSignal) => {
    const definition = fixture.tools.snapshot().get(name)
    if (!definition) throw new Error(`Missing tool ${name}`)
    const result = await definition.execute(input, toolContext("ses_caller", signal))
    return typeof result.content === "string" ? result.content : JSON.stringify(result.content)
  }
  return {
    ...fixture,
    api,
    ctx,
    cleanup: async () => {
      const current = cleanup
      cleanup = undefined
      await current?.()
    },
    run,
  }
}

describe("OpenCode 2 preview session manager tools", () => {
  test("#when the preview registers session tools #then the V1 schemas and transform lifecycle are preserved", async () => {
    const host = createToolHookTestHost()
    const ctx = {
      location: { directory: projectDir },
      session: createFakeSessionApi([]),
      tool: host.tool,
    } as unknown as Pick<Plugin.Context, "location" | "session" | "tool">
    const config = {} as OhMyOpenCodeConfig
    const cleanup = await registerSessionTools(ctx, config)
    onTestFinished(() => cleanup?.())

    expect([...host.snapshot().keys()].sort()).toEqual([...SESSION_TOOL_NAMES].sort())
    expect(host.registeredTransforms()).toBe(1)
    const v1 = createSessionManagerTools({ directory: projectDir }, { setStorageClient: () => {} })
    for (const name of SESSION_TOOL_NAMES) {
      const preview = host.snapshot().get(name)!
      expect(preview.options?.codemode).toBe(false)
      expect(z.toJSONSchema(preview.input as z.ZodType)).toEqual(z.toJSONSchema(z.object(v1[name].args)))
    }

    await cleanup?.()
    expect([...host.snapshot().keys()]).toEqual([])
    expect(host.registeredTransforms()).toBe(0)
  })

  test.each([
    { label: "enabled", preview: true, config: "default", active: [...SESSION_TOOL_NAMES] },
    { label: "preview off", preview: false, config: "default", active: [] },
    { label: "preview unset", preview: undefined, config: "default", active: [] },
    { label: "invalid config", preview: true, config: { disabled_tools: "session_list" }, active: [] },
    { label: "one tool disabled", preview: true, config: { disabled_tools: ["session_read"] }, active: ["session_info", "session_list", "session_search"] },
    { label: "all tools disabled", preview: true, config: { disabled_tools: [...SESSION_TOOL_NAMES] }, active: [] },
    { label: "non-local workspace", preview: true, config: "default", workspaceID: "wrk_fixture", active: [] },
  ])("registers only permitted session tools and removes them on cleanup: $label", async ({ label, preview, config, workspaceID, active }) => {
    const fixture = project({
      config,
      experimentalV2: preview === undefined ? false : preview,
      ...(workspaceID ? { workspaceID } : {}),
    })
    let cleanup: Awaited<ReturnType<typeof opencodeV2Server.setup>> = await opencodeV2Server.setup(
      preview === undefined
        ? ({ ...fixture.context, options: {} } as Plugin.Context)
        : fixture.context,
    )
    onTestFinished(async () => {
      const current = cleanup
      cleanup = undefined
      await current?.()
    })
    const names = () => [...fixture.tools.snapshot().keys()].filter((name) => (SESSION_TOOL_NAMES as readonly string[]).includes(name)).sort()
    expect(names(), label).toEqual([...active].sort())
    await cleanup?.()
    cleanup = undefined
    expect(names(), label).toEqual([])
  })

  test("#given sessions in several projects and a child session #when session_list runs #then it lists main sessions newest first with filters and limits", async () => {
    const sessions: FakeSession[] = [
      {
        info: sessionRecord("ses_new", day("2025-12-25", 12)),
        messages: [
          userMessage("msg_n1", day("2025-12-20", 10), "hello new"),
          assistantMessage("msg_n2", day("2025-12-20", 11), "build", [{ type: "text", text: "reply new" }]),
        ],
      },
      {
        info: sessionRecord("ses_old", day("2025-12-01", 12)),
        messages: [userMessage("msg_o1", day("2025-12-01", 9), "hello old")],
      },
      {
        info: sessionRecord("ses_child", day("2025-12-26"), { parentID: "ses_new" }),
        messages: [userMessage("msg_c1", day("2025-12-26"), "child")],
      },
      {
        info: sessionRecord("ses_other", day("2025-12-24"), { directory: otherDir }),
        messages: [userMessage("msg_x1", day("2025-12-24"), "other project")],
      },
    ]
    const host = await mounted(sessions)

    const output = await host.run("session_list", {})
    expect(output).toContain("| Session ID")
    expect(output.indexOf("ses_new")).toBeLessThan(output.indexOf("ses_old"))
    expect(output).toContain("| ses_new")
    expect(output).toContain("| 2 ")
    expect(output).toContain("| 2025-12-20")
    expect(output).toContain("| build ")
    expect(output).toContain("| ses_old")
    expect(output).not.toContain("ses_child")
    expect(output).not.toContain("ses_other")

    const other = await host.run("session_list", { project_path: otherDir })
    expect(other).toContain("ses_other")
    expect(other).not.toContain("ses_new")

    const all = await host.run("session_list", { project_path: "/" })
    expect(all).toContain("ses_new")
    expect(all).toContain("ses_other")
    expect(all).not.toContain("ses_child")
    expect(host.api.calls.list.length).toBeGreaterThan(0)

    const limited = await host.run("session_list", { limit: 1 })
    expect(limited).toContain("ses_new")
    expect(limited).not.toContain("ses_old")
  })

  test("#given newer sessions outside a date window #when session_list filters by date with a limit #then the limit applies after the date filter and paginates every session", async () => {
    const sessions: FakeSession[] = [
      { info: sessionRecord("ses_new_1", day("2025-12-25")), messages: [userMessage("m1", day("2025-12-25"), "new 1")] },
      { info: sessionRecord("ses_new_2", day("2025-12-24")), messages: [userMessage("m2", day("2025-12-24"), "new 2")] },
      { info: sessionRecord("ses_old_1", day("2025-12-01")), messages: [userMessage("m3", day("2025-12-01"), "old 1")] },
      { info: sessionRecord("ses_old_2", day("2025-11-30")), messages: [userMessage("m4", day("2025-11-30"), "old 2")] },
      { info: sessionRecord("ses_old_3", day("2025-11-29")), messages: [userMessage("m5", day("2025-11-29"), "old 3")] },
    ]
    const host = await mounted(sessions, {}, 2)

    const output = await host.run("session_list", { to_date: "2025-12-02T00:00:00Z", limit: 2 })
    expect(output).toContain("ses_old_1")
    expect(output).toContain("ses_old_2")
    expect(output).not.toContain("ses_old_3")
    expect(output).not.toContain("ses_new_1")
    expect(host.api.calls.list.length).toBe(3)
  })

  test("#given shell, compaction, skill/system/synthetic and failed/streaming tool messages #when session_read runs #then supported V2 content is formatted", async () => {
    const t = day("2025-12-20", 10)
    const host = await mounted([{
      info: sessionRecord("ses_extra", t),
      messages: [
        unsafeTestValue<V2SessionMessage>({
          id: "msg_shell", type: "shell", time: { created: t }, shellID: "sh_1", command: "echo shell",
          output: { output: "shell output" },
        }),
        unsafeTestValue<V2SessionMessage>({
          id: "msg_compaction", type: "compaction", time: { created: t + 1 }, status: "completed", summary: "compaction summary",
        }),
        unsafeTestValue<V2SessionMessage>({
          id: "msg_compaction_failed", type: "compaction", time: { created: t + 2 }, status: "failed",
          error: { message: "compaction failure detail" },
        }),
        unsafeTestValue<V2SessionMessage>({ id: "msg_skill", type: "skill", time: { created: t + 3 }, text: "skill text" }),
        unsafeTestValue<V2SessionMessage>({ id: "msg_system", type: "system", time: { created: t + 4 }, text: "system text" }),
        unsafeTestValue<V2SessionMessage>({ id: "msg_synthetic", type: "synthetic", time: { created: t + 5 }, text: "synthetic text" }),
        assistantMessage("msg_tools", t + 6, "build", [
          {
            type: "tool", id: "call_err", name: "bash",
            state: { status: "error", input: { command: "bad" }, error: { message: "tool error detail" } },
          },
          { type: "tool", id: "call_stream", name: "bash", state: { status: "streaming", input: {} } },
        ]),
      ],
    }])

    const output = await host.run("session_read", { session_id: "ses_extra" })
    expect(output).toContain("echo shell")
    expect(output).toContain("shell output")
    expect(output).toContain("compaction summary")
    expect(output).toContain("compaction failure detail")
    expect(output).toContain("skill text")
    expect(output).toContain("system text")
    expect(output).toContain("synthetic text")
    expect(output).toContain("bad")
    expect(output).toContain("tool error detail")
    expect(output).toContain("[tool: bash]")
  })

  test("#given one unreadable listed session #when session_list runs #then it keeps the valid rows and names the skipped session", async () => {
    const sessions: FakeSession[] = [
      { info: sessionRecord("ses_ok", day("2025-12-20")), messages: [userMessage("m1", day("2025-12-20"), "ok")] },
      { info: sessionRecord("ses_bad", day("2025-12-19")), messages: [], fail: new Error("context exploded") },
    ]
    const host = await mounted(sessions)

    const output = await host.run("session_list", {})
    expect(output).toContain("| ses_ok")
    expect(output).toContain("Skipped 1 session that could not be read: ses_bad (context exploded)")
  })

  test("#given V2 user, assistant, tool and control messages #when session_read runs #then it formats supported content and applies message windows", async () => {
    const t1 = day("2025-12-20", 10)
    const t2 = day("2025-12-20", 11)
    const sessions: FakeSession[] = [
      {
        info: sessionRecord("ses_read", day("2025-12-20", 12)),
        messages: [
          userMessage("msg_1", t1, "hello user"),
          assistantMessage("msg_2", t2, "build", [
            { type: "reasoning", text: "thinking deep" },
            { type: "text", text: "assistant reply" },
            {
              type: "tool",
              id: "call_1",
              name: "bash",
              state: { status: "completed", input: { command: "echo hi" }, content: [{ type: "text", text: "hi" }] },
            },
          ]),
          unsafeTestValue<V2SessionMessage>({ id: "msg_idle", type: "idle", time: { created: t2 }, outcome: "succeeded" }),
        ],
      },
    ]
    const host = await mounted(sessions)

    const output = await host.run("session_read", { session_id: "ses_read", include_todos: true, include_transcript: true })
    expect(output).toContain(`[user] ${new Date(t1).toISOString()}`)
    expect(output).toContain("hello user")
    expect(output).toContain(`[assistant (build)] ${new Date(t2).toISOString()}`)
    expect(output).toContain("[thinking] thinking deep...")
    expect(output).toContain("assistant reply")
    expect(output).toContain('[tool: bash] {"command":"echo hi"}')
    expect(output).toContain("[tool result] hi...")
    expect(output).not.toContain("[idle]")
    expect(output).not.toContain("Todos")

    const longMessages = Array.from({ length: 5 }, (_, index) =>
      userMessage(`msg_${index + 1}`, t1 + index, `line ${index + 1}`),
    )
    const windowHost = await mounted([
      { info: sessionRecord("ses_window", day("2025-12-20", 12)), messages: longMessages },
    ])
    const tail = await windowHost.run("session_read", { session_id: "ses_window", limit: 2, from_end: true })
    expect(tail).toContain("line 4")
    expect(tail).toContain("line 5")
    expect(tail.indexOf("line 4")).toBeLessThan(tail.indexOf("line 5"))
    expect(tail).not.toContain("line 3")
    const head = await windowHost.run("session_read", { session_id: "ses_window", limit: 2 })
    expect(head).toContain("line 1")
    expect(head).toContain("line 2")
    expect(head).not.toContain("line 3")
    const unlimited = await windowHost.run("session_read", { session_id: "ses_window", limit: 0 })
    expect(unlimited).toContain("line 1")
    expect(unlimited).toContain("line 5")
  })

  test.each([
    { label: "missing", sessions: [] as FakeSession[], sessionID: "ses_missing", expected: "Session not found: ses_missing" },
    { label: "empty", sessions: [{ info: sessionRecord("ses_empty", 1), messages: [] }], sessionID: "ses_empty", expected: "Session not found: ses_empty" },
  ])("returns the V1 not-found text when session_read reads a $label session", async ({ sessions, sessionID, expected }) => {
    const host = await mounted(sessions)
    expect(await host.run("session_read", { session_id: sessionID })).toBe(expected)
  })

  test("returns the described context error from session_read, session_search and session_info", async () => {
    const fail = new Error("read failed")
    const host = await mounted([{ info: sessionRecord("ses_fail", 1), messages: [], fail }])

    expect(await host.run("session_read", { session_id: "ses_fail" })).toBe("Error: read failed")
    expect(await host.run("session_search", { query: "x", session_id: "ses_fail" })).toBe("Error: read failed")
    expect(await host.run("session_info", { session_id: "ses_fail" })).toBe("Error: read failed")
  })

  test("#given matches across messages and sessions #when session_search runs #then it searches newest first with limits, case sensitivity and skipped-session reporting", async () => {
    const sessions: FakeSession[] = [
      {
        info: sessionRecord("ses_a", day("2025-12-20", 12)),
        messages: [
          userMessage("msg_1", day("2025-12-20", 10), "needle one"),
          assistantMessage("msg_2", day("2025-12-20", 11), "build", [{ type: "text", text: "needle two needle" }]),
        ],
      },
      {
        info: sessionRecord("ses_b", day("2025-12-19", 12)),
        messages: [userMessage("msg_3", day("2025-12-19", 10), "Needle capital")],
      },
    ]
    const host = await mounted(sessions)

    const output = await host.run("session_search", { query: "needle" })
    expect(output).toContain("Found 3 matches:")
    expect(output.indexOf("msg_2")).toBeLessThan(output.indexOf("msg_1"))
    expect(output.indexOf("msg_1")).toBeLessThan(output.indexOf("msg_3"))
    expect(output).toContain("[ses_a] msg_2 (assistant)")
    expect(output).toContain("Matches: 2")
    expect(output).toContain("[ses_b] msg_3 (user)")

    host.api.calls.context.length = 0
    const limited = await host.run("session_search", { query: "needle", limit: 1 })
    expect(limited).toContain("Found 1 matches:")
    expect(limited).not.toContain("ses_b")
    expect(host.api.calls.context).toHaveLength(1)

    const sensitive = await host.run("session_search", { query: "Needle", case_sensitive: true })
    expect(sensitive).toContain("Found 1 matches:")
    expect(sensitive).toContain("msg_3")

    const targeted = await host.run("session_search", { query: "needle", session_id: "ses_a", limit: 1 })
    expect(targeted).toContain("[ses_a] msg_2")
    expect(targeted).not.toContain("ses_b")

    expect(await host.run("session_search", { query: "needle", session_id: "ses_gone" }))
      .toBe("Error: Session not found: ses_gone")
  })

  test("#given one unreadable session among several #when session_search scans #then it finishes and names the skipped session", async () => {
    const sessions: FakeSession[] = [
      { info: sessionRecord("ses_a", 3), messages: [userMessage("m1", 1, "alpha")] },
      {
        info: sessionRecord("ses_bad", 2),
        messages: [],
        fail: { name: "DatabaseError", data: { message: "database locked" } },
      },
      { info: sessionRecord("ses_b", 1), messages: [userMessage("m2", 1, "beta")] },
    ]
    const host = await mounted(sessions)

    const output = await host.run("session_search", { query: "zz-no-match" })
    expect(output).toBe(
      "No matches found.\n\nSkipped 1 session that could not be read: ses_bad (DatabaseError: database locked)",
    )

    const direct = await host.run("session_search", { query: "alpha", session_id: "ses_bad" })
    expect(direct).toBe("Error: DatabaseError: database locked")
  })

  test("#given a session with conversation and control messages #when session_info runs #then it reports V1 metadata and documents unavailable todo/transcript surfaces", async () => {
    const first = day("2025-12-20", 10)
    const last = day("2025-12-22", 13)
    const host = await mounted([
      {
        info: sessionRecord("ses_info", last),
        messages: [
          userMessage("msg_1", first, "hello"),
          assistantMessage("msg_2", first + 1_000, "oracle", [{ type: "text", text: "reply" }]),
          unsafeTestValue<V2SessionMessage>({
            id: "msg_switch",
            type: "agent-switched",
            time: { created: first + 2_000 },
            agent: "build",
          }),
          userMessage("msg_3", last, "follow-up"),
          unsafeTestValue<V2SessionMessage>({ id: "msg_idle", type: "idle", time: { created: last + 1 }, outcome: "succeeded" }),
        ],
      },
      { info: sessionRecord("ses_empty_info", 1), messages: [] },
    ])

    const output = await host.run("session_info", { session_id: "ses_info" })
    expect(output).toContain("Session ID: ses_info")
    expect(output).toContain("Messages: 3")
    expect(output).toContain(`Date Range: ${new Date(first).toISOString()} to ${new Date(last).toISOString()}`)
    expect(output).toContain("Agents Used: oracle")
    expect(output).toContain("Has Todos: No")
    expect(output).toContain("Has Transcript: No")
    expect(output).toContain("Duration: 2 days, 3 hours")

    expect(await host.run("session_info", { session_id: "ses_empty_info" })).toBe("Session not found: ses_empty_info")
    expect(await host.run("session_info", { session_id: "ses_missing" })).toBe("Session not found: ses_missing")
  })

  test("#given native todowrite history #when session_read includes todos #then latest completed normalized todos respect controls and revert boundaries", async () => {
    const t = day("2025-12-20", 10)
    const host = await mounted([{
      info: sessionRecord("ses_todos", t),
      messages: [
        userMessage("msg_u", t, "work"),
        todoMessage("msg_old", t + 1, [{ content: "Old todo", status: "pending" }]),
        todoMessage("msg_new", t + 2, [
          { content: "  A \t\u0000  B  ", status: "in_progress", priority: "high" },
          { content: "x".repeat(410), status: "pending", priority: "HIGH!!" },
        ]),
        todoMessage("msg_stream", t + 3, [{ content: "Streaming todo", status: "pending" }], { status: "streaming" }),
      ],
    }])

    const output = await host.run("session_read", { session_id: "ses_todos", include_todos: true })
    expect(output).toContain("work")
    expect(output).toContain("=== Todos ===")
    const todosSection = output.slice(output.indexOf("=== Todos ==="))
    expect(todosSection).toContain("[-] [in_progress] A \\u0009\\u0000 B")
    expect(todosSection).toContain(`[ ] [pending] ${"x".repeat(400)}...`)
    expect(todosSection).not.toContain("x".repeat(401))
    expect(todosSection).not.toContain("Old todo")
    expect(todosSection).not.toContain("Streaming todo")
    expect(todosSection).not.toContain("\u0000")

    const withoutTodos = await host.run("session_read", { session_id: "ses_todos" })
    expect(withoutTodos).not.toContain("=== Todos ===")

    const emptyHost = await mounted([{
      info: sessionRecord("ses_todos_empty", t),
      messages: [userMessage("msg_e", t, "empty todos"), todoMessage("msg_empty", t + 1, [])],
    }])
    const emptyOutput = await emptyHost.run("session_read", { session_id: "ses_todos_empty", include_todos: true })
    expect(emptyOutput).toContain("empty todos")
    expect(emptyOutput).not.toContain("=== Todos ===")

    const malformedHost = await mounted([{
      info: sessionRecord("ses_todos_bad", t),
      messages: [
        userMessage("msg_b", t, "malformed todos"),
        todoMessage("msg_bad", t + 1, [{ content: "  ", status: "pending" }]),
      ],
    }])
    const malformedOutput = await malformedHost.run("session_read", { session_id: "ses_todos_bad", include_todos: true })
    expect(malformedOutput).toContain("malformed todos")
    expect(malformedOutput).not.toContain("=== Todos ===")

    const revertHost = await mounted([{
      info: unsafeTestValue<V2SessionRecord>({
        ...sessionRecord("ses_todos_revert", t),
        revert: { messageID: "msg_revert" },
      }),
      messages: [
        userMessage("msg_u", t, "work"),
        todoMessage("msg_old", t + 1, [{ content: "Before revert todo", status: "pending" }]),
        userMessage("msg_revert", t + 2, "reverted"),
        todoMessage("msg_new", t + 3, [{ content: "After revert todo", status: "completed" }]),
      ],
    }])
    const revertOutput = await revertHost.run("session_read", { session_id: "ses_todos_revert", include_todos: true })
    expect(revertOutput).toContain("=== Todos ===")
    const revertSection = revertOutput.slice(revertOutput.indexOf("=== Todos ==="))
    expect(revertSection).toContain("[ ] [pending] Before revert todo")
    expect(revertSection).not.toContain("After revert todo")
  })

  test("#given a stored todo snapshot after compaction #when session info and read run #then restored todos fill missing history and active context wins", async () => {
    const t = day("2025-12-20", 10)
    const compaction = unsafeTestValue<V2SessionMessage>({
      id: "msg_compaction",
      type: "compaction",
      status: "completed",
      summary: "Summary without todo history",
      time: { created: t + 2, completed: t + 3 },
    })
    const host = await mounted([
      {
        info: sessionRecord("ses_restored", t),
        messages: [userMessage("msg_u", t, "after compaction"), compaction],
      },
      {
        info: sessionRecord("ses_active_after_snapshot", t),
        messages: [
          userMessage("msg_u2", t, "active"),
          todoMessage("msg_active", t + 1, [{ content: "Active latest todo", status: "pending" }]),
        ],
      },
    ], { config: "default" })
    await host.tools.dispatch("execute.after", todoAfterEvent("ses_restored", [
      { content: "Restored pending todo", status: "pending", priority: "high" },
      { content: "Restored done todo", status: "completed" },
    ], "msg_origin"))
    await host.tools.dispatch("execute.after", todoAfterEvent("ses_active_after_snapshot", [
      { content: "Stale snapshot todo", status: "pending" },
    ], "msg_stale"))

    expect(await host.run("session_info", { session_id: "ses_restored" })).toContain("Has Todos: Yes (2 items)")
    const restoredRead = await host.run("session_read", { session_id: "ses_restored", include_todos: true })
    expect(restoredRead).toContain("=== Todos ===")
    expect(restoredRead).toContain("Restored pending todo")
    expect(restoredRead).toContain("Restored done todo")
    expect(restoredRead).toContain("[ ] [pending]")
    expect(restoredRead).toContain("[x] [completed]")

    expect(await host.run("session_info", { session_id: "ses_active_after_snapshot" }))
      .toContain("Has Todos: Yes (1 items)")
    const activeRead = await host.run("session_read", { session_id: "ses_active_after_snapshot", include_todos: true })
    expect(activeRead).toContain("Active latest todo")
    expect(activeRead).not.toContain("Stale snapshot todo")
  })

  test("#given native todowrite history #when session_info runs #then Has Todos reports latest normalized items and tolerates failures", async () => {
    const t = day("2025-12-20", 10)
    const host = await mounted([
      {
        info: sessionRecord("ses_info_todos", t),
        messages: [
          userMessage("msg_1", t, "hello"),
          todoMessage("msg_todos", t + 1, [
            { content: "Pending item", status: "pending", priority: "high" },
            { content: "Done item", status: "completed" },
          ]),
        ],
      },
      {
        info: sessionRecord("ses_info_empty", t),
        messages: [userMessage("msg_2", t, "hello"), todoMessage("msg_empty", t + 1, [])],
      },
      {
        info: sessionRecord("ses_info_bad", t),
        messages: [userMessage("msg_3", t, "hello"), todoMessage("msg_bad", t + 1, [{ content: "", status: "pending" }])],
      },
      {
        info: unsafeTestValue<V2SessionRecord>({
          ...sessionRecord("ses_info_revert", t),
          revert: { messageID: "msg_revert" },
        }),
        messages: [
          userMessage("msg_4", t, "hello"),
          todoMessage("msg_old", t + 1, [{ content: "Before revert", status: "pending" }]),
          userMessage("msg_revert", t + 2, "reverted"),
          todoMessage("msg_new", t + 3, [{ content: "After revert", status: "completed" }]),
        ],
      },
    ])

    expect(await host.run("session_info", { session_id: "ses_info_todos" })).toContain("Has Todos: Yes (2 items)")
    expect(await host.run("session_info", { session_id: "ses_info_empty" })).toContain("Has Todos: No")
    expect(await host.run("session_info", { session_id: "ses_info_bad" })).toContain("Has Todos: No")
    expect(await host.run("session_info", { session_id: "ses_info_revert" })).toContain("Has Todos: Yes (1 items)")
    expect(await host.run("session_info", { session_id: "ses_info_todos" })).toContain("Has Transcript: No")
  })

  test("passes the caller abort signal to session context reads and reports cancellation", async () => {
    const host = await mounted([
      { info: sessionRecord("ses_abort", 1), messages: [userMessage("m1", 1, "hello")] },
    ])
    const caller = new AbortController()

    const result = await host.run("session_read", { session_id: "ses_abort" }, caller.signal)
    expect(result).toContain("hello")
    expect(host.api.calls.context.at(-1)?.signal).toBe(caller.signal)

    caller.abort(new Error("cancelled by caller"))
    expect(await host.run("session_read", { session_id: "ses_abort" }, caller.signal)).toBe("Error: cancelled by caller")
  })
})
