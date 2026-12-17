import type { Plugin } from "@opencode/plugin"
import { isCompactionAgent } from "../shared/compaction-marker"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { rememberLatest } from "../shared/remember-latest"

export type CompactionCheckpointModel = {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

type CompactionCheckpoint = {
  readonly agent: string
  readonly model?: CompactionCheckpointModel
}

type CompactionSelection = {
  readonly agent?: string
  readonly model?: CompactionCheckpointModel
}

type CheckpointSession = Pick<Plugin.Context["session"], "get" | "switchAgent" | "switchModel">

export type CompactionCheckpointOutcome = {
  readonly outcome: "none" | "preserved" | "restored" | "failed" | "skipped"
  readonly restored: readonly ("agent" | "model")[]
  readonly errorTypes: readonly string[]
}

const MAX_CHECKPOINTS = 256

function readModel(value: unknown): CompactionCheckpointModel | undefined {
  if (!value || typeof value !== "object") return undefined
  const model = value as { providerID?: unknown; id?: unknown; variant?: unknown }
  if (typeof model.providerID !== "string" || model.providerID.length === 0) return undefined
  if (typeof model.id !== "string" || model.id.length === 0) return undefined
  return {
    providerID: model.providerID,
    id: model.id,
    ...(typeof model.variant === "string" && model.variant.length > 0 ? { variant: model.variant } : {}),
  }
}

function readAgent(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0 || isCompactionAgent(value)) return undefined
  return value
}

function readSessionSelection(info: unknown): CompactionSelection | undefined {
  if (!info || typeof info !== "object") return undefined
  const session = info as { agent?: unknown; model?: unknown }
  const agent = typeof session.agent === "string" ? session.agent : undefined
  const model = readModel(session.model)
  return {
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
  }
}

export function createCompactionCheckpoint(session: CheckpointSession) {
  const checkpoints = new Map<string, CompactionCheckpoint>()

  function capture(sessionID: string, event: { readonly agent?: unknown; readonly model?: unknown }): void {
    checkpoints.delete(sessionID)
    const agent = readAgent(event.agent)
    if (!agent) return
    const model = readModel(event.model)
    rememberLatest(checkpoints, sessionID, { agent, ...(model ? { model } : {}) }, MAX_CHECKPOINTS)
  }

  async function restore(sessionID: string): Promise<CompactionCheckpointOutcome> {
    const checkpoint = checkpoints.get(sessionID)
    if (!checkpoint) return { outcome: "none", restored: [], errorTypes: [] }

    let info: unknown
    try {
      info = await session.get({ sessionID })
    } catch (error) {
      const type = errorType(error)
      log("[opencode-v2] compaction selection recovery skipped", { sessionID, stage: "session-read", errorType: type })
      return { outcome: "skipped", restored: [], errorTypes: [type] }
    }
    const current = readSessionSelection(info)
    if (!current) {
      log("[opencode-v2] compaction selection recovery skipped", { sessionID, stage: "session-missing" })
      return { outcome: "skipped", restored: [], errorTypes: [] }
    }

    const agentLost = !current.agent || isCompactionAgent(current.agent)
    const modelLost = !current.model
    if (!agentLost && !modelLost) {
      log("[opencode-v2] compaction selection preserved", { sessionID })
      return { outcome: "preserved", restored: [], errorTypes: [] }
    }

    const attempts: Array<{ readonly kind: "agent" | "model"; readonly run: () => Promise<void> }> = []
    if (agentLost && checkpoint.agent) {
      const agent = checkpoint.agent
      attempts.push({ kind: "agent", run: () => session.switchAgent({ sessionID, agent }) })
    }
    if (modelLost && checkpoint.model) {
      const model = checkpoint.model
      attempts.push({ kind: "model", run: () => session.switchModel({ sessionID, model }) })
    }
    if (attempts.length === 0) return { outcome: "preserved", restored: [], errorTypes: [] }

    const results = await Promise.allSettled(
      attempts.map(async (attempt) => {
        await attempt.run()
        return attempt.kind
      }),
    )
    const restored: Array<"agent" | "model"> = []
    const errorTypes: string[] = []
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") restored.push(attempts[index].kind)
      else errorTypes.push(errorType(result.reason))
    }
    if (errorTypes.length > 0) {
      log("[opencode-v2] compaction selection recovery failed", {
        sessionID,
        attempted: attempts.map(({ kind }) => kind),
        restored,
        errorTypes,
      })
      return { outcome: "failed", restored, errorTypes }
    }
    log("[opencode-v2] compaction selection restored", { sessionID, restored })
    return { outcome: "restored", restored, errorTypes }
  }

  function clear(sessionID: string): void {
    checkpoints.delete(sessionID)
  }

  function clearAll(): void {
    checkpoints.clear()
  }

  return { capture, restore, clear, clearAll }
}
