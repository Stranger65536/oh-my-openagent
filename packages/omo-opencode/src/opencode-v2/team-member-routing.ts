import type { Plugin } from "@opencode/plugin"
import type { RuntimeStateMember } from "../features/team-mode/types"
import { getAgentConfigKey } from "../shared/agent-display-names"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
type DesiredModel = { providerID: string; modelID: string; variant?: string }

type TeamMemberRoutingContext = Pick<Plugin.Context, "session"> & Partial<Pick<Plugin.Context, "agent" | "model">>

async function applyAgent(
  ctx: TeamMemberRoutingContext,
  sessionID: string,
  desiredAgent: string,
  current: SessionInfo,
): Promise<void> {
  if (current.agent === desiredAgent) return
  let agents: ReadonlyArray<{ id: string }>
  try {
    if (typeof ctx.agent?.list !== "function") {
      log("[opencode-v2] team member agent routing skipped: public agent list unavailable", {
        sessionID,
        agent: desiredAgent,
      })
      return
    }
    agents = (await ctx.agent.list()).data
  } catch (error) {
    log("[opencode-v2] team member agent routing skipped: agent list failed", {
      sessionID,
      agent: desiredAgent,
      error: errorMessage(error),
    })
    return
  }
  if (!agents.some((agent) => String(agent.id) === desiredAgent)) {
    log("[opencode-v2] team member agent routing skipped: agent unavailable", { sessionID, agent: desiredAgent })
    return
  }
  try {
    await ctx.session.switchAgent({ sessionID, agent: desiredAgent })
    log("[opencode-v2] team member agent routing applied", { sessionID, agent: desiredAgent })
  } catch (error) {
    log("[opencode-v2] team member agent routing failed", {
      sessionID,
      agent: desiredAgent,
      error: errorMessage(error),
    })
  }
}

async function applyModel(
  ctx: TeamMemberRoutingContext,
  sessionID: string,
  desired: DesiredModel,
  current: SessionInfo,
): Promise<void> {
  if (
    current.model?.providerID === desired.providerID &&
    current.model?.id === desired.modelID &&
    current.model?.variant === desired.variant
  ) {
    return
  }
  let models: ReadonlyArray<{
    id: string
    modelID?: string
    providerID: string
    enabled?: boolean
    variants?: ReadonlyArray<{ id: string }>
  }>
  try {
    if (typeof ctx.model?.list !== "function") {
      log("[opencode-v2] team member model routing skipped: public model list unavailable", {
        sessionID,
        providerID: desired.providerID,
        modelID: desired.modelID,
      })
      return
    }
    models = (await ctx.model.list()).data
  } catch (error) {
    log("[opencode-v2] team member model routing skipped: model list failed", {
      sessionID,
      providerID: desired.providerID,
      modelID: desired.modelID,
      error: errorMessage(error),
    })
    return
  }
  const match = models.find(
    (model) =>
      model.providerID === desired.providerID &&
      (model.id === desired.modelID || model.modelID === desired.modelID) &&
      model.enabled !== false,
  )
  if (match === undefined) {
    log("[opencode-v2] team member model routing skipped: model unavailable", {
      sessionID,
      providerID: desired.providerID,
      modelID: desired.modelID,
    })
    return
  }
  if (desired.variant !== undefined && !(match.variants ?? []).some((variant) => variant.id === desired.variant)) {
    log("[opencode-v2] team member model routing skipped: variant unavailable", {
      sessionID,
      providerID: desired.providerID,
      modelID: desired.modelID,
      variant: desired.variant,
    })
    return
  }
  try {
    await ctx.session.switchModel({
      sessionID,
      model: {
        id: desired.modelID,
        providerID: desired.providerID,
        ...(desired.variant === undefined ? {} : { variant: desired.variant }),
      },
    })
    log("[opencode-v2] team member model routing applied", {
      sessionID,
      providerID: desired.providerID,
      modelID: desired.modelID,
      variant: desired.variant,
    })
  } catch (error) {
    log("[opencode-v2] team member model routing failed", {
      sessionID,
      providerID: desired.providerID,
      modelID: desired.modelID,
      error: errorMessage(error),
    })
  }
}

// V1 category/prompt-param routing lives in V1-only in-memory registries; V2 applies the
// member's agent and model selection through the public session switch APIs after validation.
export async function applyTeamMemberSelection(
  ctx: TeamMemberRoutingContext,
  sessionID: string,
  member: RuntimeStateMember,
): Promise<void> {
  const desiredAgent = member.subagent_type === undefined ? undefined : getAgentConfigKey(member.subagent_type)
  const desiredModel: DesiredModel | undefined =
    member.model === undefined
      ? undefined
      : { providerID: member.model.providerID, modelID: member.model.modelID, variant: member.model.variant }
  if (desiredAgent === undefined && desiredModel === undefined) return
  let current: SessionInfo
  try {
    current = await ctx.session.get({ sessionID })
  } catch (error) {
    log("[opencode-v2] team member routing skipped: session fetch failed", {
      sessionID,
      error: errorMessage(error),
    })
    return
  }
  if (desiredAgent !== undefined) await applyAgent(ctx, sessionID, desiredAgent, current)
  if (desiredModel !== undefined) await applyModel(ctx, sessionID, desiredModel, current)
}
