import { clearPluginComponentsCache } from "@oh-my-opencode/claude-code-compat-core/claude-code-plugin-loader"
import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { validatePluginConfig } from "../config/validate"
import { log } from "../shared/logger"
import { buildAgentRoster } from "./build-agent-roster"

export function readRosterConfig(
  directory: string,
  options?: Parameters<typeof validatePluginConfig>[3],
): { config: OhMyOpenCodeConfig | undefined; valid: boolean } {
  const result = validatePluginConfig(directory, process.env, ({ error }) => log("[opencode-v2] " + error), options)
  if (!result.unreadable && !result.droppedValues) return { config: result.config, valid: result.valid }
  log("[opencode-v2] ignored incomplete OmO config for the roster", { path: result.path })
  return { config: undefined, valid: result.valid }
}

export async function registerAgents(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
  options: { prometheusMdOnlyGuardActive?: boolean } = {},
): Promise<Plugin.Cleanup> {
  const prometheusMdOnlyGuardActive = options.prometheusMdOnlyGuardActive ?? false
  let roster: Awaited<ReturnType<typeof buildAgentRoster>> = []
  const stop = new AbortController()
  const initialized = Promise.withResolvers<undefined>()
  const resolveRoster = async () => {
    try {
      return config ? await buildAgentRoster(ctx, config, prometheusMdOnlyGuardActive) : []
    } catch (error) {
      if (!stop.signal.aborted) log("[opencode-v2] could not resolve agent models", { error: String(error) })
      return []
    }
  }
  const refresh = async () => {
    for await (const event of ctx.event.subscribe({
      types: ["config.updated", "model.updated"],
      signal: stop.signal,
    })) {
      if (event.location && event.location.directory !== ctx.location.directory) continue
      await initialized.promise
      if (stop.signal.aborted) return
      try {
        if (event.type === "config.updated") clearPluginComponentsCache()
        config = readRosterConfig(ctx.location.directory).config ?? config
        const next = await resolveRoster()
        if (stop.signal.aborted) return
        roster = next
        await ctx.agent.reload()
      } catch (error) {
        if (!stop.signal.aborted) log("[opencode-v2] could not refresh the roster", { error: String(error) })
      }
    }
  }
  const refreshed = refresh().catch((error: unknown) => {
    if (!stop.signal.aborted) log("[opencode-v2] roster refresh failed", { error: String(error) })
  })
  try {
    roster = await resolveRoster()
    const registration = await ctx.agent.transform((editor) => {
      for (const contribute of roster) contribute(editor)
    })
    initialized.resolve(undefined)
    return async () => {
      stop.abort()
      await refreshed
      await registration.dispose()
    }
  } catch (error) {
    stop.abort()
    initialized.resolve(undefined)
    await refreshed
    throw error
  }
}
