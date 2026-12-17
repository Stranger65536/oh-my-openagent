import { normalizeReasoning } from "@oh-my-opencode/model-core"
import { Model, type Plugin } from "@opencode/plugin"
import type { SessionModelResolve } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { getAgentConfigKey } from "../shared/agent-display-names"
import { log } from "../shared/logger"
import { readRosterConfig } from "./register-agents"

type ModelRefLike = {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

export type CompactionModelTarget =
  | { readonly kind: "none" }
  | { readonly kind: "cross-provider"; readonly providerID: string; readonly modelID: string }
  | { readonly kind: "configured"; readonly id: string; readonly variant?: string }

type CompactionModelInput = {
  readonly agent: string
  readonly model: ModelRefLike
}

export function splitCompactionModel(raw: string): { providerID: string; modelID: string } | undefined {
  const parts = raw.split("/")
  if (parts.length < 2) return undefined
  const providerID = parts[0]
  const modelID = parts.slice(1).join("/")
  if (!providerID || !modelID) return undefined
  return { providerID, modelID }
}

export function configuredCompactionTarget(
  event: CompactionModelInput,
  config: Pick<OhMyOpenCodeConfig, "agents"> | undefined,
): CompactionModelTarget {
  if (!config?.agents) return { kind: "none" }
  const agentConfig = config.agents[getAgentConfigKey(event.agent)]
  const compaction = agentConfig?.compaction
  if (!compaction) return { kind: "none" }
  const variant = compaction.reasoning ?? compaction.variant
  if (compaction.model === undefined) {
    return variant === undefined ? { kind: "none" } : { kind: "configured", id: event.model.id, variant }
  }
  const parsed = splitCompactionModel(compaction.model)
  if (!parsed) return { kind: "none" }
  if (parsed.providerID !== event.model.providerID) return { kind: "cross-provider", ...parsed }
  return { kind: "configured", id: parsed.modelID, ...(variant === undefined ? {} : { variant }) }
}

type CatalogModel = {
  readonly providerID: string
  readonly id: string
  readonly enabled: boolean
  readonly variants: ReadonlyArray<{ readonly id: string }>
}

function chooseVariant(
  configured: string | undefined,
  variants: ReadonlyArray<{ readonly id: string }> | undefined,
): string | undefined {
  if (configured === undefined) return undefined
  const trimmed = configured.trim()
  if (!trimmed || trimmed === "default" || !variants) return undefined
  const ids = new Set(variants.map((variant) => variant.id))
  if (ids.has(trimmed)) return trimmed
  const normalized = normalizeReasoning(trimmed)
  if (normalized.level === "off") return ids.has("none") ? "none" : ids.has("off") ? "off" : undefined
  if (normalized.level && ids.has(normalized.level)) return normalized.level
  return normalized.passthrough && ids.has(normalized.passthrough) ? normalized.passthrough : undefined
}

async function resolveVariant(
  ctx: Plugin.Context,
  directory: string,
  target: { readonly providerID: string; readonly id: string },
  configured: string | undefined,
  event: SessionModelResolve,
  isActive: () => boolean,
): Promise<string | undefined> {
  if (configured === undefined || configured.trim() === "" || configured.trim() === "default") return undefined
  let catalog: CatalogModel[]
  try {
    const { data } = await ctx.model.list({ location: { directory }, types: ["chat"] })
    if (!isActive()) return undefined
    catalog = data
  } catch (error) {
    if (isActive()) {
      log("[opencode-v2] compaction reasoning skipped", {
        sessionID: event.sessionID,
        agent: event.agent,
        providerID: target.providerID,
        modelID: target.id,
        variant: configured,
        reason: "catalog-read-failed",
        error: String(error),
      })
    }
    return undefined
  }
  const model = catalog.find(
    (candidate) => candidate.enabled && candidate.providerID === target.providerID && candidate.id === target.id,
  )
  const variant = chooseVariant(configured, model?.variants)
  if (variant === undefined && isActive()) {
    log("[opencode-v2] compaction reasoning skipped", {
      sessionID: event.sessionID,
      agent: event.agent,
      providerID: target.providerID,
      modelID: target.id,
      variant: configured,
      reason: model ? "unsupported-variant" : "model-not-in-enabled-catalog",
    })
  }
  return variant
}

export async function applyCompactionModelSelection(
  ctx: Plugin.Context,
  event: SessionModelResolve,
  isActive: () => boolean,
): Promise<void> {
  if (ctx.location.workspaceID) return
  const { directory } = ctx.location
  const { config, valid } = readRosterConfig(directory, { substituteDisabledProviderModels: false })
  if (!valid || !config) return
  const target = configuredCompactionTarget(event, config)
  if (target.kind === "none") return
  if (target.kind === "cross-provider") {
    log("[opencode-v2] compaction model skipped: cross-provider selection is host-limited", {
      sessionID: event.sessionID,
      agent: event.agent,
      providerID: event.model.providerID,
      modelID: event.model.id,
      targetProviderID: target.providerID,
      targetModelID: target.modelID,
    })
    return
  }
  const providerID = event.model.providerID
  const variant = await resolveVariant(ctx, directory, { providerID, id: target.id }, target.variant, event, isActive)
  if (!isActive()) return
  const { model } = event
  if (target.id === model.id) {
    if (variant === undefined || variant === model.variant) return
    event.model = { providerID, id: model.id, variant: Model.VariantID.make(variant) }
    return
  }
  event.model = {
    providerID,
    id: Model.ID.make(target.id),
    ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
  }
}
