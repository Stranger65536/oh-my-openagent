import { expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  TEAM_MODE_PROMPT,
  ULTRAWORK_DEFAULT_PROMPT,
  ULTRAWORK_GEMINI_PROMPT,
  ULTRAWORK_GLM_PROMPT,
  ULTRAWORK_GPT_PROMPT,
} from "@oh-my-opencode/prompts-core"
import { Agent, Model, Provider, Skill, type Plugin } from "@opencode/plugin"
import type { SessionContext, SessionPrompt } from "@opencode/plugin/promise/session"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { isolateAgentDiscoveryEnv } from "./test-agent-env"
import { createToolHookTestHost } from "./tool-hook-test-host"

type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
const sessionA = "ses_a" as SessionPrompt["sessionID"]
const sessionB = "ses_b" as SessionPrompt["sessionID"]
const active = "<ultrawork-mode>active</ultrawork-mode>"
const guidance = (text: string, prompt: string) => `${text}\n\n---\n\n${prompt}`
const gpt = Model.Ref.parse(`${Provider.ID.openai}/gpt-5.4`)

function fixture(config: unknown = {}, experimentalV2 = true) {
  const env = isolateAgentDiscoveryEnv()
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-keywords-"))
  const configDir = join(directory, ".omo")
  mkdirSync(configDir)
  writeFileSync(join(configDir, "omo.json"), JSON.stringify(config))
  onTestFinished(() => {
    rmSync(directory, { force: true, recursive: true })
    env.cleanup()
  })
  let counter = 0
  const history = new Map<SessionPrompt["sessionID"], Stored[]>()
  const sessionInfos = new Map<
    SessionPrompt["sessionID"],
    { parentID?: string; metadata?: Record<string, unknown> } | Error
  >()
  let hold: Promise<void> | undefined
  const hooks = createSessionHookTestHost(async ({ sessionID }) => {
    const stored = history.get(sessionID) ?? []
    await hold
    return stored
  })
  const tools = createToolHookTestHost()
  const context = {
    options: { experimentalV2 },
    app: { version: "2.5.1" },
    location: { directory, workspaceID: undefined },
    session: {
      ...hooks.session,
      get({ sessionID }: { sessionID: SessionPrompt["sessionID"] }) {
        const info = sessionInfos.get(sessionID)
        if (info instanceof Error) throw info
        return Promise.resolve({ id: sessionID, ...(info ?? {}) })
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
    tool: tools.tool,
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

  async function admit(
    text: string,
    {
      sessionID = sessionA,
      metadata,
      synthetic,
      skillText,
    }: {
      sessionID?: SessionPrompt["sessionID"]
      metadata?: SessionPrompt["metadata"]
      synthetic?: boolean
      skillText?: string
    } = {},
  ) {
    const messageID = `msg_${++counter}` as SessionPrompt["messageID"]
    const event: SessionPrompt = { sessionID, messageID, prompt: { text }, delivery: "queue", metadata }
    if (!synthetic) await hooks.dispatch("prompt", event)
    const stored = {
      type: synthetic ? ("synthetic" as const) : ("user" as const),
      id: messageID,
      text: event.prompt.text,
      time: { created: counter },
      metadata: event.metadata,
      skills: skillText
        ? [{ id: Skill.ID.make("fixture"), name: Skill.Name.make("fixture"), text: skillText }]
        : undefined,
    }
    const messages = history.get(sessionID) ?? []
    messages.push(stored)
    history.set(sessionID, messages)
    return stored
  }

  function draft(sessionID = sessionA, model = gpt, agent = "sisyphus"): SessionContext {
    const messages = (history.get(sessionID) ?? []).flatMap((message): SessionContext["messages"] => {
      if (message.type === "compaction" && message.status === "completed") {
        if (message.native?.messages !== undefined) {
          return structuredClone(message.native.messages) as SessionContext["messages"]
        }
        return [{ role: "user", id: message.id, content: [{ type: "text", text: message.summary }] }]
      }
      if (message.type !== "user" && message.type !== "synthetic") return []
      return [
        {
          role: "user",
          id: message.id,
          metadata: message.metadata,
          content: [
            ...(message.type === "user"
              ? (message.skills ?? []).flatMap(({ text }) =>
                  text === undefined ? [] : [{ type: "text" as const, text }],
                )
              : []),
            { type: "text", text: message.text },
          ],
        },
      ]
    })
    return { sessionID, agent: Agent.ID.make(agent), model, system: [], messages, options: {}, tools: {} }
  }

  async function request(sessionID = sessionA, model = gpt, agent = "sisyphus") {
    const event = draft(sessionID, model, agent)
    await hooks.dispatch("context", event)
    return event
  }

  async function compact(status: "completed" | "failed", agent = "sisyphus", native?: SessionContext["messages"]) {
    const id = `msg_${++counter}` as SessionPrompt["messageID"]
    const checkpoint = { type: "compaction", id, time: { created: counter }, reason: "manual" } as const
    const stored = history.get(sessionA) ?? []
    history.set(sessionA, [...stored, { ...checkpoint, status: "running", summary: "" }])
    const event = draft(sessionA, gpt, agent)
    await hooks.dispatch("compaction", event)
    history.set(
      sessionA,
      status === "completed"
        ? [{ ...checkpoint, status, summary: "Fixture checkpoint", model: gpt, native: native && { messages: native } }]
        : [...stored, { ...checkpoint, status, error: { type: "compaction.failed", message: "Fixture failure" } }],
    )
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

  return {
    context,
    admit,
    request,
    settle,
    compact,
    history,
    setSessionInfo(
      sessionID: SessionPrompt["sessionID"],
      info: { parentID?: string; metadata?: Record<string, unknown> } | Error,
    ) {
      sessionInfos.set(sessionID, info)
    },
    holdReads: (until: Promise<void>) => {
      hold = until
    },
  }
}

function userParts(event: SessionContext) {
  return event.messages
    .filter(({ role }) => role === "user")
    .map(({ content }) => content.flatMap((part) => (part.type === "text" ? [part.text] : [])))
}

test("renders the shared GPT ultrawork and Team Mode bytes without changing admissions", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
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
  onTestFinished(async () => {
    await cleanup?.()
  })
  const text = "Use team mode for the fixture"
  const skillText = `Loaded stock skill content quotes:\n${TEAM_MODE_PROMPT}`
  await host.admit(text, { skillText })

  expect(userParts(await host.request())).toEqual([[skillText, guidance(text, TEAM_MODE_PROMPT)]])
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
  onTestFinished(async () => {
    await cleanup?.()
  })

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
  onTestFinished(async () => {
    await cleanup?.()
  })
  const text = "ulw on the fixture"
  await host.admit(text)
  expect(userParts(await host.request(sessionA, gpt, "plan"))).toEqual([[text]])
  host.settle("plan")
  await host.admit("Continue")

  expect(userParts(await host.request(sessionA, gpt, "build"))).toEqual([[text], ["Continue"]])
  await host.compact("completed", "build")
  await host.admit("Continue after compaction")
  const request = await host.request(sessionA, gpt, "build")
  expect(request.system).toEqual([])
  expect(userParts(request)).toEqual([["Fixture checkpoint"], ["Continue after compaction"]])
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
  onTestFinished(async () => {
    await restarted?.()
  })
  await host.admit("Resume after restart")
  await host.admit("A different session", { sessionID: sessionB })
  expect(userParts(await host.request())).toEqual([...expected, ["Resume after restart", active]])
  expect(userParts(await host.request(sessionB))).toEqual([["A different session"]])
})

test("ignores synthetic, internal, code and slash text when restoring keyword state", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  const activation = await host.admit("ultrawork and team mode", { sessionID: sessionB })
  const copiedMetadata = Object.fromEntries(
    Object.entries(activation.metadata ?? {}).map(([key, value]) => [
      key,
      { ...(value as object), sessionID: sessionA, messageID: "msg_2" },
    ]),
  )
  const ignored = [
    "ulw team mode",
    "<!-- OMO_INTERNAL_INITIATOR --> ulw",
    "`ulw` and ```\nteam mode\n```",
    "/command ulw",
    "<system-reminder>ulw</system-reminder>",
    "ulw-research, search and analyze",
  ]
  await host.admit(ignored[0], { synthetic: true, metadata: copiedMetadata })
  for (const text of ignored.slice(1)) await host.admit(text)
  expect(userParts(await host.request())).toEqual(ignored.map((text) => [text]))
})

test("uses the resolved model, and a literal stop prompt ends explicit carry-forward", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  await host.admit("ultrawork on the fixture")
  await host.admit("/stop-continuation")
  await host.admit("Continue without the mode")
  const gemini = Model.Ref.parse(`${Provider.ID.google}/gemini-3-pro`)
  expect(userParts(await host.request(sessionA, gemini))).toEqual([
    [guidance("ultrawork on the fixture", ULTRAWORK_GEMINI_PROMPT)],
    ["/stop-continuation"],
    ["Continue without the mode"],
  ])
})

test("clears keyword captures on a literal stop prompt and keeps the prompt raw", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  await host.admit("ulw for this fixture")
  host.settle("sisyphus")
  await host.compact("completed")
  expect((await host.request()).system).toHaveLength(1)

  const stop = await host.admit("/stop-continuation")
  expect(stop.text).toBe("/stop-continuation")
  host.history.set(
    sessionA,
    (host.history.get(sessionA) ?? []).filter(
      (message) => !(message.type === "user" && message.text === "/stop-continuation"),
    ),
  )
  const request = await host.request()
  expect(request.system).toEqual([])
  expect(userParts(request).at(-1)).toEqual(["Fixture checkpoint"])
  expect(userParts(request).flat()).not.toContain(active)

  await host.admit("Continue normally")
  expect(userParts(await host.request()).at(-1)).toEqual(["Continue normally"])
  await host.admit("ulw again")
  expect(userParts(await host.request()).at(-1)).toEqual([guidance("ulw again", ULTRAWORK_GPT_PROMPT)])
})

test("restores full guidance only in primary requests after the summary checkpoint replaces the activation", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  const activation = await host.admit("ulw for this fixture")
  host.settle("sisyphus")
  const compaction = await host.compact("completed")
  expect(compaction.system.some(({ text }) => text.includes("<ultrawork-mode>"))).toBe(false)
  expect(userParts(compaction)).toEqual([[activation.text]])
  const resumed = await host.admit("Continue the fixture")
  const gemini = Model.Ref.parse(`${Provider.ID.google}/gemini-3-pro`)
  for (const model of [gpt, gemini, gemini]) {
    const request = await host.request(sessionA, model)
    expect(request.system.map(({ text }) => text)).toEqual([
      model === gpt ? ULTRAWORK_GPT_PROMPT : ULTRAWORK_GEMINI_PROMPT,
    ])
    expect(userParts(request)).toEqual([["Fixture checkpoint"], [resumed.text, active]])
  }
  expect(host.history.get(sessionA)?.map(({ type }) => type)).toEqual(["compaction", "user"])
  expect(resumed.text).toBe("Continue the fixture")
})

test("retains a completed capture when a later compaction omits its summary and fails", async () => {
  const host = fixture()
  const omitPrevious = await host.context.session.hook("compaction", (event) => {
    event.messages = event.messages.filter(
      ({ content }) => !content.some((part) => part.type === "text" && part.text === "Fixture checkpoint"),
    )
  })
  onTestFinished(() => omitPrevious.dispose())
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  await host.admit("ulw for this fixture")
  host.settle("sisyphus")
  await host.compact("completed")
  expect((await host.request()).system).toHaveLength(1)

  expect(userParts(await host.compact("failed"))).toEqual([])
  await host.admit("Continue after the second compaction fails")
  const recovered = await host.request()
  expect(recovered.system).toHaveLength(1)
  expect(userParts(recovered)).toEqual([["Fixture checkpoint"], ["Continue after the second compaction fails", active]])

  await host.compact("completed")
  await host.admit("Continue after the older checkpoint is superseded")
  const superseded = await host.request()
  expect(superseded.system).toEqual([])
  expect(userParts(superseded).at(-1)).toEqual(["Continue after the older checkpoint is superseded"])
})

test.each([
  { label: "the stored checkpoint", parts: [{ id: "cmp_saved", encrypted: "saved-opaque-state" }], restores: true },
  { label: "another checkpoint ID", parts: [{ id: "cmp_other", encrypted: "saved-opaque-state" }], restores: false },
  {
    label: "replacement ciphertext under the same ID",
    parts: [{ id: "cmp_saved", encrypted: "other-opaque-state" }],
    restores: false,
  },
  {
    label: "a later checkpoint after the stored one",
    parts: [
      { id: "cmp_saved", encrypted: "saved-opaque-state" },
      { id: "cmp_other", encrypted: "other-opaque-state" },
    ],
    restores: false,
  },
])("validates the provider-native request window with $label", async ({ parts, restores }) => {
  const host = fixture()
  const replaceCheckpoint = await host.context.session.hook("context", (event) => {
    event.messages = event.messages.map((message) =>
      message.role === "assistant"
        ? { ...message, content: parts.map((part) => ({ type: "compaction", provider: Provider.ID.openai, ...part })) }
        : message,
    )
  })
  onTestFinished(() => replaceCheckpoint.dispose())
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  await host.admit("ulw for this fixture")
  host.settle("sisyphus")
  await host.compact("completed", "sisyphus", [
    {
      role: "assistant",
      content: [{ type: "compaction", provider: Provider.ID.openai, id: "cmp_saved", encrypted: "saved-opaque-state" }],
    },
  ])
  await host.admit("Continue after provider-native compaction")

  const request = await host.request()
  expect(request.system).toHaveLength(restores ? 1 : 0)
  expect(userParts(request)).toEqual([
    restores ? ["Continue after provider-native compaction", active] : ["Continue after provider-native compaction"],
  ])
})

test("requires a matching completed checkpoint and keeps literal stops across compaction", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  const activation = await host.admit("ulw for this fixture")
  host.settle("sisyphus")
  await host.compact("failed")
  await host.admit("Continue after failed compaction")
  expect((await host.request()).system).toEqual([])
  expect(userParts(await host.request())).toEqual([
    [guidance(activation.text, ULTRAWORK_GPT_PROMPT)],
    ["Continue after failed compaction", active],
  ])
  await host.compact("completed")
  await host.admit("Continue while active")
  expect(userParts(await host.request()).at(-1)).toEqual(["Continue while active", active])
  await host.admit("/stop-continuation ulw", { synthetic: true })
  expect((await host.request()).system.map(({ text }) => text)).toEqual([ULTRAWORK_GPT_PROMPT])
  await host.admit("/stop-continuation ulw")
  await host.admit("Continue after literal stop")
  const stopped = await host.request()
  expect(stopped.system).toEqual([])
  expect(userParts(stopped).at(-1)).toEqual(["Continue after literal stop"])
  expect(userParts(stopped).flat()).not.toContain(active)
  host.settle("sisyphus")
  await host.compact("completed")
  await host.admit("Continue after compacting the stop")
  expect((await host.request()).system).toEqual([])
  expect(userParts(await host.request()).at(-1)).toEqual(["Continue after compacting the stop"])
  await host.admit("ulw again")
  expect(userParts(await host.request()).at(-1)).toEqual([guidance("ulw again", ULTRAWORK_GPT_PROMPT)])
})

test("does not restore a copied checkpoint or a checkpoint outside the stored window", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  await host.admit("ulw for this fixture")
  host.settle("sisyphus")
  await host.compact("completed")
  host.history.set(sessionB, [...(host.history.get(sessionA) ?? [])])
  await host.admit("Continue in the fork", { sessionID: sessionB })
  expect((await host.request(sessionB)).system).toEqual([])
  expect(userParts(await host.request(sessionB)).at(-1)).toEqual(["Continue in the fork"])
  expect((await host.request()).system.map(({ text }) => text)).toEqual([ULTRAWORK_GPT_PROMPT])
  host.history.delete(sessionA)
  await host.admit("Continue in a clean transcript")
  expect((await host.request()).system).toEqual([])
  expect(userParts(await host.request())).toEqual([["Continue in a clean transcript"]])
})

test("keeps a held request unchanged when the keyword configuration is reloaded disabled", async () => {
  const host = fixture({ "[opencode]": { default_mode: { ultrawork: true } } })
  const cleanup = await opencodeV2Server.setup(host.context)
  await host.admit("ulw for this fixture")
  const held = Promise.withResolvers<void>()
  host.holdReads(held.promise)
  const oldRequest = host.request()
  try {
    await cleanup?.()
    writeFileSync(
      join(host.context.location.directory, ".omo", "omo.json"),
      JSON.stringify({
        "[opencode]": { disabled_hooks: ["keyword-detector"] },
      }),
    )
    const reloaded = await opencodeV2Server.setup(host.context)
    onTestFinished(async () => {
      await reloaded?.()
    })
  } finally {
    held.resolve()
  }
  expect((await oldRequest).system).toEqual([])
  expect(userParts(await oldRequest)).toEqual([["ulw for this fixture"]])
  expect(userParts(await host.request())).toEqual([["ulw for this fixture"]])
})

test("adds configured default ultrawork to the request system without editing the user message", async () => {
  const host = fixture({ "[opencode]": { default_mode: { ultrawork: true } } })
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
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
  onTestFinished(async () => {
    await cleanup?.()
  })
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
  const setup = Promise.resolve(
    opencodeV2Server.setup({
      ...host.context,
      session: { ...host.context.session, hook },
    }),
  ).then(async (cleanup) => {
    await cleanup?.()
  })

  await expect(setup).rejects.toBe(failure)
  expect((await host.admit("ulw")).metadata).toBeUndefined()
  expect(userParts(await host.request())).toEqual([["ulw"]])
})

test("skips keyword guidance for linked child sessions while keeping main, unlinked side and synthetic prompts", async () => {
  const host = fixture()
  const child = "ses_child" as SessionPrompt["sessionID"]
  const side = "ses_side" as SessionPrompt["sessionID"]
  host.setSessionInfo(child, { parentID: sessionA })
  host.setSessionInfo(side, { metadata: { omoV2SideParentID: sessionA } })
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })

  const mainText = "ulw on main"
  const sideText = "ulw on side"
  const childText = "ulw team mode on child"
  const mainAdmission = await host.admit(mainText)
  const sideAdmission = await host.admit(sideText, { sessionID: side })
  const childAdmission = await host.admit(childText, { sessionID: child })
  expect(childAdmission.metadata).toBeUndefined()
  childAdmission.metadata = Object.fromEntries(
    Object.entries(mainAdmission.metadata ?? {}).map(([key, value]) => [
      key,
      { ...(value as object), sessionID: child, messageID: String(childAdmission.id) },
    ]),
  )
  const synthetic = await host.admit("ulw synthetic side", { sessionID: side, synthetic: true })

  expect(sideAdmission.metadata?.["oh-my-openagent.keyword-detector"]).toBeDefined()
  expect(synthetic.metadata).toBeUndefined()

  expect(userParts(await host.request())).toEqual([[guidance(mainText, ULTRAWORK_GPT_PROMPT)]])
  expect(userParts(await host.request(side))).toEqual([
    [guidance(sideText, ULTRAWORK_GPT_PROMPT)],
    ["ulw synthetic side"],
  ])
  const childRequest = await host.request(child)
  expect(userParts(childRequest)).toEqual([[childText]])
  expect(childRequest.system).toEqual([])
})

test("applies default ultrawork only to main sessions and keeps explicit side keyword guidance", async () => {
  const host = fixture({ "[opencode]": { default_mode: { ultrawork: true } } })
  const side = "ses_side" as SessionPrompt["sessionID"]
  const child = "ses_child" as SessionPrompt["sessionID"]
  host.setSessionInfo(side, { metadata: { omoV2SideParentID: sessionA } })
  host.setSessionInfo(child, { parentID: sessionA })
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })

  await host.admit("plain main")
  await host.admit("plain side", { sessionID: side })
  const sideText = "ulw explicit side"
  await host.admit(sideText, { sessionID: side })
  await host.admit("plain child", { sessionID: child })

  const mainRequest = await host.request()
  expect(mainRequest.system.map(({ text }) => text)).toEqual([ULTRAWORK_GPT_PROMPT])
  expect(userParts(mainRequest)).toEqual([["plain main"]])

  const sideRequest = await host.request(side)
  expect(sideRequest.system).toEqual([])
  expect(userParts(sideRequest)).toEqual([["plain side"], [guidance(sideText, ULTRAWORK_GPT_PROMPT)]])

  const childRequest = await host.request(child)
  expect(childRequest.system).toEqual([])
  expect(userParts(childRequest)).toEqual([["plain child"]])
})

test("filters non-ultrawork keyword guidance and metadata on side sessions", async () => {
  const host = fixture()
  const side = "ses_side" as SessionPrompt["sessionID"]
  host.setSessionInfo(side, { metadata: { omoV2SideParentID: sessionA } })
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })

  const teamAdmission = await host.admit("team mode on side", { sessionID: side })
  const searchAdmission = await host.admit("search on side", { sessionID: side })
  const ultraAdmission = await host.admit("ulw on side", { sessionID: side })

  expect(teamAdmission.metadata?.["oh-my-openagent.keyword-detector"]).toBeUndefined()
  expect(searchAdmission.metadata?.["oh-my-openagent.keyword-detector"]).toBeUndefined()
  expect(ultraAdmission.metadata?.["oh-my-openagent.keyword-detector"]).toBeDefined()
  expect(userParts(await host.request(side))).toEqual([
    ["team mode on side"],
    ["search on side"],
    [guidance("ulw on side", ULTRAWORK_GPT_PROMPT)],
  ])
})

test("filters pre-seeded non-ultrawork admission metadata on side replay", async () => {
  const host = fixture()
  const side = "ses_side" as SessionPrompt["sessionID"]
  host.setSessionInfo(side, { metadata: { omoV2SideParentID: sessionA } })
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })

  const teamOnly = await host.admit("team mode preseeded", { sessionID: side })
  teamOnly.metadata = {
    "oh-my-openagent.keyword-detector": { sessionID: side, messageID: String(teamOnly.id), types: ["team"] },
  }
  const mixed = await host.admit("ulw team mode preseeded", { sessionID: side })
  mixed.metadata = {
    "oh-my-openagent.keyword-detector": {
      sessionID: side,
      messageID: String(mixed.id),
      types: ["ultrawork", "team"],
    },
  }

  expect(userParts(await host.request(side))).toEqual([
    ["team mode preseeded"],
    [guidance("ulw team mode preseeded", ULTRAWORK_GPT_PROMPT)],
  ])
})

test("keeps explicit keyword guidance when session lookup fails but withholds default ultrawork", async () => {
  const host = fixture({ "[opencode]": { default_mode: { ultrawork: true } } })
  host.setSessionInfo(sessionB, new Error("fixture session lookup failure"))
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })

  const text = "ulw fallback session"
  await host.admit(text, { sessionID: sessionB })
  const request = await host.request(sessionB)
  expect(userParts(request)).toEqual([[guidance(text, ULTRAWORK_GPT_PROMPT)]])
  expect(request.system).toEqual([])
})

test.each([
  { label: "GPT", model: gpt, prompt: ULTRAWORK_GPT_PROMPT },
  { label: "Gemini", model: Model.Ref.parse("fixture/gemini-3-pro"), prompt: ULTRAWORK_GEMINI_PROMPT },
  { label: "GLM", model: Model.Ref.parse("fixture/glm-5.2"), prompt: ULTRAWORK_GLM_PROMPT },
  { label: "default", model: Model.Ref.parse("fixture/claude-sonnet-4-6"), prompt: ULTRAWORK_DEFAULT_PROMPT },
])("routes ultrawork guidance from the resolved provider/model: $label", async ({ model, prompt }) => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  const text = "ulw model route"
  await host.admit(text)
  expect(userParts(await host.request(sessionA, model))).toEqual([[guidance(text, prompt)]])
})

test("preserves explicit runtime variant while rendering keyword guidance", async () => {
  const host = fixture()
  const cleanup = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  const text = "ulw with runtime variant"
  await host.admit(text)
  for (const variant of ["max", "default", "low"] as const) {
    const model = { ...gpt, variant: Model.VariantID.make(variant) }
    const event = await host.request(sessionA, model)
    expect(event.model).toEqual(model)
    expect(event.model.variant).toBe(variant)
    expect(userParts(event)).toEqual([[guidance(text, ULTRAWORK_GPT_PROMPT)]])
  }
})

test("clears keyword session policy on cleanup and re-registration", async () => {
  const host = fixture()
  const sessionC = "ses_c" as SessionPrompt["sessionID"]
  host.setSessionInfo(sessionC, { parentID: sessionA })
  const first = await opencodeV2Server.setup(host.context)
  await host.admit("ulw while child", { sessionID: sessionC })
  expect(userParts(await host.request(sessionC))).toEqual([["ulw while child"]])
  await first?.()

  host.setSessionInfo(sessionC, {})
  const second = await opencodeV2Server.setup(host.context)
  onTestFinished(async () => {
    await second?.()
  })
  const text = "ulw after cleanup"
  await host.admit(text, { sessionID: sessionC })
  expect(userParts(await host.request(sessionC))).toEqual([["ulw while child"], [guidance(text, ULTRAWORK_GPT_PROMPT)]])
})
