import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { isProviderDisabled } from "../shared/disabled-providers"
import { log } from "../shared/logger"
import { resolveModelPipeline } from "../shared/model-resolution-pipeline"
import { readVisionCapableModelsCache } from "../shared/vision-capable-models-cache"
import { MULTIMODAL_LOOKER_AGENT } from "../tools/look-at/constants"
import { buildMultimodalLookerFallbackChain } from "../tools/look-at/multimodal-fallback-chain"

export interface LookAtModelRef {
  providerID: string
  id: string
  variant?: string
}

type LookAtModelContext = Pick<Plugin.Context, "location" | "agent" | "model">
type AgentInfo = Awaited<ReturnType<Plugin.Context["agent"]["get"]>>["data"]
type CatalogModel = Awaited<ReturnType<Plugin.Context["model"]["list"]>>["data"][number]

function toModelRef(model: AgentInfo["model"]): LookAtModelRef | undefined {
  if (!model) return undefined
  return {
    providerID: String(model.providerID),
    id: String(model.id),
    ...(model.variant === undefined ? {} : { variant: String(model.variant) }),
  }
}

async function resolveRegisteredModel(ctx: LookAtModelContext, directory: string): Promise<LookAtModelRef | undefined> {
  try {
    const { data } = await ctx.agent.get({
      agentID: MULTIMODAL_LOOKER_AGENT,
      location: { directory },
    })
    const resolved = toModelRef(data?.model)
    if (resolved) {
      log("[look_at] Using registered multimodal-looker model", {
        model: `${resolved.providerID}/${resolved.id}`,
      })
    }
    return resolved
  } catch (error) {
    log("[look_at] Failed to resolve registered multimodal-looker model info", error)
    return undefined
  }
}

function supportedVariant(target: CatalogModel, variant: string | undefined): string | undefined {
  if (variant === undefined) return undefined
  return target.variants.some((entry) => entry.id === variant) ? variant : undefined
}

async function resolveDynamicModel(
  ctx: LookAtModelContext,
  config: OhMyOpenCodeConfig | undefined,
): Promise<LookAtModelRef | undefined> {
  try {
    const directory = ctx.location.directory
    const { data: models } = await ctx.model.list({ location: { directory }, types: ["chat"] })
    const disabledProviders = config?.disabled_providers ?? []
    const enabled = models.filter(
      (model) => model.enabled && !isProviderDisabled(`${model.providerID}/${model.id}`, disabledProviders),
    )
    if (enabled.length === 0) return undefined
    const resolution = resolveModelPipeline({
      constraints: {
        availableModels: new Set(enabled.map((model) => `${model.providerID}/${model.id}`)),
        connectedProviders: [...new Set(enabled.map((model) => String(model.providerID)))],
      },
      policy: { fallbackChain: buildMultimodalLookerFallbackChain(readVisionCapableModelsCache()) },
    })
    if (!resolution) return undefined
    const [providerID, ...rest] = resolution.model.split("/")
    const id = rest.join("/")
    if (!providerID || !id) return undefined
    const target = enabled.find((model) => String(model.providerID) === providerID && model.id === id)
    if (!target) return undefined
    const variant = supportedVariant(target, resolution.variant)
    log("[look_at] No registered model, using dynamic resolution", { model: `${providerID}/${id}` })
    return { providerID, id, ...(variant === undefined ? {} : { variant }) }
  } catch (error) {
    log("[look_at] Failed to resolve multimodal-looker model info", error)
    return undefined
  }
}

export async function resolveLookAtModel(
  ctx: LookAtModelContext,
  config: OhMyOpenCodeConfig | undefined,
): Promise<LookAtModelRef | undefined> {
  const registered = await resolveRegisteredModel(ctx, ctx.location.directory)
  if (registered) return registered
  return resolveDynamicModel(ctx, config)
}
