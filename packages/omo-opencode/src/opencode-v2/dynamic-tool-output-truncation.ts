import type { Plugin } from "@opencode/plugin"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { toolOutputTokenLimit } from "../hooks/tool-output-truncation-policy"
import { log } from "../shared/logger"
import { rememberLatest } from "../shared/remember-latest"
import { CONTEXT_WINDOW_TRUNCATION_NOTICE } from "../shared/token-limit-truncator"
import {
  computeContextWindowUsage,
  CONTEXT_USAGE_TIMEOUT_MS,
  CONTEXT_WINDOW_EXHAUSTED_MESSAGE,
  effectiveOutputTokenLimit,
  latestMeasuredAssistant,
  readModelRef,
  resolveContextLimit,
  resultText,
  suppressResultContent,
  truncateResultContent,
  type ContextWindowUsage,
  type ModelRef,
} from "./dynamic-tool-output-truncation-policy"

const HOOK_NAME = "tool-output-truncator"
const MAX_TRACKED_SESSIONS = 256

export type ToolOutputTruncationContext = Pick<Plugin.Context, "tool"> &
  Partial<Pick<Plugin.Context, "session" | "model" | "location">>

type ContextUsageContext = Partial<Pick<Plugin.Context, "session" | "model" | "location">>

export async function resolveContextWindowUsage(
  ctx: ContextUsageContext,
  sessionID: string,
  trackedModels?: ReadonlyMap<string, ModelRef>,
  options: { timeoutMs?: number } = {},
): Promise<ContextWindowUsage | undefined> {
  const { session, model: modelDomain, location } = ctx
  const directory = location?.directory
  if (typeof session?.context !== "function" || typeof modelDomain?.list !== "function" || !directory) return undefined
  // shortcut: public 2.5.1 exposes no contextUsage hook; session.get.tokens is cumulative and the current
  // step's tokens are committed after its tool hooks, so the latest measured assistant message is used.
  const timeoutMs = options.timeoutMs ?? CONTEXT_USAGE_TIMEOUT_MS
  const signal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
  const requestOptions = signal ? { signal } : undefined
  try {
    const messages = await session.context({ sessionID }, requestOptions)
    const measured = latestMeasuredAssistant(messages)
    if (!measured) return undefined
    const model = trackedModels?.get(sessionID) ?? measured.model
    if (!model) return undefined
    const { data: models } = await modelDomain.list({ location: { directory }, types: ["chat"] }, requestOptions)
    const contextLimit = resolveContextLimit(models, model)
    if (contextLimit === undefined) return undefined
    return computeContextWindowUsage(measured.usedTokens, contextLimit)
  } catch (error) {
    log("[opencode-v2] tool-output-truncator context usage unavailable", {
      sessionID,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

export async function registerDynamicToolOutputTruncation(
  ctx: ToolOutputTruncationContext,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME) || ctx.location?.workspaceID) return
  const truncateAll = config.experimental?.truncate_all_tool_outputs ?? false
  const trackedModels = new Map<string, ModelRef>()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let active = true
  let disposed = false

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    trackedModels.clear()
    const results = await Promise.allSettled(
      registrations.splice(0).map(async (registration) => registration.dispose()),
    )
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 tool output truncation cleanup failed")
  }

  async function applyTruncation(event: ToolHooks["execute.after"]): Promise<void> {
    if (!active || event.status !== "completed" || event.codemode) return
    if (event.result.metadata?.truncated === true) return
    const targetMaxTokens = toolOutputTokenLimit(event.tool, truncateAll)
    if (targetMaxTokens === undefined) return
    const content = event.result.content
    const text = resultText(content)
    if (text === undefined) return
    if (text === CONTEXT_WINDOW_EXHAUSTED_MESSAGE || CONTEXT_WINDOW_TRUNCATION_NOTICE.test(text)) return

    const usage = await resolveContextWindowUsage(ctx, event.sessionID, trackedModels)
    if (!active) return
    const maxTokens = effectiveOutputTokenLimit(targetMaxTokens, usage)
    if (maxTokens <= 0) {
      const suppressed = suppressResultContent(content)
      if (suppressed !== content) event.result = { ...event.result, content: suppressed }
      return
    }
    const truncated = truncateResultContent(content, maxTokens)
    if (truncated !== content) event.result = { ...event.result, content: truncated }
  }

  try {
    if (typeof ctx.session?.hook === "function") {
      registrations.push(
        await ctx.session.hook("model.request", (event) => {
          if (!active || event.kind !== "primary") return
          const model = readModelRef(event.model)
          if (!model) return
          rememberLatest(trackedModels, String(event.sessionID), model, MAX_TRACKED_SESSIONS)
        }),
      )
    }
    registrations.push(await ctx.tool.hook("execute.after", applyTruncation))
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 tool output truncation setup and cleanup failed")
    }
    throw error
  }
}
