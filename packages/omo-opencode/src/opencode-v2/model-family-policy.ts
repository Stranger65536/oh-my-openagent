import type { SessionModelResolve } from "@opencode/plugin/promise/session"
import { isGptModel } from "../agents/types"
import type { OhMyOpenCodeConfig } from "../config"
import { isAlreadyHighVariant } from "../hooks/think-mode/switcher"
import { getAgentConfigKey } from "../shared/agent-display-names"
import { log } from "../shared/logger"
import {
  appliesNativeSisyphusGptVariant,
  getNativeSisyphusGptVariant,
  HEPHAESTUS_NON_GPT_TOAST_MESSAGE,
  HEPHAESTUS_NON_GPT_TOAST_TITLE,
  HephaestusRequiresGptError,
} from "../shared/model-family-eligibility"

type ModelRef = SessionModelResolve["model"]

export function nativeSisyphusVariant(model: ModelRef): string | undefined {
  const modelID = model.id
  if (model.variant !== undefined && model.variant !== "default") return
  if (isAlreadyHighVariant(modelID)) return
  if (!appliesNativeSisyphusGptVariant(modelID)) return
  return getNativeSisyphusGptVariant({ providerID: model.providerID, modelID })
}

export function enforceHephaestus(event: SessionModelResolve, live: OhMyOpenCodeConfig): void {
  if (getAgentConfigKey(event.agent) !== "hephaestus") return
  const modelID = event.model.id
  if (isGptModel(modelID)) return

  if (live.agents?.hephaestus?.allow_non_gpt_model === true) {
    log("[opencode-v2] no-hephaestus-non-gpt allowed a non-GPT Hephaestus primary by configuration", {
      sessionID: event.sessionID,
      modelID,
      title: HEPHAESTUS_NON_GPT_TOAST_TITLE,
      message: HEPHAESTUS_NON_GPT_TOAST_MESSAGE,
    })
    return
  }

  const error = new HephaestusRequiresGptError(modelID)
  log("[opencode-v2] no-hephaestus-non-gpt refused a non-GPT Hephaestus primary", {
    sessionID: event.sessionID,
    modelID,
    error: error.message,
  })
  throw error
}
