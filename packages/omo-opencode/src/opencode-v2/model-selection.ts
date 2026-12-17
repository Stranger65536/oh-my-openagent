import { parseModelString } from "@oh-my-opencode/model-core"
import { Model, type Plugin } from "@opencode/plugin"
import type { SessionModelResolve } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { migrateDisabledAgents } from "../shared/disabled-agents"
import { isProviderDisabled } from "../shared/disabled-providers"
import { log } from "../shared/logger"
import { applyCompactionModelSelection } from "./compaction-model"
import { readRosterConfig } from "./register-agents"

export function configuredModelSelection(
  event: SessionModelResolve,
  config: OhMyOpenCodeConfig | undefined,
): { id: string; variant?: string } | undefined {
  const { agent, model } = event
  if (!config?.agents || !Object.hasOwn(config.agents, agent)) return
  if (migrateDisabledAgents(config.disabled_agents).includes(agent)) return
  if (isProviderDisabled(`${model.providerID}/${model.id}`, config.disabled_providers ?? [])) return

  const override = config.agents[agent]
  if (!override || override.disable || override.mode === "subagent") return
  const category = override.category ? config.categories?.[override.category] : undefined
  if (category?.disable) return
  const primary = category?.models === undefined ? category : category.models[0]
  const inherited =
    override.model === undefined ? (typeof primary === "string" ? { model: primary } : primary) : undefined
  const raw = override.model ?? inherited?.model
  const ref = raw === undefined ? undefined : parseModelString(raw)
  if (raw !== undefined && ref?.providerID !== model.providerID) return
  const id = ref?.modelID ?? model.id
  const variant = override.reasoning ?? inherited?.reasoning ?? override.variant ?? ref?.variant ?? inherited?.variant
  return { id, variant }
}

function configuredSelection(event: SessionModelResolve, config: OhMyOpenCodeConfig | undefined) {
  const selection = configuredModelSelection(event, config)
  if (!selection) return
  const { id, variant } = selection
  const { model } = event
  if (id === model.id && (variant === undefined || variant === model.variant)) return
  return selection
}

export async function registerModelSelection(ctx: Plugin.Context): Promise<Plugin.Cleanup> {
  const { directory } = ctx.location
  const readSelection = (event: SessionModelResolve) => {
    // A V1 fallback for a disabled configured model is not an explicit preview selection.
    const { config, valid } = readRosterConfig(directory, { substituteDisabledProviderModels: false })
    return valid ? configuredSelection(event, config) : undefined
  }
  let active = true
  const registration = await ctx.session.hook("experimental.model.resolve", async (event) => {
    if (!active) return
    if (event.kind === "compaction") {
      try {
        await applyCompactionModelSelection(ctx, event, () => active)
      } catch {
        if (active) log("[opencode-v2] could not apply the compaction model selection")
      }
      return
    }
    if (event.kind !== "primary") return
    try {
      if (!readSelection(event)) return
      const [session, { data: agent }] = await Promise.all([
        ctx.session.get({ sessionID: event.sessionID }),
        ctx.agent.get({ agentID: event.agent, location: { directory } }),
      ])
      if (!active || session.model || session.parentID || !agent || agent.model || agent.mode === "subagent") return

      const { data: models } = await ctx.model.list({ location: { directory }, types: ["chat"] })
      if (!active) return
      // A configuration reload can remove or deny the selection while the host reads are in flight.
      const selection = readSelection(event)
      if (!selection) return
      const { id } = selection
      let { variant } = selection
      const target = models.find(
        (model) => model.enabled && model.providerID === event.model.providerID && model.id === id,
      )
      if (!target) return
      if (variant !== undefined && variant !== "default" && !target.variants.some((entry) => entry.id === variant)) {
        if (variant !== "auto" || id === event.model.id) return
        variant = undefined
      }

      event.model = {
        providerID: event.model.providerID,
        id: Model.ID.make(id),
        ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
      }
    } catch {
      if (active) log("[opencode-v2] could not validate the request model selection")
    }
  })
  return async () => {
    active = false
    await registration.dispose()
  }
}
