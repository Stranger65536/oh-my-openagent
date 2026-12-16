import { expect, onTestFinished, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, type Plugin } from "@opencode/plugin"
import type { SessionCompaction } from "@opencode/plugin/promise/session"
import { _flushForTesting, _resetLoggerForTesting, _setLoggerForTesting } from "../shared/logger"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

const marker = "[SYSTEM DIRECTIVE: OH-MY-OPENCODE - COMPACTION CONTEXT]"
const observation = "[opencode-v2] compaction observation "
const model = Model.Ref.parse("openai/gpt-5.4")
const sessionA = "ses_a" as SessionCompaction["sessionID"]
const sessionB = "ses_b" as SessionCompaction["sessionID"]

function fixture(config: unknown = {}, experimentalV2 = true, events: Array<{
  type: string
  data: { sessionID: typeof sessionA; [key: string]: unknown }
}> = []) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-compaction-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify(config))
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }))

  const hooks = createSessionHookTestHost()
  const emitted = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  let stopped = false
  const start = Promise.withResolvers<void>()
  const context = {
    app: { version: "2.5.1" },
    options: { experimentalV2 },
    location: { directory, workspaceID: undefined },
    session: {
      ...hooks.session,
      prompt() { throw new Error("Unexpected plugin prompt admission") },
      synthetic() { throw new Error("Unexpected plugin synthetic admission") },
      compact() { throw new Error("Unexpected plugin compaction admission") },
    },
    tool: createToolHookTestHost().tool,
    mcp: createMcpTestHost().mcp,
    agent: { async transform() { return { async dispose() {} } } },
    model: {
      async list() { return { data: [] } },
      async default() { return { data: undefined } },
    },
    event: {
      async *subscribe({ types, signal }: { types: string[]; signal: AbortSignal }) {
        if (!types.includes("session.compaction.ended")) return
        signal.addEventListener("abort", () => {
          stopped = true
          start.resolve()
          aborted.resolve()
        }, { once: true })
        await start.promise
        if (signal.aborted) return
        for (const [index, event] of events.entries()) {
          if (types.includes(event.type)) {
            yield { ...event, id: `evt_${index}`, location: { directory } }
          }
        }
        emitted.resolve()
        await aborted.promise
      },
    },
  } as Plugin.Context

  const logFile = join(directory, "compaction.log")
  return {
    context,
    hooks,
    stopped: () => stopped,
    async observations(afterEvents?: () => Promise<void> | void) {
      _setLoggerForTesting({ filePath: logFile })
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        start.resolve()
        // The assertion needs the complete delivered batch, not a delay for the log buffer.
        const deadline = new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Compaction observation did not consume the event batch")), 2000)
        })
        await Promise.race([emitted.promise, deadline])
        await afterEvents?.()
        _flushForTesting()
        if (!existsSync(logFile)) return []
        return readFileSync(logFile, "utf8").split("\n")
          .filter((line) => line.includes(observation))
          .map((line) => JSON.parse(line.split(observation)[1]))
      } finally {
        clearTimeout(timeout)
        _resetLoggerForTesting()
      }
    },
  }
}

function draft(): SessionCompaction {
  return {
    sessionID: sessionA,
    agent: Agent.ID.make("build"),
    model,
    system: [{ type: "text", text: "Stock instructions" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Human text\nunchanged" }] },
      { role: "assistant", content: [{ type: "compaction", provider: "openai", id: "cmp_fixture", encrypted: "opaque-fixture" }] },
    ],
    tools: {},
    options: { maxTokens: 100 },
  }
}

test("adds one compaction-only system directive and preserves the original draft payload", async () => {
  const { context, hooks } = fixture()
  const dispose = await opencodeV2Server.setup(context)
  try {
    const compaction = draft()
    const expected = structuredClone(compaction)
    await hooks.dispatch("compaction", compaction)
    await hooks.dispatch("compaction", compaction)
    expect(compaction.system.filter(({ text }) => text.startsWith(marker))).toHaveLength(1)
    expect(compaction.system[0]).toEqual(expected.system[0])
    expect(compaction.messages).toEqual(expected.messages)
    expect(compaction.options).toEqual(expected.options)
    expect(compaction.result).toBeUndefined()

    const primary = draft()
    await hooks.dispatch("context", primary)
    expect(primary).toEqual(expected)

    const resolved = { ...draft(), result: { summary: "Earlier plugin's result" } }
    await hooks.dispatch("compaction", resolved)
    expect(resolved).toEqual({ ...expected, result: { summary: "Earlier plugin's result" } })
  } finally {
    await dispose?.()
  }
})

test.each([
  ["preview off", {}, false],
  ["invalid config", { disabled_hooks: "invalid" }, true],
  ["hook disabled", { disabled_hooks: ["compaction-context-injector"] }, true],
] as const)("preserves the draft with %s", async (_name, config, experimentalV2) => {
  const { context, hooks } = fixture(config, experimentalV2)
  const dispose = await opencodeV2Server.setup(context)
  try {
    const compaction = draft()
    await hooks.dispatch("compaction", compaction)
    expect(compaction).toEqual(draft())
  } finally {
    await dispose?.()
  }
})

test("attributes compaction outcomes and following steps to the originating session and execution", async () => {
  const { context, observations } = fixture({}, true, [
    { type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } },
    { type: "session.compaction.started", data: { sessionID: sessionB, reason: "manual" } },
    { type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto", text: "omit summary text" } },
    { type: "session.compaction.failed", data: { sessionID: sessionB, reason: "manual", error: { type: "compaction.failed", message: "omit details" } } },
    { type: "session.step.started", data: { sessionID: sessionB } },
    { type: "session.step.started", data: { sessionID: sessionA } },
    { type: "session.execution.succeeded", data: { sessionID: sessionA } },
    { type: "session.compaction.started", data: { sessionID: sessionB, reason: "auto" } },
    { type: "session.compaction.ended", data: { sessionID: sessionB, reason: "auto" } },
    { type: "session.inbox.delivered", data: { sessionID: sessionB } },
    { type: "session.step.started", data: { sessionID: sessionB } },
    { type: "session.execution.succeeded", data: { sessionID: sessionB } },
    { type: "session.compaction.started", data: { sessionID: sessionA, reason: "manual" } },
    { type: "session.execution.interrupted", data: { sessionID: sessionA, reason: "user" } },
    { type: "session.step.started", data: { sessionID: sessionA } },
    { type: "session.execution.succeeded", data: { sessionID: sessionA } },
    { type: "session.compaction.started", data: { sessionID: sessionA, reason: "manual" } },
    { type: "session.compaction.ended", data: { sessionID: sessionA, reason: "manual" } },
    { type: "session.compaction.started", data: { sessionID: sessionB, reason: "manual" } },
    { type: "session.compaction.failed", data: { sessionID: sessionB, reason: "manual", error: { type: "aborted" } } },
    { type: "session.execution.interrupted", data: { sessionID: sessionB, reason: "user" } },
  ])
  const dispose = await opencodeV2Server.setup(context)
  try {
    expect(await observations()).toEqual([
      { sessionID: sessionB, startEventID: "evt_1", reason: "manual", outcome: "failed", continuationSteps: 0, boundary: "session.compaction.failed", errorType: "compaction.failed" },
      { sessionID: sessionA, startEventID: "evt_0", reason: "auto", outcome: "completed", continuationSteps: 1, boundary: "session.execution.succeeded" },
      { sessionID: sessionB, startEventID: "evt_7", reason: "auto", outcome: "completed", continuationSteps: 0, boundary: "session.inbox.delivered" },
      { sessionID: sessionA, startEventID: "evt_12", reason: "manual", outcome: "interrupted", continuationSteps: 0, boundary: "session.execution.interrupted" },
      { sessionID: sessionA, startEventID: "evt_16", reason: "manual", outcome: "completed", continuationSteps: 0, boundary: "session.compaction.ended" },
      { sessionID: sessionB, startEventID: "evt_18", reason: "manual", outcome: "interrupted", continuationSteps: 0, boundary: "session.compaction.failed", errorType: "aborted" },
    ])
  } finally {
    await dispose?.()
  }
})

test("disposes the compaction transform and aborts its observation subscription", async () => {
  const { context, hooks, stopped } = fixture()
  const dispose = await opencodeV2Server.setup(context)
  await dispose?.()
  expect(stopped()).toBe(true)
  const compaction = draft()
  await hooks.dispatch("compaction", compaction)
  expect(compaction).toEqual(draft())
})

test("shutdown reports confirmed automatic compaction with a partial continuation count", async () => {
  const { context, observations } = fixture({}, true, [
    { type: "session.compaction.started", data: { sessionID: sessionA, reason: "auto" } },
    { type: "session.compaction.ended", data: { sessionID: sessionA, reason: "auto" } },
    { type: "session.compaction.started", data: { sessionID: sessionB, reason: "auto" } },
  ])
  const dispose = await opencodeV2Server.setup(context)
  try {
    expect(await observations(dispose ?? undefined)).toEqual([
      {
        sessionID: sessionA,
        startEventID: "evt_0",
        reason: "auto",
        outcome: "completed",
        continuationSteps: 0,
        continuationStepsPartial: true,
        boundary: "observer-shutdown",
      },
    ])
  } finally {
    await dispose?.()
  }
})
