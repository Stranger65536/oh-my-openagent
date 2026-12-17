import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { CallID, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { buildReminderMessage } from "../hooks/category-skill-reminder/formatter"
import { registerCategorySkillReminder } from "./category-skill-reminder"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>
type ContextMessage = SessionContext["messages"][number]

const defaultSession = "session-fixture"
const reminderMarker = "[Category+Skill Reminder]"

type CompletedOptions = {
  agent?: string | null
  sessionID?: string
  content?: Result["content"]
  result?: Result
  codemode?: boolean
  id?: string
}

function completed(tool: string, options: CompletedOptions = {}): Completed {
  const { agent, sessionID, content, result, codemode, id } = options
  const event: Record<string, unknown> = {
    tool,
    codemode: codemode ?? false,
    sessionID: sessionID ?? defaultSession,
    messageID: "message-fixture",
    id: CallID.make(id ?? "call-fixture"),
    input: {},
    status: "completed",
    result: result ?? { content: content ?? "native output" },
  }
  if (agent !== null) event.agent = Agent.ID.make(agent ?? "Sisyphus")
  return event as unknown as Completed
}

type SkillFixture = {
  id: string
  name: string
  path: string
  description?: string
  content?: string
  autoinvoke?: boolean
}

type HostOptions = {
  directory?: string
  workspaceID?: string
  skills?: SkillFixture[]
  skillList?: (input: unknown) => Promise<unknown>
}

function createHost(options: HostOptions = {}) {
  const directory = options.directory ?? join(tmpdir(), "omo-v2-category-skill-direct")
  const tools = createToolHookTestHost()
  const hooks = createSessionHookTestHost()
  const events = createEventBusTestHost({ directory })
  const skillCalls: unknown[] = []
  const skill = {
    async list(input: unknown) {
      skillCalls.push(input)
      if (options.skillList) return options.skillList(input)
      return { location: { directory }, data: options.skills ?? [] }
    },
  }
  const ctx = {
    tool: tools.tool,
    session: hooks.session,
    event: events,
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    skill,
  } as unknown as Pick<Plugin.Context, "tool" | "session" | "event" | "location" | "skill">
  return { directory, tools, hooks, events, skillCalls, ctx }
}

async function setup(options: HostOptions = {}, config: OhMyOpenCodeConfig | undefined | null = {}) {
  const host = createHost(options)
  const cleanup = await registerCategorySkillReminder(host.ctx, config === null ? undefined : config)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { ...host, cleanup }
}

function userMessage(id: string | undefined, text: string): ContextMessage {
  return unsafeTestValue({ ...(id === undefined ? {} : { id }), role: "user", content: [{ type: "text", text }] })
}

function emptyUserMessage(id: string): ContextMessage {
  return unsafeTestValue({ id, role: "user", content: [] })
}

function assistantMessage(id: string, text: string): ContextMessage {
  return unsafeTestValue({ id, role: "assistant", content: [{ type: "text", text }] })
}

function contextEvent(sessionID: string, messages: SessionContext["messages"], agent = "sisyphus"): SessionContext {
  return unsafeTestValue({
    sessionID,
    agent,
    model: { providerID: "openai", id: "gpt-5.4" },
    system: [],
    messages,
    options: {},
    tools: {},
  })
}

function injectedText(message: ContextMessage | undefined): string {
  if (!message || message.role !== "user") return ""
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
}

function reminderMessages(messages: readonly ContextMessage[]): ContextMessage[] {
  return messages.filter((message) => injectedText(message).includes(reminderMarker))
}

async function useTools(
  tools: ReturnType<typeof createToolHookTestHost>,
  sessionID: string,
  names: readonly string[],
  options: { agent?: string | null; output?: Result } = {},
) {
  const results: Array<Result | undefined> = []
  for (const [index, tool] of names.entries()) {
    const event = completed(tool, {
      sessionID,
      id: `${sessionID}-${index}`,
      ...(options.agent === undefined ? {} : { agent: options.agent }),
      ...(options.output === undefined ? {} : { result: options.output }),
    })
    await tools.dispatch("execute.after", event)
    results.push(event.result)
  }
  return results
}

const originalIsolationEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
  OMO_PROFILE: process.env.OMO_PROFILE,
  OCX_PROFILE: process.env.OCX_PROFILE,
} as const

function isolateHome(directory: string): () => void {
  const home = join(directory, "home")
  mkdirSync(home, { recursive: true })
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.OPENCODE_CONFIG_DIR
  delete process.env.OMO_PROFILE
  delete process.env.OCX_PROFILE
  return () => {
    for (const name of Object.keys(originalIsolationEnv) as Array<keyof typeof originalIsolationEnv>) {
      const value = originalIsolationEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function serverFixture(options: { config?: unknown; experimentalV2?: boolean; workspaceID?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-category-skill-server-"))
  const directory = join(root, "project")
  mkdirSync(join(directory, ".omo"), { recursive: true })
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(options.config ?? { "[opencode]": {} }))
  const restoreHome = isolateHome(root)
  onTestFinished(() => {
    restoreHome()
    rmSync(root, { recursive: true, force: true })
  })
  const tools = createToolHookTestHost()
  const hooks = createSessionHookTestHost()
  const events = createEventBusTestHost({ directory })
  const context = {
    app: { version: "2.5.1" },
    options:
      options.experimentalV2 === undefined ? { experimentalV2: true } : { experimentalV2: options.experimentalV2 },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: {
      ...hooks.session,
      async get({ sessionID }: { sessionID: string }) {
        return unsafeTestValue({
          id: sessionID,
          time: { created: 1, updated: 1 },
          cost: 0,
          tokens: {},
          location: { directory },
        })
      },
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
    skill: {
      async list() {
        return {
          location: { directory },
          data: [
            { id: "opencode", name: "OpenCode", path: "skill://opencode/SKILL.md", content: "builtin" },
            {
              id: "qa-custom",
              name: "qa-custom",
              path: join(directory, ".opencode", "skills", "qa-custom", "SKILL.md"),
              content: "custom",
            },
          ],
        }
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
  return { directory, tools, hooks, events, context }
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

describe("OpenCode 2 preview category skill reminder", () => {
  test.each([
    "sisyphus",
    "Sisyphus - ultraworker",
    "sisyphus-junior",
    "Sisyphus-Junior",
    "atlas",
    "Atlas - Plan Executor",
    "SISYPHUS",
    "my-sisyphus-agent",
    "atlas-custom",
    "1|Sisyphus - ultraworker",
  ])(
    "#given target agent %s #when three work tools complete #then one reminder is injected before the latest user message",
    async (agent) => {
      const { tools, hooks, skillCalls, directory } = await setup({
        skills: [
          { id: "frontend", name: "frontend", path: "skill://frontend/SKILL.md" },
          { id: "react-19", name: "react-19", path: join(tmpdir(), "react-19", "SKILL.md") },
        ],
      })
      const sessionID = `target-${agent}`
      const outputs = await useTools(tools, sessionID, ["edit", "bash", "write"], { agent })
      expect(outputs.map((result) => result?.content)).toEqual(["native output", "native output", "native output"])

      const original = userMessage("msg_latest", "continue working")
      const messages = [assistantMessage("msg_old", "earlier"), original]
      const snapshot = structuredClone(original)
      await hooks.dispatch("context", contextEvent(sessionID, messages))

      expect(reminderMessages(messages)).toHaveLength(1)
      const injected = messages[1]
      expect(injected?.role).toBe("user")
      expect(injected && "id" in injected ? injected.id : undefined).toBeUndefined()
      expect(injected && "metadata" in injected ? injected.metadata : undefined).toBeUndefined()
      expect(injectedText(injected)).toBe(
        buildReminderMessage([
          { name: "frontend", description: "", location: "plugin" },
          { name: "react-19", description: "", location: "user" },
        ]),
      )
      expect(messages[2]).toBe(original)
      expect(messages[2]).toEqual(snapshot)
      expect(skillCalls).toContainEqual({ location: { directory } })

      await hooks.dispatch("context", contextEvent(sessionID, messages))
      expect(reminderMessages(messages)).toHaveLength(1)

      await useTools(tools, sessionID, ["edit", "edit", "edit"], { agent })
      const next = [userMessage("msg_next", "next request")]
      await hooks.dispatch("context", contextEvent(sessionID, next))
      expect(reminderMessages(next)).toHaveLength(0)
    },
  )

  test.each(["build", "librarian", "explore", "hephaestus", "prometheus", ""])(
    "#given non-target agent %s #when three work tools complete #then no reminder is queued",
    async (agent) => {
      const { tools, hooks } = await setup()
      const sessionID = `non-target-${agent}`
      await useTools(tools, sessionID, ["edit", "edit", "edit"], { agent })
      const messages = [userMessage("msg", "continue")]
      await hooks.dispatch("context", contextEvent(sessionID, messages))
      expect(reminderMessages(messages)).toHaveLength(0)
      expect(messages).toHaveLength(1)
    },
  )

  test("#given a missing agent #when three work tools complete #then no reminder is queued", async () => {
    const { tools, hooks } = await setup()
    const sessionID = "missing-agent"
    await useTools(tools, sessionID, ["edit", "edit", "edit"], { agent: null })
    const messages = [userMessage("msg", "continue")]
    await hooks.dispatch("context", contextEvent(sessionID, messages))
    expect(reminderMessages(messages)).toHaveLength(0)
  })

  test("#given mixed tools and mixed-case names #when fewer than three eligible tools complete #then no reminder is queued", async () => {
    const { tools, hooks } = await setup()
    const sessionID = "mixed-tools"
    await useTools(tools, sessionID, ["edit", "lsp_goto_definition", "read", "lsp_symbols"], { agent: "Sisyphus" })
    const messages = [userMessage("msg", "continue")]
    await hooks.dispatch("context", contextEvent(sessionID, messages))
    expect(reminderMessages(messages)).toHaveLength(0)

    const countedSession = "case-count"
    await useTools(tools, countedSession, ["EDIT", "Edit", "edit"], { agent: "Sisyphus" })
    const counted = [userMessage("msg", "continue counted")]
    await hooks.dispatch("context", contextEvent(countedSession, counted))
    expect(reminderMessages(counted)).toHaveLength(1)
  })

  test.each([
    { delegationTool: "task", order: "before", tools: ["task", "edit", "edit", "edit"] },
    { delegationTool: "task", order: "after", tools: ["edit", "edit", "edit", "task"] },
    { delegationTool: "call_omo_agent", order: "before", tools: ["call_omo_agent", "edit", "edit", "edit"] },
    { delegationTool: "call_omo_agent", order: "after", tools: ["edit", "edit", "edit", "call_omo_agent"] },
    { delegationTool: "TASK", order: "mixed-case", tools: ["edit", "edit", "TASK", "edit"] },
  ])(
    "#given $delegationTool completes $order the threshold #when context runs #then no reminder is injected",
    async ({ tools: names }) => {
      const { tools, hooks } = await setup()
      const sessionID = `delegation-${names.join("-")}`
      await useTools(tools, sessionID, names, { agent: "Sisyphus" })
      const messages = [userMessage("msg", "continue")]
      await hooks.dispatch("context", contextEvent(sessionID, messages))
      expect(reminderMessages(messages)).toHaveLength(0)
    },
  )

  test("#given a queued reminder #when a delegation tool completes before the request #then the pending reminder is cleared", async () => {
    const { tools, hooks } = await setup()
    const sessionID = "queued-then-delegated"
    await useTools(tools, sessionID, ["edit", "edit", "edit"], { agent: "Sisyphus" })
    await useTools(tools, sessionID, ["task"], { agent: "Sisyphus" })
    const messages = [userMessage("msg", "continue")]
    await hooks.dispatch("context", contextEvent(sessionID, messages))
    expect(reminderMessages(messages)).toHaveLength(0)
  })

  test("#given a queued reminder and no real user text #when context retries #then pending is retained until real text arrives", async () => {
    const { tools, hooks } = await setup()
    const sessionID = "pending-without-text"
    await useTools(tools, sessionID, ["read", "grep", "glob"], { agent: "Sisyphus" })
    await hooks.dispatch("context", contextEvent(sessionID, []))
    const empty = [emptyUserMessage("msg_empty")]
    await hooks.dispatch("context", contextEvent(sessionID, empty))
    const internal = [userMessage("msg_internal", "<!-- OMO_INTERNAL_INITIATOR --> internal context")]
    await hooks.dispatch("context", contextEvent(sessionID, internal))
    expect(reminderMessages(empty)).toHaveLength(0)
    expect(reminderMessages(internal)).toHaveLength(0)

    const real = [userMessage("msg_real", "real user text")]
    await hooks.dispatch("context", contextEvent(sessionID, real))
    expect(reminderMessages(real)).toHaveLength(1)
  })

  test("#given multiple real and internal user messages #when a reminder is pending #then it is inserted before the latest real user message", async () => {
    const { tools, hooks } = await setup()
    const sessionID = "latest-real-message"
    await useTools(tools, sessionID, ["edit", "write", "bash"], { agent: "Sisyphus" })
    const older = userMessage("msg_old", "older real text")
    const assistant = assistantMessage("msg_assistant", "answer")
    const latest = userMessage("msg_latest", "latest real text")
    const internalTail = userMessage("msg_tail", "<!-- OMO_INTERNAL_INITIATOR --> tail")
    const messages = [older, assistant, latest, internalTail]

    await hooks.dispatch("context", contextEvent(sessionID, messages))
    await hooks.dispatch("context", contextEvent(sessionID, messages))

    expect(reminderMessages(messages)).toHaveLength(1)
    expect(messages[0]).toBe(older)
    expect(messages[1]).toBe(assistant)
    expect(messages[2] && "id" in messages[2] ? messages[2].id : undefined).toBeUndefined()
    expect(injectedText(messages[2])).toContain(reminderMarker)
    expect(messages[3]).toBe(latest)
    expect(messages[4]).toBe(internalTail)
  })

  test("#given a reminder is injected #when tools and contexts repeat #then the reminder appears only once per session", async () => {
    const { tools, hooks } = await setup()
    const sessionID = "once-session"
    await useTools(tools, sessionID, ["edit", "edit", "edit"], { agent: "Sisyphus" })
    const first = [userMessage("msg_first", "first continuation")]
    await hooks.dispatch("context", contextEvent(sessionID, first))
    const injected = reminderMessages(first)[0]
    const bytes = JSON.stringify(injected)
    await hooks.dispatch("context", contextEvent(sessionID, first))

    await useTools(tools, sessionID, ["edit", "edit", "edit"], { agent: "Sisyphus" })
    const second = [userMessage("msg_second", "second continuation")]
    await hooks.dispatch("context", contextEvent(sessionID, second))
    expect(reminderMessages(first)).toHaveLength(1)
    expect(JSON.stringify(reminderMessages(first)[0])).toBe(bytes)
    expect(reminderMessages(second)).toHaveLength(0)
  })

  test("#given skill list results #when the reminder is formatted #then builtin and custom skills match the V1 formatter", async () => {
    const cases = [
      {
        label: "built-in skills",
        skills: [
          { id: "frontend", name: "frontend", path: "skill://frontend/SKILL.md" },
          { id: "git-master", name: "git-master", path: "skill://git-master/SKILL.md" },
        ],
        available: [
          { name: "frontend", description: "", location: "plugin" as const },
          { name: "git-master", description: "", location: "plugin" as const },
        ],
      },
      {
        label: "custom skills",
        skills: [
          { id: "frontend", name: "frontend", path: "skill://frontend/SKILL.md" },
          { id: "react-19", name: "react-19", path: join(tmpdir(), "react-19", "SKILL.md") },
        ],
        available: [
          { name: "frontend", description: "", location: "plugin" as const },
          { name: "react-19", description: "", location: "user" as const },
        ],
      },
      {
        label: "no skills",
        skills: [],
        available: [],
      },
      {
        label: "more than eight skills",
        skills: Array.from({ length: 10 }, (_, index) => ({
          id: `custom-${index}`,
          name: `custom-${index}`,
          path: join(tmpdir(), `custom-${index}`, "SKILL.md"),
        })),
        available: Array.from({ length: 10 }, (_, index) => ({
          name: `custom-${index}`,
          description: "",
          location: "user" as const,
        })),
      },
    ] as const
    for (const spec of cases) {
      const { tools, hooks } = await setup({ skills: [...spec.skills] })
      const sessionID = `skills-${spec.label}`
      await useTools(tools, sessionID, ["read", "read", "read"], { agent: "Sisyphus" })
      const messages = [userMessage("msg", "continue")]
      await hooks.dispatch("context", contextEvent(sessionID, messages))
      const text = injectedText(reminderMessages(messages)[0])
      expect(text, spec.label).toBe(buildReminderMessage([...spec.available]))
    }
  })

  test("#given the skill list read fails #when context runs #then the reminder falls back to (none) and the request is unchanged otherwise", async () => {
    const { tools, hooks } = await setup({
      skillList: async () => {
        throw new Error("skill list failed")
      },
    })
    const sessionID = "skills-failure"
    await useTools(tools, sessionID, ["read", "read", "read"], { agent: "Sisyphus" })
    const messages = [userMessage("msg", "continue")]
    await hooks.dispatch("context", contextEvent(sessionID, messages))
    expect(reminderMessages(messages)).toHaveLength(1)
    const text = injectedText(reminderMessages(messages)[0])
    expect(text).toBe(buildReminderMessage([]))
  })

  test("#given malformed skill list output #when context runs #then the reminder falls back to (none)", async () => {
    const { tools, hooks } = await setup({ skillList: async () => ({ data: null }) })
    const sessionID = "skills-malformed"
    await useTools(tools, sessionID, ["read", "read", "read"], { agent: "Sisyphus" })
    const messages = [userMessage("msg", "continue")]
    await hooks.dispatch("context", contextEvent(sessionID, messages))
    const text = injectedText(reminderMessages(messages)[0])
    expect(text).toBe(buildReminderMessage([]))
  })

  test("#given a reminder is pending #when the session is deleted #then pending state and counts are cleared", async () => {
    const { tools, hooks, events } = await setup()
    const sessionID = "delete-session"
    await useTools(tools, sessionID, ["edit", "edit", "edit"], { agent: "Sisyphus" })
    await events.emitAndWait({ type: "session.deleted", data: { sessionID } })
    const cleared = [userMessage("msg_after", "after deletion")]
    await hooks.dispatch("context", contextEvent(sessionID, cleared))
    expect(reminderMessages(cleared)).toHaveLength(0)

    await useTools(tools, sessionID, ["edit", "edit", "edit"], { agent: "Sisyphus" })
    const fresh = [userMessage("msg_fresh", "after fresh threshold")]
    await hooks.dispatch("context", contextEvent(sessionID, fresh))
    expect(reminderMessages(fresh)).toHaveLength(1)
  })

  test("#given a session is evicted from the 256-session bound #when it returns #then its state is fresh", async () => {
    const { tools, hooks } = await setup()
    await useTools(tools, "session-evicted", ["edit", "edit"], { agent: "Sisyphus" })
    for (let index = 0; index < 256; index += 1) {
      await useTools(tools, `session-other-${index}`, ["read"], { agent: "Sisyphus" })
    }
    await useTools(tools, "session-evicted", ["edit"], { agent: "Sisyphus" })
    const notYet = [userMessage("msg_not_yet", "continue")]
    await hooks.dispatch("context", contextEvent("session-evicted", notYet))
    expect(reminderMessages(notYet)).toHaveLength(0)

    await useTools(tools, "session-evicted", ["edit", "edit"], { agent: "Sisyphus" })
    const fresh = [userMessage("msg_fresh", "continue fresh")]
    await hooks.dispatch("context", contextEvent("session-evicted", fresh))
    expect(reminderMessages(fresh)).toHaveLength(1)
  })

  test("#given direct registration gates #when config is missing, disabled, or non-local #then no hooks register", async () => {
    const disabled = await setup({}, { disabled_hooks: ["category-skill-reminder"] })
    expect(disabled.cleanup).toBeUndefined()
    expect(disabled.tools.registered("execute.after")).toBe(0)
    expect(disabled.events.subscriberCount()).toBe(0)

    const differentlyCased = await setup({}, { disabled_hooks: ["CATEGORY-SKILL-REMINDER"] })
    expect(differentlyCased.cleanup).toBeDefined()
    expect(differentlyCased.tools.registered("execute.after")).toBe(1)

    const workspace = await setup({ workspaceID: "wrk_fixture" })
    expect(workspace.cleanup).toBeUndefined()
    expect(workspace.tools.registered("execute.after")).toBe(0)

    const missing = await setup({}, null)
    expect(missing.cleanup).toBeUndefined()
  })

  test("#given server-entry #when preview, disabled hook, invalid config, or workspace gates apply #then the reminder follows the gate", async () => {
    const cases = [
      { label: "preview on", options: {}, active: true },
      { label: "preview off", options: { experimentalV2: false }, active: false },
      {
        label: "hook disabled",
        options: { config: { "[opencode]": { disabled_hooks: ["category-skill-reminder"] } } },
        active: false,
      },
      {
        label: "invalid config",
        options: { config: { "[opencode]": { disabled_hooks: "category-skill-reminder" } } },
        active: false,
      },
      { label: "non-local workspace", options: { workspaceID: "wrk_fixture" }, active: false },
    ] as const
    for (const spec of cases) {
      const host = await mounted(spec.options)
      const sessionID = `server-${spec.label}`
      await useTools(host.tools, sessionID, ["edit", "edit", "edit"], { agent: "Sisyphus" })
      const messages = [userMessage("msg", "continue")]
      await host.hooks.dispatch("context", contextEvent(sessionID, messages))
      expect(reminderMessages(messages).length, spec.label).toBe(spec.active ? 1 : 0)
      await host.cleanup()
    }
  })

  test("#given the server registration #when cleanup runs #then the hooks are removed and late results stay untouched", async () => {
    const host = await mounted()
    const sessionID = "server-cleanup"
    await useTools(host.tools, sessionID, ["edit", "edit", "edit"], { agent: "Sisyphus" })
    await host.cleanup()
    const messages = [userMessage("msg", "continue")]
    await host.hooks.dispatch("context", contextEvent(sessionID, messages))
    expect(reminderMessages(messages)).toHaveLength(0)
    expect(host.events.subscriberCount()).toBe(0)
  })

  test("#given a direct registration #when cleanup runs twice #then cleanup is idempotent and hooks are removed", async () => {
    const { tools, hooks, events, cleanup } = await setup()
    await cleanup?.()
    await cleanup?.()
    expect(tools.registered("execute.after")).toBe(0)
    expect(events.subscriberCount()).toBe(0)
    await useTools(tools, "late", ["edit", "edit", "edit"], { agent: "Sisyphus" })
    const messages = [userMessage("msg", "continue")]
    await hooks.dispatch("context", contextEvent("late", messages))
    expect(reminderMessages(messages)).toHaveLength(0)
  })

  test("#given context hook registration fails after the tool hook #when registering #then the tool hook is rolled back and no subscriptions remain", async () => {
    const host = createHost()
    const failure = new Error("context registration failed")
    const hook: Plugin.Context["session"]["hook"] = async () => {
      throw failure
    }
    const ctx = {
      ...host.ctx,
      session: { ...host.hooks.session, hook },
    } as Pick<Plugin.Context, "tool" | "session" | "event" | "location" | "skill">

    await expect(registerCategorySkillReminder(ctx, {})).rejects.toBe(failure)
    expect(host.events.subscriberCount()).toBe(0)
    expect(host.tools.registered("execute.after")).toBe(0)
  })

  test("#given a disposal failure #when cleanup runs #then it aggregates errors, still closes the observer, and stays idempotent", async () => {
    const host = createHost()
    let disposeCalls = 0
    const failure = new Error("fixture dispose failure")
    const toolHook = host.tools.tool.hook
    const sessionHook = host.hooks.session.hook
    const tools = {
      ...host.tools.tool,
      async hook(name: "execute.after", handler: (event: AfterEvent) => void) {
        const registration = await toolHook(name, handler)
        return {
          async dispose() {
            disposeCalls += 1
            await registration.dispose()
            throw failure
          },
        }
      },
    }
    const session = {
      ...host.hooks.session,
      async hook(name: "context", handler: (event: SessionContext) => void) {
        return sessionHook(name, handler)
      },
    }
    const ctx = { ...host.ctx, tool: tools, session } as unknown as Pick<
      Plugin.Context,
      "tool" | "session" | "event" | "location" | "skill"
    >
    const cleanup = await registerCategorySkillReminder(ctx, {})

    const firstCleanup = cleanup?.()
    const secondCleanup = cleanup?.()
    await expect(firstCleanup).rejects.toBeInstanceOf(AggregateError)
    await expect(firstCleanup).rejects.toMatchObject({ errors: [failure] })
    await expect(secondCleanup).resolves.toBeUndefined()
    expect(disposeCalls).toBe(1)
    expect(host.events.subscriberCount()).toBe(0)
    expect(host.tools.registered("execute.after")).toBe(0)
  })
})
