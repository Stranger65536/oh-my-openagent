import { Model } from "@opencode/plugin"
import type { SessionModelResolve } from "@opencode/plugin/promise/session"
import { log } from "../shared/logger"
import type { ModelFallbackDeps } from "./model-fallback-deps"
import { nextFallbackCandidate, resolveFallbackPolicy, type FallbackCandidate } from "./model-fallback-policy"
import { configuredModelSelection } from "./model-selection"
import type { ModelRef } from "./runtime-fallback-state"

export function candidateRef(providerID: ModelRef["providerID"], candidate: FallbackCandidate): ModelRef {
  return {
    providerID,
    id: Model.ID.make(candidate.id),
    ...(candidate.variant === undefined ? {} : { variant: Model.VariantID.make(candidate.variant) }),
  }
}

export async function applyProactiveFallback(deps: ModelFallbackDeps, event: SessionModelResolve): Promise<void> {
  const { ctx, directory, readConfig, isActive } = deps
  const config = readConfig()
  const policy = resolveFallbackPolicy(config)
  if (!config || !policy || !configuredModelSelection(event, config)) return
  const [session, { data: agent }] = await Promise.all([
    ctx.session.get({ sessionID: event.sessionID }),
    ctx.agent.get({ agentID: event.agent, location: { directory } }),
  ])
  if (!isActive()) return
  if (!session || session.model || session.parentID || !agent || agent.model || agent.mode === "subagent") return
  const { data: models } = await ctx.model.list({ location: { directory }, types: ["chat"] })
  if (!isActive()) return
  const liveConfig = readConfig()
  const livePolicy = resolveFallbackPolicy(liveConfig)
  if (!liveConfig || !livePolicy) return
  const selection = configuredModelSelection(event, liveConfig)
  if (!selection) return
  const providerID = event.model.providerID
  if (models.some((model) => model.enabled && model.providerID === providerID && model.id === selection.id)) return
  const candidate = nextFallbackCandidate({
    policy: livePolicy,
    config: liveConfig,
    agentID: event.agent,
    providerID,
    models,
    tried: new Set(),
    attempts: 0,
  })
  if (!candidate) return
  const next = candidateRef(providerID, candidate)
  if (next.id === event.model.id && next.variant === event.model.variant) return
  event.model = next
  log("[opencode-v2] selected a configured same-provider fallback model", {
    sessionID: event.sessionID,
    providerID,
    from: selection.id,
    to: candidate.id,
  })
}
