import { expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TEAM_MODE_PROMPT, ULTRAWORK_GEMINI_PROMPT, ULTRAWORK_GPT_PROMPT } from "@oh-my-opencode/prompts-core"
import { Agent, Model, Provider, Skill, type Plugin } from "@opencode/plugin"
import type { SessionContext, SessionPrompt } from "@opencode/plugin/promise/session"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
const sessionA = "ses_a" as SessionPrompt["sessionID"]
const sessionB = "ses_b" as SessionPrompt["sessionID"]
const active = "<ultrawork-mode>active</ultrawork-mode>"
const guidance = (text: string, prompt: string) => `${text}\n\n---\n\n${prompt}`
const gpt = Model.Ref.parse(`${Provider.ID.openai}/gpt-5.4`)

function fixture(config: unknown = {}, experimentalV2 = true) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-keywords-"))
  const configDir = join(directory, ".omo")
  mkdirSync(configDir)
  writeFileSync(join(configDir, "omo.json"), JSON.stringify(config))
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }))
  let counter = 0
  const history = new Map<SessionPrompt["sessionID"], Stored[]>()
  const hooks = createSessionHookTestHost(async ({ sessionID }) => history.get(sessionID) ?? [])
  const tools = createToolHookTestHost()
  const context = {
    options: { experimentalV2 },
    app: { version: "2.5.1" },
    location: { directory, workspaceID: undefined },
    session: hooks.session,
    tool: tools.tool,
    agent: { async transform() { return { async dispose() {} } } },
    model: {
      async list() { return { data: [] } },
      async default() { return { data: undefined } },
    },
    event: { async *subscribe() { yield* [] } },
  } as Plugin.Context

  async function admit(text: string, { sessionID = sessionA, metadata, synthetic, skillText }: {
    sessionID?: SessionPrompt["sessionID"]
    metadata?: SessionPrompt["metadata"]
    synthetic?: boolean
    skillText?: string
  } = {}) {
    const messageID = `msg_${++counter}` as SessionPrompt["messageID"]
    const event: SessionPrompt = { sessionID, messageID, prompt: { text }, delivery: "queue", metadata }
    if (!synthetic) await hooks.dispatch("prompt", event)
    const stored = {
      type: synthetic ? "synthetic" as const : "user" as const,
      id: messageID, text: event.prompt.text, time: { created: counter }, metadata: event.metadata,
      skills: skillText ? [{ id: Skill.ID.make("fixture"), name: Skill.Name.make("fixture"), text: skillText }] : undefined,
    }
    const messages = history.get(sessionID) ?? []
    messages.push(stored)
    history.set(sessionID, messages)
    return stored
  }

  async function request(sessionID = sessionA, model = gpt, agent = "sisyphus") {
    const messages = (history.get(sessionID) ?? []).flatMap((message): SessionContext["messages"] => {
      if (message.type !== "user" && message.type !== "synthetic") return []
      return [{
        role: "user",
        id: message.id,
        metadata: message.metadata,
        content: [
          ...(message.type === "user" ? (message.skills ?? []).flatMap(({ text }) =>
            text === undefined ? [] : [{ type: "text" as const, text }],
          ) : []),
          { type: "text", text: message.text },
        ],
      }]
    })
    const event: SessionContext = { sessionID, agent: Agent.ID.make(agent), model, system: [], messages, options: {}, tools: {} }
    await hooks.dispatch("context", event)
    return event
  }

  function settle(agent: string) {
    const messages = history.get(sessionA)
    if (!messages) throw new Error("Expected an admitted user message")
    messages.push({
      type: "assistant",
      id: `msg_${++counter}` as SessionPrompt["messageID"],
      time: { created: counter, completed: counter },
      agent: Agent.ID.make(agent),
      model: gpt,
      content: [{ type: "text", text: "Fixture response" }],
    })
  }

  return { context, admit, request, settle }
}

function userParts(event: SessionContext) {
  return event.messages.filter(({ role }) => role === "user").map(({ content }) =>
    content.flatMap((part) => part.type === "text" ? [part.text] : []),
  )
}

test("renders the shared GPT ultrawork and Team Mode bytes without changing admissions", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => { await cleanup?.() })
  const text = 'Please "ulw" and use team mode.'
  const admitted = await host.admit(text, { metadata: { fixture: "preserved" } })
  const expected = [[guidance(text, `${ULTRAWORK_GPT_PROMPT}\n\n${TEAM_MODE_PROMPT}`)]]

  expect(userParts(await host.request())).toEqual(expected)
  expect(userParts(await host.request())).toEqual(expected)
  expect(admitted.text).toBe(text)
  expect(admitted.metadata).toMatchObject({ fixture: "preserved" })
  expect(Object.keys(admitted.metadata ?? {})).toHaveLength(2)
})

test("expands Team Mode when a preceding stock skill attachment quotes the exact guidance", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => { await cleanup?.() })
  const text = "Use team mode for the fixture"
  const skillText = `Loaded stock skill content quotes:\n${TEAM_MODE_PROMPT}`
  await host.admit(text, { skillText })

  expect(userParts(await host.request())).toEqual([
    [skillText, guidance(text, TEAM_MODE_PROMPT)],
  ])
})

test("keeps ultrawork guidance when an earlier context hook rewrites the human prompt", async () => {
  const host = fixture()
  const prefix = "Earlier hook: "
  const rewrite = await host.context.session.hook("context", ({ messages }) => {
    for (const [index, message] of messages.entries()) {
      const first = message.content[0]
      if (message.role !== "user" || first?.type !== "text") continue
      messages[index] = { ...message, content: [{ ...first, text: prefix + first.text }, ...message.content.slice(1)] }
    }
  })
  onTestFinished(() => rewrite.dispose())
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => { await cleanup?.() })

  const text = "ulw on the fixture"
  const admitted = await host.admit(text)
  const activation = [prefix + text, ULTRAWORK_GPT_PROMPT]
  expect(userParts(await host.request())).toEqual([activation])
  expect(admitted.text).toBe(text)

  host.settle("sisyphus")
  await host.admit("Continue")
  const expected = [activation, [prefix + "Continue", active]]
  expect(userParts(await host.request())).toEqual(expected)
  expect(userParts(await host.request())).toEqual(expected)
})

test("keeps a Plan turn ineligible for ultrawork after switching the same session to Build", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => { await cleanup?.() })
  const text = "ulw on the fixture"
  await host.admit(text)
  expect(userParts(await host.request(sessionA, gpt, "plan"))).toEqual([[text]])
  host.settle("plan")
  await host.admit("Continue")

  expect(userParts(await host.request(sessionA, gpt, "build"))).toEqual([[text], ["Continue"]])
})

test("restores ultrawork from the saved user message after cleanup and setup without crossing sessions", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  await host.admit("ulw on the fixture")
  await host.admit("Continue the fixture")
  const expected = [[guidance("ulw on the fixture", ULTRAWORK_GPT_PROMPT)], ["Continue the fixture", active]]
  try {
    expect(userParts(await host.request())).toEqual(expected)
  } finally {
    await cleanup?.()
  }
  expect(userParts(await host.request())).toEqual([["ulw on the fixture"], ["Continue the fixture"]])

  const restarted = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => { await restarted?.() })
  await host.admit("Resume after restart")
  await host.admit("A different session", { sessionID: sessionB })
  expect(userParts(await host.request())).toEqual([...expected, ["Resume after restart", active]])
  expect(userParts(await host.request(sessionB))).toEqual([["A different session"]])
})

test("ignores synthetic, internal, code and slash text when restoring keyword state", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => { await cleanup?.() })
  const activation = await host.admit("ultrawork and team mode", { sessionID: sessionB })
  const copiedMetadata = Object.fromEntries(Object.entries(activation.metadata ?? {}).map(([key, value]) =>
    [key, { ...(value as object), sessionID: sessionA, messageID: "msg_2" }],
  ))
  const ignored = ["ulw team mode", "<!-- OMO_INTERNAL_INITIATOR --> ulw", "`ulw` and ```\nteam mode\n```",
    "/command ulw", "<system-reminder>ulw</system-reminder>", "ulw-research, search and analyze"]
  await host.admit(ignored[0], { synthetic: true, metadata: copiedMetadata })
  for (const text of ignored.slice(1)) await host.admit(text)
  expect(userParts(await host.request())).toEqual(ignored.map((text) => [text]))
})

test("uses the resolved model, and a literal stop prompt ends explicit carry-forward", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => { await cleanup?.() })
  await host.admit("ultrawork on the fixture")
  await host.admit("/stop-continuation")
  await host.admit("Continue without the mode")
  const gemini = Model.Ref.parse(`${Provider.ID.google}/gemini-3-pro`)
  expect(userParts(await host.request(sessionA, gemini))).toEqual([
    [guidance("ultrawork on the fixture", ULTRAWORK_GEMINI_PROMPT)], ["/stop-continuation"], ["Continue without the mode"],
  ])
})

test("adds configured default ultrawork to the request system without editing the user message", async () => {
  const host = fixture({ "[opencode]": { default_mode: { ultrawork: true } } })
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => { await cleanup?.() })
  await host.admit("A plain turn")
  const event = await host.request()
  expect(userParts(event)).toEqual([["A plain turn"]])
  expect(event.system.map(({ text }) => text)).toEqual([ULTRAWORK_GPT_PROMPT])
})

test.each([
  { label: "disabled keyword", config: { keyword_detector: { disabled_keywords: ["ultrawork"] } }, team: true },
  { label: "allowlist", config: { keyword_detector: { enabled_expansions: ["team"] } }, team: true },
  { label: "disabled hook", config: { disabled_hooks: ["keyword-detector"] }, team: false },
  { label: "invalid config", config: { keyword_detector: { disabled_keywords: "ultrawork" } }, team: false },
  { label: "preview off", config: {}, team: false, preview: false },
])("honors the preview admission policy: $label", async ({ config, team, preview }) => {
  const host = fixture({ "[opencode]": config }, preview)
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => { await cleanup?.() })
  const text = "ulw and team mode"
  await host.admit(text)
  await host.admit("Continue")
  expect(userParts(await host.request())).toEqual([[team ? guidance(text, TEAM_MODE_PROMPT) : text], ["Continue"]])
})

test("disposes the prompt hook if context registration fails", async () => {
  const host = fixture()
  const failure = new Error("Context registration failed")
  const hook: Plugin.Context["session"]["hook"] = async (name, handler) => {
    if (name === "context") throw failure
    return host.context.session.hook(name, handler)
  }
  const setup = Promise.resolve(opencodeV2Server.setup({
    ...host.context,
    session: { ...host.context.session, hook },
  })).then(async (cleanup) => { await cleanup?.() })

  await expect(setup).rejects.toBe(failure)
  expect((await host.admit("ulw")).metadata).toBeUndefined()
  expect(userParts(await host.request())).toEqual([["ulw"]])
})
