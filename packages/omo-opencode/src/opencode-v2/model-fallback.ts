import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { log } from "../shared/logger"
import { createModelFallbackController } from "./model-fallback-controller"
import { resolveFallbackPolicy } from "./model-fallback-policy"
import { readRosterConfig } from "./register-agents"

const PROGRESS_EVENTS = [
  "session.step.started",
  "session.step.first-token",
  "session.step.streamed",
  "session.step.ended",
  "session.step.failed",
  "session.text.started",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.started",
  "session.reasoning.delta",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.input.delta",
  "session.tool.input.ended",
  "session.tool.called",
  "session.tool.durable",
  "session.tool.progress",
  "session.tool.success",
  "session.tool.failed",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
] as const
const PROGRESS_EVENT_SET = new Set<string>(PROGRESS_EVENTS)
const WATCHED_EVENTS = [
  "session.created",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.model.selected",
  "session.deleted",
  "session.idle",
  ...PROGRESS_EVENTS,
] as const

export async function registerModelFallback(
  ctx: Plugin.Context,
  hookConfig: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (ctx.location.workspaceID) return undefined
  if (!resolveFallbackPolicy(hookConfig)) return undefined

  const { directory } = ctx.location
  const readConfig = () => {
    const result = readRosterConfig(directory, { substituteDisabledProviderModels: false })
    return result.valid ? result.config : undefined
  }
  let active = true
  let disposed = false
  const controller = createModelFallbackController({ ctx, readConfig, isActive: () => active })
  const registrations: Array<{ dispose(): unknown }> = []
  const stop = new AbortController()
  let watching: Promise<void> = Promise.resolve()
  try {
    registrations.push(
      await ctx.session.hook("model.request", (event) => {
        if (!active) return
        controller.recordRequest(event)
      }),
    )
    registrations.push(
      await ctx.session.hook("retry", async (event) => {
        try {
          await controller.handleRetry(event)
        } catch {
          if (active) log("[opencode-v2] could not evaluate the model fallback retry")
        }
      }),
    )
    registrations.push(
      await ctx.session.hook("experimental.model.resolve", async (event) => {
        try {
          await controller.resolvePrimary(event)
        } catch {
          if (active) log("[opencode-v2] could not evaluate the model fallback preview")
        }
      }),
    )
    registrations.push(
      await ctx.session.hook("prompt", async (event) => {
        if (!active) return
        try {
          await controller.handlePrompt(event.sessionID)
        } catch {
          if (active) log("[opencode-v2] could not evaluate the runtime fallback watchdog prompt")
        }
      }),
    )
    registrations.push(
      await ctx.session.hook("experimental.idle", (event) => {
        if (!active) return
        controller.handleProgress(event.sessionID, "experimental.idle")
      }),
    )
    watching = (async () => {
      for await (const event of ctx.event.subscribe({
        types: [...WATCHED_EVENTS],
        signal: stop.signal,
      })) {
        if (stop.signal.aborted) return
        const location = event.location
        if (
          location &&
          (location.directory !== ctx.location.directory || location.workspaceID !== ctx.location.workspaceID)
        ) {
          continue
        }
        if (event.type === "session.created") {
          const sessionID = event.data?.sessionID
          const parentID = event.data?.parentID
          if (typeof sessionID === "string") {
            controller.observeSessionCreated(sessionID, typeof parentID === "string" ? parentID : undefined)
          }
          continue
        }
        if (event.type === "session.inbox.enqueued") {
          const { sessionID, inboxID, item } = event.data
          if (item.type === "compaction") controller.recordCompactionInbox(sessionID, inboxID)
          continue
        }
        if (event.type === "session.inbox.delivered") {
          const { sessionID, inboxID } = event.data
          if (controller.consumeCompactionInbox(sessionID, inboxID)) continue
        }
        if (event.type === "session.model.selected") {
          const { sessionID, model } = event.data
          controller.handleLifecycle(event.type, sessionID, { providerID: model.providerID, id: model.id })
          continue
        }
        const sessionID = "sessionID" in event.data ? event.data.sessionID : undefined
        if (typeof sessionID !== "string") continue
        if (event.type === "session.idle" || PROGRESS_EVENT_SET.has(event.type)) {
          controller.handleProgress(sessionID, event.type)
          continue
        }
        controller.handleLifecycle(event.type, sessionID)
      }
    })()
      .catch(() => {
        if (!stop.signal.aborted) log("[opencode-v2] could not observe session fallback lifecycle")
      })
      .then(() => undefined)
  } catch (error) {
    active = false
    stop.abort()
    controller.clear()
    await Promise.allSettled(registrations.map(async (registration) => registration.dispose()))
    await watching
    throw error
  }

  return async () => {
    if (disposed) return
    disposed = true
    active = false
    stop.abort()
    controller.clear()
    await Promise.allSettled([watching, ...registrations.map(async (registration) => registration.dispose())])
  }
}
