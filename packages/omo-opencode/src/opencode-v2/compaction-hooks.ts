import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { COMPACTION_CONTEXT_PROMPT } from "../hooks/compaction-context-injector/compaction-context-prompt"
import { STOP_CONTINUATION_PATTERN } from "../hooks/keyword-detector/constants"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { rememberLatest } from "../shared/remember-latest"
import { createSystemDirective, SystemDirectiveTypes } from "../shared/system-directive"
import { createCompactionCheckpoint } from "./compaction-checkpoint"
import { createCompactionObserver } from "./compaction-observer"
import { appendNativeTodoContext } from "./compaction-todos"

const marker = createSystemDirective(SystemDirectiveTypes.COMPACTION_CONTEXT)
const guidance = COMPACTION_CONTEXT_PROMPT
const continuationText =
  "Automatic compaction completed. Continue from the compacted summary, resuming the active todos and the next action without repeating completed work."
const continuationDescription = "Continue after automatic compaction"
const continuationKey = "oh-my-openagent.compaction-continuation"
const continuationLog = "[opencode-v2] compaction continuation"
const todoLog = "[opencode-v2] compaction todo preservation skipped"
const maxTrackedSessions = 256

type PendingContinuation = { readonly startEventID: string }
type Registration = { dispose(): Promise<void> | void }

export async function registerCompactionHooks(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("compaction-context-injector")) return

  const stop = new AbortController()
  const preserveTodos = !config.disabled_hooks?.includes("compaction-todo-preserver")
  const registrations: Registration[] = []
  const pendingContinuations = new Map<string, PendingContinuation>()
  const compactionAgents = new Map<string, string | undefined>()
  const checkpoint = createCompactionCheckpoint(ctx.session)
  const observer = createCompactionObserver({
    ctx,
    signal: stop.signal,
    pendingContinuations,
    compactionAgents,
    checkpoint,
  })

  let watching: Promise<void> | undefined
  let disposed = false
  try {
    registrations.push(
      await ctx.session.hook("compaction", async (event) => {
        if (stop.signal.aborted) return
        rememberLatest(compactionAgents, event.sessionID, event.agent, maxTrackedSessions)
        checkpoint.capture(event.sessionID, event)
        const alreadyGuided = () =>
          Boolean(event.result) || event.system.some(({ text }) => text === guidance || text.startsWith(`${marker}\n`))
        if (alreadyGuided()) return
        const text = preserveTodos
          ? await appendNativeTodoContext(ctx.session, event.sessionID, guidance, (stage, type) => {
              if (!stop.signal.aborted) log(todoLog, { sessionID: event.sessionID, stage, errorType: type })
            })
          : guidance
        if (stop.signal.aborted || alreadyGuided()) return
        event.system.push({ type: "text", text })
      }),
    )

    registrations.push(
      await ctx.session.hook("prompt", (event) => {
        if (stop.signal.aborted) return
        const pending = pendingContinuations.get(event.sessionID)
        if (!pending) return
        pendingContinuations.delete(event.sessionID)
        if (typeof event.prompt?.text === "string" && STOP_CONTINUATION_PATTERN.test(event.prompt.text)) {
          log(continuationLog, {
            sessionID: event.sessionID,
            startEventID: pending.startEventID,
            reason: "auto",
            outcome: "stopped",
          })
        }
      }),
    )

    registrations.push(
      await ctx.session.hook("experimental.idle", async (event) => {
        if (stop.signal.aborted) return
        const pending = pendingContinuations.get(event.sessionID)
        if (!pending) return
        if (Array.isArray(event.background) && event.background.some((work) => work.sessionID === event.sessionID))
          return
        pendingContinuations.delete(event.sessionID)
        try {
          await ctx.session.synthetic({
            sessionID: event.sessionID,
            text: continuationText,
            description: continuationDescription,
            metadata: { [continuationKey]: { sessionID: event.sessionID, startEventID: pending.startEventID } },
          })
          log(continuationLog, {
            sessionID: event.sessionID,
            startEventID: pending.startEventID,
            reason: "auto",
            outcome: "admitted",
          })
        } catch (error) {
          log(continuationLog, {
            sessionID: event.sessionID,
            startEventID: pending.startEventID,
            reason: "auto",
            outcome: "failed",
            errorType: errorType(error),
          })
        }
      }),
    )

    watching = observer
      .observe()
      .catch(() => {
        if (!stop.signal.aborted) log("[opencode-v2] could not observe session compaction")
      })
      .finally(() => {
        observer.flushOnShutdown()
      })

    return async () => {
      if (disposed) return
      disposed = true
      stop.abort()
      pendingContinuations.clear()
      compactionAgents.clear()
      checkpoint.clearAll()
      const pending = registrations.splice(0)
      const results = await Promise.allSettled([
        watching,
        ...pending.map(async (registration) => registration.dispose()),
      ])
      const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
      if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 compaction hook cleanup failed")
    }
  } catch (error) {
    stop.abort()
    pendingContinuations.clear()
    compactionAgents.clear()
    checkpoint.clearAll()
    const results = await Promise.allSettled(registrations.map(async (registration) => registration.dispose()))
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) {
      throw new AggregateError([error, ...errors], "OpenCode 2 compaction hook setup and cleanup failed")
    }
    throw error
  }
}
