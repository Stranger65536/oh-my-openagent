import type { Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionContext } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { deduplicateToolOutputs, resolveContextWindowDeduplication } from "./context-window-pruning-deduplication"
import { modelContextLimit, shouldRegisterContextWindowPruning } from "./context-window-pruning-policy"
import { sanitizeEmptyContent } from "./context-window-pruning-sanitize"
import { pruneAggressiveOutputs } from "./context-window-pruning-truncation"

const logTag = "[opencode-v2] context window pruning"

type Scope = "context" | "compaction"

export async function registerContextWindowPruning(
  ctx: Pick<Plugin.Context, "session" | "model" | "location">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!shouldRegisterContextWindowPruning(config, ctx.location.workspaceID)) return undefined
  const aggressive = config?.experimental?.aggressive_truncation === true
  const deduplication = resolveContextWindowDeduplication(config)
  const directory = ctx.location.directory
  const registrations: Array<{ dispose(): Promise<void> | void }> = []
  let active = true
  let disposed = false

  async function shape(event: SessionContext, scope: Scope): Promise<void> {
    if (!active || !Array.isArray(event.messages)) return
    try {
      let messages = event.messages
      const repaired = sanitizeEmptyContent(messages)
      if (repaired.changed) {
        messages = repaired.messages
        if (!active) return
        event.messages = messages
      }
      let prunedDuplicateCalls = 0
      let prunedDuplicateOutputs = 0
      if (deduplication) {
        const deduplicated = deduplicateToolOutputs(messages, deduplication.protectedTools)
        if (deduplicated.changed) {
          messages = deduplicated.messages
          event.messages = messages
        }
        prunedDuplicateCalls = deduplicated.prunedCalls
        prunedDuplicateOutputs = deduplicated.prunedOutputs
      }
      let truncatedOutputs = 0
      let bytesRemoved = 0
      let targetBytesToRemove = 0
      let estimatedTokens: number | undefined
      let maxTokens: number | undefined
      let sufficient: boolean | undefined
      if (aggressive) {
        const { data } = await ctx.model.list({ location: { directory }, types: ["chat"] })
        if (!active) return
        const limit = modelContextLimit(data, event.model)
        if (limit !== undefined) {
          const pruned = pruneAggressiveOutputs({
            system: event.system,
            messages,
            tools: event.tools,
            maxTokens: limit,
          })
          if (pruned.changed) {
            messages = pruned.messages
            event.messages = messages
          }
          truncatedOutputs = pruned.truncatedCount
          bytesRemoved = pruned.bytesRemoved
          targetBytesToRemove = pruned.targetBytesToRemove
          estimatedTokens = pruned.estimatedTokens
          maxTokens = pruned.maxTokens
          sufficient = pruned.sufficient
        }
      }
      if (!repaired.changed && truncatedOutputs === 0 && prunedDuplicateOutputs === 0) return
      log(`${logTag} applied`, {
        sessionID: event.sessionID,
        scope,
        repairedMessages: repaired.repairedMessages,
        removedMessages: repaired.removedMessages,
        replacedTextParts: repaired.replacedTextParts,
        injectedTextParts: repaired.injectedTextParts,
        prunedDuplicateCalls,
        prunedDuplicateOutputs,
        truncatedOutputs,
        bytesRemoved,
        targetBytesToRemove,
        estimatedTokens,
        maxTokens,
        sufficient,
      })
    } catch (error) {
      if (active) {
        log(`${logTag} failed`, { sessionID: event.sessionID, scope, errorType: errorType(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    const pending = registrations.splice(0)
    const results = await Promise.allSettled(pending.map(async (registration) => registration.dispose()))
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 context window pruning cleanup failed")
  }

  try {
    registrations.push(
      await ctx.session.hook("context", async (event) => {
        if (!active) return
        await shape(event, "context")
      }),
    )
    registrations.push(
      await ctx.session.hook("compaction", async (event: SessionCompaction) => {
        if (!active || event.result !== undefined) return
        await shape(event, "compaction")
      }),
    )
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 context window pruning setup and cleanup failed")
    }
    throw error
  }
}
