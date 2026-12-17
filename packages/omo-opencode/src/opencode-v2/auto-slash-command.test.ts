import { afterEach, beforeEach, describe, expect, onTestFinished, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionPrompt } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import type { LoadedSkill } from "../features/opencode-skill-loader"
import * as skillContext from "../plugin/skill-context"
import { registerAutoSlashCommand } from "./auto-slash-command"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

const ENV_KEYS = ["CLAUDE_CONFIG_DIR", "CLAUDE_PLUGINS_HOME", "CLAUDE_SETTINGS_PATH", "OPENCODE_CONFIG_DIR"] as const
type EnvKey = (typeof ENV_KEYS)[number]
type EnvSnapshot = Record<EnvKey, string | undefined>

const OPEN_TAG = "<auto-slash-command>"
const CLOSE_TAG = "</auto-slash-command>"
const sessionA = "ses_auto_slash_a" as SessionPrompt["sessionID"]
const sessionB = "ses_auto_slash_b" as SessionPrompt["sessionID"]
let messageSequence = 0

function nextMessageID(): SessionPrompt["messageID"] {
  return `msg_auto_slash_${++messageSequence}` as SessionPrompt["messageID"]
}

function promptEvent(
  text: string,
  options: {
    sessionID?: SessionPrompt["sessionID"]
    messageID?: SessionPrompt["messageID"]
    prompt?: Record<string, unknown>
  } = {},
): SessionPrompt {
  return {
    sessionID: options.sessionID ?? sessionA,
    messageID: options.messageID ?? nextMessageID(),
    prompt: { text, ...options.prompt },
    delivery: "queue",
  } as SessionPrompt
}

let envSnapshot: EnvSnapshot
let envRoot = ""

beforeEach(() => {
  envSnapshot = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])) as EnvSnapshot
  envRoot = mkdtempSync(join(tmpdir(), "omo-v2-auto-slash-env-"))
  mkdirSync(join(envRoot, "claude"), { recursive: true })
  mkdirSync(join(envRoot, "opencode"), { recursive: true })
  process.env.CLAUDE_CONFIG_DIR = join(envRoot, "claude")
  process.env.CLAUDE_PLUGINS_HOME = join(envRoot, "claude", "plugins")
  process.env.CLAUDE_SETTINGS_PATH = join(envRoot, "claude", "settings.json")
  process.env.OPENCODE_CONFIG_DIR = join(envRoot, "opencode")
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (envSnapshot[key] === undefined) delete process.env[key]
    else process.env[key] = envSnapshot[key]
  }
  if (envRoot) rmSync(envRoot, { recursive: true, force: true })
})

function createProject(): { root: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-auto-slash-"))
  const project = join(root, "project")
  mkdirSync(join(project, ".omo"), { recursive: true })
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return { root, project }
}

function mockSkills(skills: LoadedSkill[]) {
  const spy = spyOn(skillContext, "createSkillContext").mockResolvedValue(
    unsafeTestValue({
      mergedSkills: skills,
      availableSkills: [],
      browserProvider: "playwright",
      disabledSkills: new Set(),
    }),
  )
  onTestFinished(() => spy.mockRestore())
  return spy
}

function skill(name: string, template: string, agent?: string): LoadedSkill {
  return {
    name,
    path: join(tmpdir(), name, "SKILL.md"),
    definition: { name, description: `Skill ${name}`, template, ...(agent ? { agent } : {}) },
    scope: "user",
  }
}

function createHost(
  directory: string,
  options: { workspaceID?: string; sessionAgent?: string | (() => Promise<string | undefined>) } = {},
) {
  const hooks = createSessionHookTestHost()
  const events = createEventBusTestHost({ directory })
  const getSession = async () => {
    const agent = typeof options.sessionAgent === "function" ? await options.sessionAgent() : options.sessionAgent
    return unsafeTestValue({ agent })
  }
  const context = unsafeTestValue<Pick<Plugin.Context, "location" | "session" | "event">>({
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    session: { ...hooks.session, get: getSession },
    event: events.event,
  })
  return { hooks, events, context }
}

async function setup(
  options: {
    directory?: string
    config?: OhMyOpenCodeConfig | undefined
    workspaceID?: string
    sessionAgent?: string | (() => Promise<string | undefined>)
    skills?: LoadedSkill[]
  } = {},
) {
  const { project } = options.directory ? { project: options.directory } : createProject()
  const spy = mockSkills(options.skills ?? [])
  const host = createHost(project, options)
  const cleanup = await registerAutoSlashCommand(host.context, "config" in options ? options.config : {})
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { project, spy, ...host, cleanup }
}

describe("OpenCode 2 preview auto slash command", () => {
  test("#given a builtin slash prompt #when the prompt hook runs #then it expands the tagged V1 template", async () => {
    const { hooks } = await setup()
    const event = promptEvent("/refactor src/app.ts")

    await hooks.dispatch("prompt", event)

    expect(event.prompt.text).toStartWith(`${OPEN_TAG}\n`)
    expect(event.prompt.text).toContain("src/app.ts")
    expect(event.prompt.text).toEndWith(`\n${CLOSE_TAG}`)
  })

  test("#given a project .opencode command #when the prompt hook runs #then it expands with literal arguments", async () => {
    const { project, hooks } = await setup()
    const commandDir = join(project, ".opencode", "commands")
    mkdirSync(commandDir, { recursive: true })
    writeFileSync(
      join(commandDir, "qa-v2-command.md"),
      "---\ndescription: QA command\n---\nRun $ARGUMENTS literally.\n",
    )
    const args = `"two words" & <tag> $ARGUMENTS $SESSION_ID`
    const event = promptEvent(`/qa-v2-command ${args}`)

    await hooks.dispatch("prompt", event)

    expect(event.prompt.text).toStartWith(`${OPEN_TAG}\n`)
    expect(event.prompt.text).toContain(`Run ${args} literally.`)
    expect(event.prompt.text).toEndWith(`\n${CLOSE_TAG}`)
  })

  test("#given a project .claude command #when the prompt hook runs #then it expands and appends the user request", async () => {
    const { project, hooks } = await setup()
    const commandDir = join(project, ".claude", "commands")
    mkdirSync(commandDir, { recursive: true })
    writeFileSync(join(commandDir, "qa-v2-claude.md"), "---\ndescription: QA claude\n---\nClaude template.\n")
    const event = promptEvent("/qa-v2-claude keep this literal")

    await hooks.dispatch("prompt", event)

    expect(event.prompt.text).toStartWith(`${OPEN_TAG}\n`)
    expect(event.prompt.text).toContain("Claude template.")
    expect(event.prompt.text).toContain("keep this literal")
    expect(event.prompt.text).toEndWith(`\n${CLOSE_TAG}`)
  })

  test("#given a discovered skill #when its name is used as a slash prompt #then the skill template expands", async () => {
    const { hooks, spy } = await setup({ skills: [skill("qa-v2-skill", "Skill body for $ARGUMENTS")] })
    const event = promptEvent("/qa-v2-skill literal args")

    await hooks.dispatch("prompt", event)

    expect(spy).toHaveBeenCalledTimes(1)
    expect(event.prompt.text).toStartWith(`${OPEN_TAG}\n`)
    expect(event.prompt.text).toContain("Skill body for literal args")
    expect(event.prompt.text).toEndWith(`\n${CLOSE_TAG}`)
  })

  test("#given a restricted skill and matching or mismatched session agent #when the prompt hook runs #then only the matching agent expands", async () => {
    const restricted = skill("qa-v2-restricted", "Restricted body", "hephaestus")
    const matching = await setup({ skills: [restricted], sessionAgent: "hephaestus" })
    const allowed = promptEvent("/qa-v2-restricted")
    await matching.hooks.dispatch("prompt", allowed)
    expect(allowed.prompt.text).toContain("Restricted body")

    const mismatch = await setup({ skills: [restricted], sessionAgent: "build" })
    const blocked = promptEvent("/qa-v2-restricted")
    await mismatch.hooks.dispatch("prompt", blocked)
    expect(blocked.prompt.text).toBe("/qa-v2-restricted")
  })

  test("#given attachments alongside a slash prompt #when the hook expands #then other prompt fields are preserved", async () => {
    const { hooks } = await setup()
    const files = [{ uri: "file:///fixture.txt" }]
    const agents = [{ name: "explore" }]
    const event = promptEvent("/refactor target", { prompt: { files, agents } })

    await hooks.dispatch("prompt", event)

    expect(event.prompt.text).toStartWith(`${OPEN_TAG}\n`)
    expect(event.prompt.text).toContain("target")
    expect(event.prompt.files).toBe(files)
    expect(event.prompt.agents).toBe(agents)
  })

  test("#given an unknown slash command #when the prompt hook runs #then the prompt stays unchanged", async () => {
    const { hooks } = await setup()
    const event = promptEvent("/qa-v2-does-not-exist-xyz arg")

    await hooks.dispatch("prompt", event)

    expect(event.prompt.text).toBe("/qa-v2-does-not-exist-xyz arg")
  })

  test.each([
    { label: "already tagged", text: `${OPEN_TAG}\n# /refactor Command\n${CLOSE_TAG}` },
    { label: "system directive", text: "[SYSTEM DIRECTIVE: OH-MY-OPENCODE - TODO CONTINUATION] /refactor" },
    { label: "internal marker", text: "/refactor <!-- OMO_INTERNAL_INITIATOR -->" },
    { label: "code block", text: "```\n/refactor\n```" },
    { label: "excluded command", text: "/ralph-loop continue" },
    { label: "excluded ulw loop", text: "/ulw-loop" },
    { label: "stop continuation", text: "/stop-continuation" },
    { label: "plain text", text: "Just regular text" },
    { label: "slash in the middle", text: "Please run /refactor later" },
    { label: "empty text", text: "" },
  ])("#given $label #when the prompt hook runs #then it leaves the prompt untouched", async ({ text }) => {
    const { hooks, spy } = await setup()
    const event = promptEvent(text)

    await hooks.dispatch("prompt", event)

    expect(event.prompt.text).toBe(text)
    expect(spy).not.toHaveBeenCalled()
  })

  test("#given the same session and message ID #when the prompt hook runs twice #then it expands once", async () => {
    const { hooks } = await setup()
    const messageID = nextMessageID()
    const first = promptEvent("/refactor first", { messageID })
    const second = promptEvent("/refactor first", { messageID })

    await hooks.dispatch("prompt", first)
    await hooks.dispatch("prompt", second)

    expect(first.prompt.text.startsWith(OPEN_TAG)).toBe(true)
    expect(second.prompt.text).toBe("/refactor first")
  })

  test("#given concurrent prompts with the same session and message ID #when both run #then only one expands", async () => {
    const { hooks } = await setup({ sessionAgent: async () => "build" })
    const messageID = nextMessageID()
    const first = promptEvent("/refactor concurrent", { messageID })
    const second = promptEvent("/refactor concurrent", { messageID })

    await Promise.all([hooks.dispatch("prompt", first), hooks.dispatch("prompt", second)])

    expect([first.prompt.text, second.prompt.text].filter((text) => text.startsWith(OPEN_TAG))).toHaveLength(1)
  })

  test("#given a different message ID in the same session #when the same command repeats #then it expands again", async () => {
    const { hooks } = await setup()
    const first = promptEvent("/refactor one")
    const second = promptEvent("/refactor two")

    await hooks.dispatch("prompt", first)
    await hooks.dispatch("prompt", second)

    expect(first.prompt.text.startsWith(OPEN_TAG)).toBe(true)
    expect(first.prompt.text).toContain("one")
    expect(second.prompt.text.startsWith(OPEN_TAG)).toBe(true)
    expect(second.prompt.text).toContain("two")
  })

  test("#given a session deletion #when the same session and message ID are dispatched again #then dedupe state is cleared", async () => {
    const { hooks, events } = await setup()
    const messageID = nextMessageID()
    const first = promptEvent("/refactor before delete", { messageID })
    await hooks.dispatch("prompt", first)

    await events.emitAndWait({ type: "session.deleted", data: { sessionID: sessionA } })

    const second = promptEvent("/refactor after delete", { messageID })
    await hooks.dispatch("prompt", second)
    expect(second.prompt.text).toContain("after delete")
  })

  test("#given a deletion for another directory #when it arrives #then dedupe state for this workspace remains", async () => {
    const { hooks, events } = await setup()
    const messageID = nextMessageID()
    await hooks.dispatch("prompt", promptEvent("/refactor first", { messageID }))

    await events.emitAndWait(
      { type: "session.deleted", data: { sessionID: sessionA } },
      { directory: join(tmpdir(), "other-project") },
    )

    const second = promptEvent("/refactor second", { messageID })
    await hooks.dispatch("prompt", second)
    expect(second.prompt.text).toBe("/refactor second")
  })

  test("#given a session deletion for another session #when the original session repeats #then its dedupe state remains", async () => {
    const { hooks, events } = await setup()
    const messageID = nextMessageID()
    await hooks.dispatch("prompt", promptEvent("/refactor first", { sessionID: sessionA, messageID }))

    await events.emitAndWait({ type: "session.deleted", data: { sessionID: sessionB } })

    const second = promptEvent("/refactor second", { sessionID: sessionA, messageID })
    await hooks.dispatch("prompt", second)
    expect(second.prompt.text).toBe("/refactor second")
  })

  test.each([
    { label: "missing config", config: undefined },
    { label: "disabled hook", config: { disabled_hooks: ["auto-slash-command"] } },
    { label: "unrelated disabled hook", config: { disabled_hooks: ["keyword-detector"] }, active: true },
    { label: "workspace sandbox", config: {}, workspaceID: "wrk_fixture" },
  ])(
    "#given $label #when registered #then gating follows the V1 hook name",
    async ({ config, active, workspaceID }) => {
      const { project } = createProject()
      mockSkills([])
      const host = createHost(project, { workspaceID })
      const cleanup = await registerAutoSlashCommand(host.context, config as OhMyOpenCodeConfig | undefined)
      onTestFinished(async () => {
        await cleanup?.()
      })
      const event = promptEvent("/refactor gated")

      await host.hooks.dispatch("prompt", event)

      expect(event.prompt.text.startsWith(OPEN_TAG)).toBe(active === true)
    },
  )

  test("#given cleanup #when called twice #then it is idempotent and removes the prompt hook", async () => {
    const { hooks, cleanup } = await setup()
    expect(cleanup).toBeDefined()

    await cleanup?.()
    await cleanup?.()

    const event = promptEvent("/refactor after cleanup")
    await hooks.dispatch("prompt", event)
    expect(event.prompt.text).toBe("/refactor after cleanup")
  })

  test("#given hook registration fails #when setup runs #then it rolls back and rejects", async () => {
    const { project } = createProject()
    mockSkills([])
    const events = createEventBusTestHost({ directory: project })
    const context = unsafeTestValue<Pick<Plugin.Context, "location" | "session" | "event">>({
      location: { directory: project },
      session: {
        async hook() {
          throw new Error("hook registration failed")
        },
      },
      event: events.event,
    })

    await expect(registerAutoSlashCommand(context, {})).rejects.toThrow("hook registration failed")
    expect(events.subscriberCount()).toBe(0)
  })
})

function serverFixture(options: { config?: unknown; experimentalV2?: boolean; workspaceID?: string } = {}) {
  const { project } = createProject()
  writeFileSync(join(project, ".omo", "omo.json"), JSON.stringify(options.config ?? { "[opencode]": {} }))
  const hooks = createSessionHookTestHost()
  const tools = createToolHookTestHost()
  const events = createEventBusTestHost({ directory: project })
  const context = unsafeTestValue<Plugin.Context>({
    app: { version: "2.5.1" },
    options:
      options.experimentalV2 === undefined ? { experimentalV2: true } : { experimentalV2: options.experimentalV2 },
    location: { directory: project, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: {
      ...hooks.session,
      async get() {
        return unsafeTestValue({ agent: "build" })
      },
      prompt() {
        throw new Error("Unexpected plugin prompt admission")
      },
      synthetic() {
        throw new Error("Unexpected plugin synthetic admission")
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
    event: events.event,
  })
  return { project, hooks, tools, events, context }
}

async function mountedServer(options: Parameters<typeof serverFixture>[0] = {}) {
  const host = serverFixture(options)
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { ...host, cleanup }
}

describe("OpenCode 2 preview auto slash command server registration", () => {
  test("#given preview on and a valid config #when a raw slash prompt is admitted #then the production server expands it", async () => {
    const spy = spyOn(skillContext, "createSkillContext").mockResolvedValue(
      unsafeTestValue({
        mergedSkills: [],
        availableSkills: [],
        browserProvider: "playwright",
        disabledSkills: new Set(),
      }),
    )
    onTestFinished(() => spy.mockRestore())
    const { hooks } = await mountedServer()
    const event = promptEvent("/refactor production")

    await hooks.dispatch("prompt", event)

    expect(event.prompt.text).toStartWith(`${OPEN_TAG}\n`)
    expect(event.prompt.text).toContain("production")
    expect(event.prompt.text).toEndWith(`\n${CLOSE_TAG}`)
  })

  test.each([
    { label: "preview off", config: { "[opencode]": {} }, experimentalV2: false },
    { label: "disabled hook", config: { "[opencode]": { disabled_hooks: ["auto-slash-command"] } } },
    { label: "invalid config", config: { "[opencode]": { disabled_hooks: "auto-slash-command" } } },
    { label: "workspace sandbox", config: { "[opencode]": {} }, workspaceID: "wrk_fixture" },
  ])(
    "#given $label #when a raw slash prompt is admitted #then the production server leaves it unchanged",
    async ({ config, experimentalV2, workspaceID }) => {
      const spy = spyOn(skillContext, "createSkillContext").mockResolvedValue(
        unsafeTestValue({
          mergedSkills: [],
          availableSkills: [],
          browserProvider: "playwright",
          disabledSkills: new Set(),
        }),
      )
      onTestFinished(() => spy.mockRestore())
      const { hooks } = await mountedServer({ config, experimentalV2, workspaceID })
      const event = promptEvent("/refactor gated")

      await hooks.dispatch("prompt", event)

      expect(event.prompt.text).toBe("/refactor gated")
    },
  )
})
