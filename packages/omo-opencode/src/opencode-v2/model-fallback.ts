import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { log } from "../shared/logger"
import { createModelFallbackController } from "./model-fallback-controller"
import { resolveFallbackPolicy } from "./model-fallback-policy"
import { readRosterConfig } from "./register-agents"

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
    watching = (async () => {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.inbox.delivered",
          "session.model.selected",
          "session.deleted",
        ],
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
        const sessionID = "sessionID" in event.data ? event.data.sessionID : undefined
        if (typeof sessionID === "string") controller.handleLifecycle(event.type, sessionID)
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
    active = false
    stop.abort()
    controller.clear()
    await Promise.allSettled([watching, ...registrations.map(async (registration) => registration.dispose())])
  }
}
