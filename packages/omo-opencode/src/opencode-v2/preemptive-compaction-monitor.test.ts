import { afterEach, beforeEach, describe, expect, mock, onTestFinished, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { SessionModelRequest } from "@opencode/plugin/promise/session"
import * as logger from "../shared/logger"
import { createEventBusTestHost } from "./event-bus-test-host"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type CompactInput = Parameters<Plugin.Context["session"]["compact"]>[0]
type CompactResult = Awaited<ReturnType<Plugin.Context["session"]["compact"]>>

const sessionA = "ses_a" as SessionModelRequest["sessionID"]
const agentID = Agent.ID.make("build")
const modelRef = Model.Ref.parse("fixture/gpt-4-fake")
const stepTokens = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }
const logMock = mock(() => {})

function catalogModel(id: string, contextLimit: number, providerID = "fixture") {
  const base = Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id))
  return {
    ...base,
    enabled: true,
    limit: { ...base.limit, context: contextLimit, output: 8192 },
  }
}

function requestEvent(): SessionModelRequest {
  return { sessionID: sessionA, agent: agentID, kind: "primary", model: modelRef, headers: {} }
}

function project(config: unknown) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-monitor-"))
  mkdirSync(join(directory, ".omo"))
  writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }))
  return directory
}

function createHost(
  directory: string,
  options: {
    preview?: boolean
    compact?: (input: CompactInput) => Promise<CompactResult>
    workspaceID?: string
  } = {},
) {
  let compactImpl = options.compact
  const bus = createEventBusTestHost({ directory })
  const hooks = createSessionHookTestHost()
  const compactCalls: CompactInput[] = []
  const session = {
    ...hooks.session,
    async compact(input: CompactInput) {
      compactCalls.push(input)
      if (compactImpl) return compactImpl(input)
      return {
        id: `msg_compaction_${compactCalls.length}`,
        sessionID: input.sessionID,
        type: "compaction",
        payload: {},
        delivery: "steer",
        time: { created: 1 },
      } as CompactResult
    },
  }
  const ctx = {
    app: { version: "2.5.1" },
    options: { experimentalV2: options.preview ?? true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    agent: {
      async get() {
        return { data: undefined }
      },
      async transform() {
        return { async dispose() {} }
      },
      async reload() {},
    },
    model: {
      async list() {
        return { location: { directory }, data: [catalogModel("gpt-4-fake", 100_000)] }
      },
      async default() {
        return { location: { directory }, data: catalogModel("gpt-4-fake", 100_000) }
      },
    },
    session,
    tool: createToolHookTestHost().tool,
    mcp: createMcpTestHost().mcp,
    event: bus.event,
  } as Plugin.Context
  async function content(sessionID: string, assistantMessageID: string, kind: "text" | "reasoning" | "tool") {
    if (kind === "text") {
      await bus.emitAndWait({
        type: "session.text.ended",
        data: { sessionID, assistantMessageID, ordinal: 0, text: "visible text" },
      })
    } else if (kind === "reasoning") {
      await bus.emitAndWait({
        type: "session.reasoning.ended",
        data: { sessionID, assistantMessageID, ordinal: 0, text: "private reasoning" },
      })
    } else {
      await bus.emitAndWait({
        type: "session.tool.called",
        data: { sessionID, assistantMessageID, id: "call_fixture", input: {}, executed: false },
      })
    }
  }
  async function step(sessionID: string, assistantMessageID: string, kind?: "text" | "reasoning" | "tool") {
    if (kind) await content(sessionID, assistantMessageID, kind)
    await bus.emitAndWait({
      type: "session.step.ended",
      data: {
        sessionID,
        assistantMessageID,
        finish: kind === "tool" ? "tool-calls" : "stop",
        cost: 0,
        tokens: stepTokens,
      },
    })
  }
  return {
    ctx,
    bus,
    hooks,
    compactCalls,
    setCompact(next: ((input: CompactInput) => Promise<CompactResult>) | undefined) {
      compactImpl = next
    },
    async request() {
      await hooks.dispatch("model.request", requestEvent())
    },
    async compactionStarted(sessionID: string, inputID = "msg_manual_compaction") {
      await bus.emitAndWait({
        type: "session.compaction.started",
        data: { sessionID, reason: "manual", inputID },
      })
    },
    async compactionEnded(sessionID: string, reason = "manual") {
      await bus.emitAndWait({
        type: "session.compaction.ended",
        data: { sessionID, reason, text: "fixture summary" },
      })
    },
    async compaction(inputID = "msg_manual_compaction") {
      await bus.emitAndWait({
        type: "session.compaction.started",
        data: { sessionID: sessionA, reason: "manual", inputID },
      })
      await bus.emitAndWait({
        type: "session.compaction.ended",
        data: { sessionID: sessionA, reason: "manual", text: "fixture summary" },
      })
    },
    content,
    step,
  }
}

describe("OpenCode 2 preview preemptive compaction monitor", () => {
  beforeEach(() => {
    logMock.mockClear()
    spyOn(logger, "log").mockImplementation(logMock)
  })
  afterEach(() => {
    mock.restore()
  })

  test.each([
    ["preview off", { experimental: { preemptive_compaction: true } }, false],
    ["config absent", {}, true],
    ["preemptive compaction false", { experimental: { preemptive_compaction: false } }, true],
    [
      "hook disabled",
      { experimental: { preemptive_compaction: true }, disabled_hooks: ["preemptive-compaction"] },
      true,
    ],
    ["invalid experimental value", { experimental: { preemptive_compaction: "yes" } }, true],
  ] as const)("stays off without an opt-in: %s", async (_label, config, preview) => {
    // given
    const directory = project(config)
    const host = createHost(directory, { preview })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // when
      await host.compaction()
      await host.step(sessionA, "msg_1")
      await host.step(sessionA, "msg_2")
      await host.step(sessionA, "msg_3")

      // then
      expect(host.compactCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("stays off in a non-local workspace even when enabled", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory, { workspaceID: "wrk_fixture" })
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      // when
      await host.compaction()
      await host.step(sessionA, "msg_1")
      await host.step(sessionA, "msg_2")
      await host.step(sessionA, "msg_3")

      // then
      expect(host.compactCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("triggers public session.compact after three consecutive no-text turns post-compaction", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.compaction()
      await host.step(sessionA, "msg_1")
      await host.step(sessionA, "msg_2")

      // when
      await host.step(sessionA, "msg_3")

      // then
      expect(host.compactCalls).toEqual([{ sessionID: sessionA }])
      expect(logMock).toHaveBeenCalledWith(
        "[opencode-v2] preemptive compaction monitor detected post-compaction no-text tail",
        {
          sessionID: sessionA,
          streak: 3,
        },
      )
      expect(logMock).toHaveBeenCalledWith("[opencode-v2] preemptive compaction monitor recovery triggered", {
        sessionID: sessionA,
        attempt: 1,
        inboxID: "msg_compaction_1",
      })
    } finally {
      await cleanup?.()
    }
  })

  test.each(["text", "reasoning", "tool"] as const)("resets the no-text streak on %s content", async (kind) => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.compaction("msg_manual_1")
      await host.step(sessionA, "msg_1")
      await host.step(sessionA, "msg_2")
      await host.step(sessionA, "msg_content", kind)
      await host.step(sessionA, "msg_3")

      // when
      await host.step(sessionA, "msg_4")

      // then
      expect(host.compactCalls).toEqual([])
      await host.compaction("msg_manual_2")
      await host.step(sessionA, "msg_5")
      await host.step(sessionA, "msg_6")
      await host.step(sessionA, "msg_7")
      expect(host.compactCalls).toEqual([{ sessionID: sessionA }])
    } finally {
      await cleanup?.()
    }
  })

  test("stops monitoring after five post-compaction turns", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.compaction()
      for (let index = 0; index < 5; index += 1) {
        await host.step(sessionA, `msg_${index}`, "text")
      }

      // when
      await host.step(sessionA, "msg_6")
      await host.step(sessionA, "msg_7")
      await host.step(sessionA, "msg_8")

      // then
      expect(host.compactCalls).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("does not re-arm monitoring after its own recovery compaction ends", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.compaction()
      await host.step(sessionA, "msg_1")
      await host.step(sessionA, "msg_2")
      await host.step(sessionA, "msg_3")
      expect(host.compactCalls).toHaveLength(1)
      await host.compactionStarted(sessionA, "msg_compaction_1")
      await host.compactionEnded(sessionA)

      // when
      await host.step(sessionA, "msg_4")
      await host.step(sessionA, "msg_5")
      await host.step(sessionA, "msg_6")

      // then
      expect(host.compactCalls).toHaveLength(1)

      // when a new non-recovery compaction completes, monitoring arms again
      await host.compaction("msg_manual_compaction_2")
      await host.step(sessionA, "msg_7")
      await host.step(sessionA, "msg_8")
      await host.step(sessionA, "msg_9")

      // then
      expect(host.compactCalls).toHaveLength(2)
    } finally {
      await cleanup?.()
    }
  })

  test("caps recovery attempts at three across compactions and logs giving up", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.compaction("msg_manual_1")
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await host.step(sessionA, `msg_${attempt}_1`)
        await host.step(sessionA, `msg_${attempt}_2`)
        await host.step(sessionA, `msg_${attempt}_3`)
        expect(host.compactCalls).toHaveLength(attempt)
        await host.compactionStarted(sessionA, `msg_compaction_${attempt}`)
        await host.compactionEnded(sessionA)
        if (attempt < 3) await host.compaction(`msg_manual_${attempt + 1}`)
      }

      // when
      await host.compaction("msg_manual_4")
      await host.step(sessionA, "msg_exhausted_1")
      await host.step(sessionA, "msg_exhausted_2")
      await host.step(sessionA, "msg_exhausted_3")

      // then
      expect(host.compactCalls).toHaveLength(3)
      expect(logMock).toHaveBeenCalledWith(
        "[opencode-v2] preemptive compaction monitor max recovery attempts reached",
        {
          sessionID: sessionA,
          recoveryAttempts: 3,
        },
      )
    } finally {
      await cleanup?.()
    }
  })

  test("clears pending recovery suppression and logs when the recovery compaction fails", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.compaction("msg_manual_1")
      await host.step(sessionA, "msg_1")
      await host.step(sessionA, "msg_2")
      await host.step(sessionA, "msg_3")
      expect(host.compactCalls).toHaveLength(1)

      // when
      await host.compactionStarted(sessionA, "msg_compaction_1")
      await host.bus.emitAndWait({
        type: "session.compaction.failed",
        data: {
          sessionID: sessionA,
          reason: "manual",
          error: { type: "compaction.failed", message: "fixture failure" },
        },
      })

      // then
      expect(logMock).toHaveBeenCalledWith("[opencode-v2] preemptive compaction monitor recovery compaction failed", {
        sessionID: sessionA,
        errorType: "compaction.failed",
      })
      await host.step(sessionA, "msg_4")
      await host.step(sessionA, "msg_5")
      await host.step(sessionA, "msg_6")
      expect(host.compactCalls).toHaveLength(1)

      // when a later compaction completes, monitoring arms again
      await host.compaction("msg_manual_2")
      await host.step(sessionA, "msg_7")
      await host.step(sessionA, "msg_8")
      await host.step(sessionA, "msg_9")
      expect(host.compactCalls).toHaveLength(2)
    } finally {
      await cleanup?.()
    }
  })

  test("clears in-flight state and allows a later compaction attempt after admission failure", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      host.setCompact(async () => {
        throw new Error("fixture compact rejected")
      })
      await host.compaction("msg_manual_1")
      await host.step(sessionA, "msg_1")
      await host.step(sessionA, "msg_2")
      await host.step(sessionA, "msg_3")
      expect(host.compactCalls).toHaveLength(1)
      expect(logMock).toHaveBeenCalledWith("[opencode-v2] preemptive compaction monitor recovery failed", {
        sessionID: sessionA,
        attempt: 1,
        errorType: "Error",
      })

      // when
      host.setCompact(undefined)
      await host.compaction("msg_manual_2")
      await host.step(sessionA, "msg_4")
      await host.step(sessionA, "msg_5")
      await host.step(sessionA, "msg_6")

      // then
      expect(host.compactCalls).toHaveLength(2)
    } finally {
      await cleanup?.()
    }
  })

  test("clears monitor state on session deletion and cleanup", async () => {
    // given
    const directory = project({ experimental: { preemptive_compaction: true } })
    const host = createHost(directory)
    const cleanup = await opencodeV2Server.setup(host.ctx)
    try {
      await host.compaction("msg_manual_1")
      await host.step(sessionA, "msg_1")
      await host.step(sessionA, "msg_2")
      await host.bus.emitAndWait({ type: "session.deleted", data: { sessionID: sessionA } })
      await host.step(sessionA, "msg_3")

      // then
      expect(host.compactCalls).toEqual([])

      // when
      await host.compaction("msg_manual_2")
      await host.step(sessionA, "msg_4")
      await host.step(sessionA, "msg_5")
      await host.step(sessionA, "msg_6")
      expect(host.compactCalls).toEqual([{ sessionID: sessionA }])
    } finally {
      await cleanup?.()
    }
    expect(host.bus.listenerCount()).toBe(0)
    await host.step(sessionA, "msg_7")
    expect(host.compactCalls).toHaveLength(1)
  })
})
