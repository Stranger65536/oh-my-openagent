import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { createCompactionCheckpoint } from "./compaction-checkpoint"

type SwitchAgentInput = Parameters<Plugin.Context["session"]["switchAgent"]>[0]
type SwitchModelInput = Parameters<Plugin.Context["session"]["switchModel"]>[0]

type SessionOptions = {
  info?: unknown
  getError?: Error
  switchAgentError?: Error
  switchModelError?: Error
}

function createSession(options: SessionOptions = {}) {
  const getCalls: string[] = []
  const agentCalls: SwitchAgentInput[] = []
  const modelCalls: SwitchModelInput[] = []
  const session = {
    async get(input: { sessionID: string }) {
      getCalls.push(input.sessionID)
      if (options.getError) throw options.getError
      return options.info ?? { id: input.sessionID }
    },
    async switchAgent(input: SwitchAgentInput) {
      agentCalls.push(input)
      if (options.switchAgentError) throw options.switchAgentError
    },
    async switchModel(input: SwitchModelInput) {
      modelCalls.push(input)
      if (options.switchModelError) throw options.switchModelError
    },
  } as unknown as Pick<Plugin.Context["session"], "get" | "switchAgent" | "switchModel">
  return { session, getCalls, agentCalls, modelCalls }
}

const captured = {
  agent: "atlas",
  model: { providerID: "openai", id: "gpt-5" },
}

describe("OpenCode 2 compaction selection checkpoint", () => {
  test("#given a captured selection #when the host lost agent and model #then restores both through public session switches", async () => {
    const { session, agentCalls, modelCalls } = createSession({ info: { id: "ses_1" } })
    const checkpoint = createCompactionCheckpoint(session)
    checkpoint.capture("ses_1", captured)

    const result = await checkpoint.restore("ses_1")

    expect(result).toEqual({ outcome: "restored", restored: ["agent", "model"], errorTypes: [] })
    expect(agentCalls).toEqual([{ sessionID: "ses_1", agent: "atlas" }])
    expect(modelCalls).toEqual([{ sessionID: "ses_1", model: { providerID: "openai", id: "gpt-5" } }])
  })

  test("#given host-preserved selection #when restored #then leaves the session untouched", async () => {
    const { session, agentCalls, modelCalls } = createSession({
      info: { id: "ses_1", agent: "atlas", model: { providerID: "openai", id: "gpt-5", variant: "default" } },
    })
    const checkpoint = createCompactionCheckpoint(session)
    checkpoint.capture("ses_1", captured)

    const result = await checkpoint.restore("ses_1")

    expect(result).toEqual({ outcome: "preserved", restored: [], errorTypes: [] })
    expect(agentCalls).toEqual([])
    expect(modelCalls).toEqual([])
  })

  test("#given a different valid selection #when restored #then does not overwrite it", async () => {
    const { session, agentCalls, modelCalls } = createSession({
      info: { id: "ses_1", agent: "plan", model: { providerID: "openai", id: "gpt-4o" } },
    })
    const checkpoint = createCompactionCheckpoint(session)
    checkpoint.capture("ses_1", captured)

    const result = await checkpoint.restore("ses_1")

    expect(result.outcome).toBe("preserved")
    expect(agentCalls).toEqual([])
    expect(modelCalls).toEqual([])
  })

  test("#given the compaction agent leaked into the session #when restored #then only restores the agent", async () => {
    const { session, agentCalls, modelCalls } = createSession({
      info: { id: "ses_1", agent: "compaction", model: { providerID: "openai", id: "gpt-5" } },
    })
    const checkpoint = createCompactionCheckpoint(session)
    checkpoint.capture("ses_1", captured)

    const result = await checkpoint.restore("ses_1")

    expect(result).toEqual({ outcome: "restored", restored: ["agent"], errorTypes: [] })
    expect(agentCalls).toHaveLength(1)
    expect(modelCalls).toEqual([])
  })

  test("#given the compaction agent owns the draft #when captured #then no checkpoint is stored", async () => {
    const { session, agentCalls, modelCalls } = createSession({ info: { id: "ses_1" } })
    const checkpoint = createCompactionCheckpoint(session)
    checkpoint.capture("ses_1", { ...captured, agent: "compaction" })

    const result = await checkpoint.restore("ses_1")

    expect(result.outcome).toBe("none")
    expect(agentCalls).toEqual([])
    expect(modelCalls).toEqual([])
  })

  test("#given only the model is missing #when restored #then only the model is switched", async () => {
    const { session, agentCalls, modelCalls } = createSession({ info: { id: "ses_1", agent: "atlas" } })
    const checkpoint = createCompactionCheckpoint(session)
    checkpoint.capture("ses_1", captured)

    const result = await checkpoint.restore("ses_1")

    expect(result).toEqual({ outcome: "restored", restored: ["model"], errorTypes: [] })
    expect(agentCalls).toEqual([])
    expect(modelCalls).toHaveLength(1)
  })

  test("#given both switch calls reject #when restored #then both are attempted and errors are aggregated", async () => {
    const { session, agentCalls, modelCalls } = createSession({
      info: { id: "ses_1" },
      switchAgentError: new RangeError("fixture agent switch failed"),
      switchModelError: new TypeError("fixture model switch failed"),
    })
    const checkpoint = createCompactionCheckpoint(session)
    checkpoint.capture("ses_1", captured)

    const result = await checkpoint.restore("ses_1")

    expect(result).toEqual({
      outcome: "failed",
      restored: [],
      errorTypes: ["RangeError", "TypeError"],
    })
    expect(agentCalls).toHaveLength(1)
    expect(modelCalls).toHaveLength(1)
  })

  test("#given the session read fails #when restored #then skips without switching", async () => {
    const { session, agentCalls, modelCalls } = createSession({ getError: new Error("fixture read failed") })
    const checkpoint = createCompactionCheckpoint(session)
    checkpoint.capture("ses_1", captured)

    const result = await checkpoint.restore("ses_1")

    expect(result).toEqual({ outcome: "skipped", restored: [], errorTypes: ["Error"] })
    expect(agentCalls).toEqual([])
    expect(modelCalls).toEqual([])
  })

  test("#given a cleared checkpoint #when restored #then returns none and repeated clears stay safe", async () => {
    const { session, agentCalls, modelCalls } = createSession({ info: { id: "ses_1" } })
    const checkpoint = createCompactionCheckpoint(session)
    checkpoint.capture("ses_1", captured)
    checkpoint.clear("ses_1")
    checkpoint.clear("ses_1")
    checkpoint.clearAll()

    const result = await checkpoint.restore("ses_1")

    expect(result.outcome).toBe("none")
    expect(agentCalls).toEqual([])
    expect(modelCalls).toEqual([])
  })

  test("#given more captured sessions than the bound #when restored #then the oldest checkpoint is evicted", async () => {
    const { session, agentCalls } = createSession({ info: { id: "ses" } })
    const checkpoint = createCompactionCheckpoint(session)
    for (let index = 0; index < 257; index++) {
      checkpoint.capture(`ses_${index}`, { agent: `agent-${index}`, model: captured.model })
    }

    const oldest = await checkpoint.restore("ses_0")
    const latest = await checkpoint.restore("ses_256")

    expect(oldest.outcome).toBe("none")
    expect(latest.outcome).toBe("restored")
    expect(agentCalls).toEqual([{ sessionID: "ses_256", agent: "agent-256" }])
  })
})
