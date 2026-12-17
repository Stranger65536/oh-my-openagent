import { parseModelString } from "@oh-my-opencode/model-core"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { AgentEditor } from "@opencode/plugin/promise/agent"
import { log } from "../shared/logger"

export type Contribution = (editor: AgentEditor) => void
export type NativeAgent = Awaited<ReturnType<Plugin.Context["agent"]["get"]>>["data"]
type EnabledModel = {
  readonly providerID: string
  readonly id: string
  readonly variants?: ReadonlyArray<{ readonly id: string }>
}

export async function readNativeAgent(
  ctx: Plugin.Context,
  agentID: string,
  directory: string,
): Promise<NativeAgent | undefined> {
  try {
    const { data } = await ctx.agent.get({ agentID, location: { directory } })
    return data
  } catch (error) {
    if (!String(error).includes("Agent not found")) {
      log("[opencode-v2] could not read native agent", { agentID, error: String(error) })
    }
    return undefined
  }
}

export function nativePlanConfig(agent: NativeAgent | undefined): Record<string, unknown> | undefined {
  if (!agent) return undefined
  return {
    ...(agent.description !== undefined ? { description: agent.description } : {}),
    ...(agent.color !== undefined ? { color: agent.color } : {}),
  }
}

function nativeBuildConfig(agent: NativeAgent | undefined): Record<string, unknown> {
  if (!agent) return {}
  const config: Record<string, unknown> = {}
  if (agent.description !== undefined) config.description = agent.description
  if (agent.system !== undefined) config.prompt = agent.system
  if (agent.mode !== undefined) config.mode = agent.mode
  if (agent.color !== undefined) config.color = agent.color
  if (agent.model !== undefined) {
    config.model = `${agent.model.providerID}/${agent.model.id}`
    if (agent.model.variant !== undefined) config.variant = agent.model.variant
  }
  if (agent.steps !== undefined) config.maxSteps = agent.steps
  const body = agent.request?.body
  if (typeof body?.temperature === "number") config.temperature = body.temperature
  if (typeof body?.top_p === "number") config.top_p = body.top_p
  return config
}

export function openCodeBuilderConfig(
  nativeBuild: NativeAgent | undefined,
  override: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    ...nativeBuildConfig(nativeBuild),
    mode: nativeBuild?.mode ?? "primary",
    description: `${nativeBuild?.description ?? "Build agent"} (OpenCode default)`,
  }
  if (!override) return base
  const merged: Record<string, unknown> = { ...base, ...override }
  if (merged.variant === undefined && typeof override.reasoning === "string") {
    merged.variant = override.reasoning
  }
  return merged
}

export function planDemotionContribution(
  nativePlan: NativeAgent | undefined,
  demoteConfig: Record<string, unknown>,
  model: Model.Ref | undefined,
  displayName?: string,
): Contribution | undefined {
  if (!nativePlan) return undefined
  return (editor) => {
    if (!editor.get("plan")) return
    editor.update("plan", (agent) => {
      agent.mode = "subagent"
      agent.hidden = true
      if (model) agent.model = model
      if (displayName !== undefined) agent.name = Agent.Name.make(displayName)
      if (typeof demoteConfig.temperature === "number") agent.request.body.temperature = demoteConfig.temperature
      if (typeof demoteConfig.top_p === "number") agent.request.body.top_p = demoteConfig.top_p
    })
  }
}

// V1 hides native build while Sisyphus is active. V2 keeps its native mode and permissions so the host default and model selection stay intact.
export function hiddenBuildContribution(
  nativeBuild: NativeAgent | undefined,
  displayName?: string,
): Contribution | undefined {
  if (!nativeBuild) return undefined
  return (editor) => {
    if (!editor.get("build")) return
    editor.update("build", (agent) => {
      agent.hidden = true
      if (displayName !== undefined) agent.name = Agent.Name.make(displayName)
    })
  }
}

export function resolvePlanModel(
  rawModel: string,
  variant: string | undefined,
  models: readonly EnabledModel[],
): Model.Ref | undefined {
  const parsed = parseModelString(rawModel)
  const separator = rawModel.indexOf("/")
  const providerID = parsed?.providerID ?? (separator > 0 ? rawModel.slice(0, separator) : "")
  const modelID = parsed?.modelID ?? (separator > 0 ? rawModel.slice(separator + 1) : "")
  if (!providerID || !modelID) return undefined
  const model = models.find((candidate) => candidate.providerID === providerID && candidate.id === modelID)
  if (!model) return undefined
  const wanted = variant ?? parsed?.variant
  const variantID =
    wanted && model.variants?.some((entry) => entry.id === wanted) ? Model.VariantID.make(wanted) : undefined
  return {
    providerID: Provider.ID.make(model.providerID),
    id: Model.ID.make(model.id),
    ...(variantID ? { variant: variantID } : {}),
  }
}
