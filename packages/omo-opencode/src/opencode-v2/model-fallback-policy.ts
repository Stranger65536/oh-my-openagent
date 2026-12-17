import {
  AGENT_MODEL_REQUIREMENTS,
  buildFallbackChainFromModels,
  isRuntimeFallbackRetryableError,
  normalizeFallbackModels,
  shouldRetryError,
  transformModelForProvider,
  type FallbackEntry,
} from "@oh-my-opencode/model-core"
import type { SessionRetry } from "@opencode/plugin/promise/session"
import type { AgentOverrideConfig, OhMyOpenCodeConfig } from "../config"
import { DEFAULT_CONFIG } from "../hooks/runtime-fallback/constants"
import { getAgentConfigKey } from "../shared/agent-display-names"
import { isProviderDisabled } from "../shared/disabled-providers"

export type FallbackPolicy =
  | {
      readonly mode: "runtime"
      readonly retryOnErrors: readonly number[]
      readonly maxFallbackAttempts: number
      readonly cooldownSeconds: number
      readonly restorePrimaryAfterCooldown: boolean
      readonly timeoutSeconds: number
      readonly firstPromptTimeoutSeconds: number
    }
  | { readonly mode: "model" }

export type FallbackCandidate = { readonly providerID: string; readonly id: string; readonly variant?: string }
export type CatalogModel = {
  readonly providerID: string
  readonly id: string
  readonly enabled: boolean
  readonly variants: ReadonlyArray<{ readonly id: string }>
}

function canonicalModelID(id: string): string {
  return id.toLowerCase().replace(/\./g, "-")
}

export function modelKey(providerID: string, id: string): string {
  return `${providerID.toLowerCase()}/${canonicalModelID(id)}`
}

export function requestKey(sessionID: string, providerID: string, id: string): string {
  return `${sessionID}\0${providerID.toLowerCase()}\0${canonicalModelID(id)}`
}

export function failureKey(ref: {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}): string {
  const base = modelKey(ref.providerID, ref.id)
  return ref.variant === undefined ? base : `${base}(${ref.variant})`
}

export function isFailureInCooldown(
  failed: ReadonlyMap<string, number>,
  key: string,
  now: number,
  cooldownSeconds: number,
): boolean {
  const failedAt = failed.get(key)
  if (failedAt === undefined) return false
  return now - failedAt < cooldownSeconds * 1000
}

export function resolveFallbackPolicy(config: OhMyOpenCodeConfig | undefined): FallbackPolicy | undefined {
  if (!config) return undefined
  const disabledHooks = config.disabled_hooks ?? []
  const runtime =
    typeof config.runtime_fallback === "boolean" ? { enabled: config.runtime_fallback } : config.runtime_fallback
  if (runtime?.enabled === true && !disabledHooks.includes("runtime-fallback")) {
    return {
      mode: "runtime",
      retryOnErrors: runtime.retry_on_errors ?? DEFAULT_CONFIG.retry_on_errors,
      maxFallbackAttempts: runtime.max_fallback_attempts ?? DEFAULT_CONFIG.max_fallback_attempts,
      cooldownSeconds: runtime.cooldown_seconds ?? DEFAULT_CONFIG.cooldown_seconds,
      restorePrimaryAfterCooldown:
        runtime.restore_primary_after_cooldown ?? DEFAULT_CONFIG.restore_primary_after_cooldown,
      timeoutSeconds: runtime.timeout_seconds ?? DEFAULT_CONFIG.timeout_seconds,
      firstPromptTimeoutSeconds: runtime.first_prompt_timeout_seconds ?? DEFAULT_CONFIG.first_prompt_timeout_seconds,
    }
  }
  if (config.model_fallback === true && !disabledHooks.includes("model-fallback")) return { mode: "model" }
  return undefined
}

function findAgentOverride(
  config: OhMyOpenCodeConfig,
  agentID: string,
): { key: string; override: AgentOverrideConfig | undefined } {
  const key = getAgentConfigKey(agentID)
  const agents: Record<string, AgentOverrideConfig | undefined> | undefined = config.agents
  if (!agents) return { key, override: undefined }
  if (Object.hasOwn(agents, agentID)) return { key, override: agents[agentID] }
  if (Object.hasOwn(agents, key)) return { key, override: agents[key] }
  const matched = Object.entries(agents).find(([name]) => getAgentConfigKey(name) === key)
  return { key, override: matched?.[1] }
}

function configuredFallbackModels(config: OhMyOpenCodeConfig, agentID: string) {
  const { override } = findAgentOverride(config, agentID)
  if (override?.fallback_models !== undefined) return normalizeFallbackModels(override.fallback_models)
  if (typeof override?.category !== "string") return undefined
  const category = config.categories?.[override.category]
  if (!category?.fallback_models) return undefined
  return normalizeFallbackModels(category.fallback_models)
}

export function hasConfiguredFallbackModels(config: OhMyOpenCodeConfig, agentID: string): boolean {
  return (configuredFallbackModels(config, agentID)?.length ?? 0) > 0
}

function sameProviderCandidates(
  config: OhMyOpenCodeConfig,
  policy: FallbackPolicy,
  agentID: string,
  providerID: string,
): FallbackCandidate[] {
  const { key } = findAgentOverride(config, agentID)
  const explicit = configuredFallbackModels(config, agentID)
  let entries: readonly FallbackEntry[] | undefined
  if (explicit !== undefined && (explicit.length > 0 || policy.mode === "runtime")) {
    entries = buildFallbackChainFromModels(explicit, providerID)
  } else if (policy.mode === "model") {
    entries = AGENT_MODEL_REQUIREMENTS[key]?.fallbackChain
  }
  if (!entries?.length) return []
  const provider = providerID.toLowerCase()
  const seen = new Set<string>()
  const candidates: FallbackCandidate[] = []
  for (const entry of entries) {
    if (!entry.providers.some((candidate) => candidate.toLowerCase() === provider)) continue
    const id = transformModelForProvider(providerID, entry.model)
    if (!id) continue
    const candidateKey = modelKey(providerID, id)
    if (seen.has(candidateKey)) continue
    seen.add(candidateKey)
    const variant = entry.reasoning ?? entry.variant ?? entry.reasoningEffort
    candidates.push({ providerID, id, ...(variant === undefined ? {} : { variant }) })
  }
  return candidates
}

export function nextFallbackCandidate(input: {
  policy: FallbackPolicy
  config: OhMyOpenCodeConfig
  agentID: string
  providerID: string
  models: readonly CatalogModel[]
  tried: ReadonlySet<string>
  attempts: number
  failed?: ReadonlyMap<string, number>
  now?: number
}): FallbackCandidate | undefined {
  if (input.policy.mode === "runtime" && input.attempts >= input.policy.maxFallbackAttempts) return undefined
  const now = input.now ?? Date.now()
  for (const candidate of sameProviderCandidates(input.config, input.policy, input.agentID, input.providerID)) {
    if (input.tried.has(modelKey(candidate.providerID, candidate.id))) continue
    if (
      input.policy.mode === "runtime" &&
      input.failed &&
      isFailureInCooldown(input.failed, failureKey(candidate), now, input.policy.cooldownSeconds)
    ) {
      continue
    }
    if (isProviderDisabled(`${candidate.providerID}/${candidate.id}`, input.config.disabled_providers ?? [])) continue
    const target = input.models.find(
      (model) => model.enabled && model.providerID === candidate.providerID && model.id === candidate.id,
    )
    if (!target) continue
    let variant = candidate.variant
    if (variant !== undefined && variant !== "default" && !target.variants.some(({ id }) => id === variant)) {
      if (variant !== "auto") continue
      variant = undefined
    }
    return { providerID: candidate.providerID, id: candidate.id, ...(variant === undefined ? {} : { variant }) }
  }
  return undefined
}

export function isStopError(error: SessionRetry["error"]): boolean {
  const type = error.type.toLowerCase()
  if (/(abort|interrupt|cancel)/.test(type)) return true
  if (type.includes("context") && type.includes("overflow")) return true
  const message = error.message.toLowerCase()
  if (error.status === undefined && /\b(aborted|interrupted|cancelled|canceled)\b/.test(message)) return true
  return /context[_\s-]?overflow|context[_\s-]?length[_\s-]?exceeded/.test(message)
}

export function isFallbackFailureEligible(event: SessionRetry, policy: FallbackPolicy): boolean {
  if (policy.mode === "runtime") return isRuntimeFallbackRetryableError(event.error, policy.retryOnErrors)
  if (event.decision.retry) return true
  return shouldRetryError({
    name: event.error.type,
    message: event.error.message,
    statusCode: event.error.status,
  })
}
