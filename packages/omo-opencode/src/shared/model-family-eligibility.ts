import { AGENT_MODEL_REQUIREMENTS } from "@oh-my-opencode/model-core"
import { isGpt5_5Model, isGpt6Model, isGptModel, isGptNativeSisyphusModel } from "../agents/types"

export const SISYPHUS_GPT_TOAST_TITLE = "NEVER Use Sisyphus with GPT"
export const SISYPHUS_GPT_TOAST_MESSAGE = [
  "Sisyphus works best with Claude Opus, and works fine with Kimi/GLM models.",
  "Do NOT use Sisyphus with GPT (except GPT-5.4, GPT-5.5, and GPT-5.6 Sol, which have GPT-native prompt support).",
  "For other GPT models, always use Hephaestus.",
].join("\n")
export const SISYPHUS_GPT_HEPHAESTUS_UNAVAILABLE_MESSAGE = [
  "Sisyphus is running with a GPT model it has no native prompt for.",
  "Hephaestus is not available in this session (disabled, or its configured model is not a supported GPT model), so the agent was not switched.",
  "Use a Claude, Kimi, or GLM model for Sisyphus, or enable Hephaestus with a supported GPT model.",
].join("\n")

export const HEPHAESTUS_NON_GPT_TOAST_TITLE = "NEVER Use Hephaestus with Non-GPT"
export const HEPHAESTUS_NON_GPT_TOAST_MESSAGE = [
  "Hephaestus is designed exclusively for GPT models.",
  "Hephaestus is trash without GPT.",
  "For Claude/Kimi/GLM models, always use Sisyphus.",
].join("\n")

export class HephaestusRequiresGptError extends Error {
  override readonly name = "HephaestusRequiresGptError"

  constructor(modelID: string) {
    super(`Hephaestus requires a GPT-family model (got ${modelID}). Use Sisyphus for non-GPT models.`)
  }
}

export function getNativeSisyphusGptVariant(model: { providerID: string; modelID: string }): string | undefined {
  if (isGpt5_5Model(model.modelID)) return "medium"
  if (isGpt6Model(model.modelID)) return "high"

  const chain = AGENT_MODEL_REQUIREMENTS["sisyphus"]?.fallbackChain ?? []
  const exactMatch = chain.find((entry) => entry.providers.includes(model.providerID) && entry.model === model.modelID)
  if (exactMatch?.variant !== undefined) {
    return exactMatch.variant
  }

  return chain.find((entry) => entry.model === model.modelID)?.variant
}

export function appliesNativeSisyphusGptVariant(modelID: string): boolean {
  return isGptNativeSisyphusModel(modelID) || isGpt6Model(modelID)
}

export function needsHephaestusRedirect(modelID: string): boolean {
  return isGptModel(modelID) && !isGptNativeSisyphusModel(modelID) && !isGpt6Model(modelID)
}
