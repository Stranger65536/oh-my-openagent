import type { PluginInput } from "@opencode-ai/plugin"
import { isGptModel } from "../../agents/types"
import { getSessionAgent } from "../../features/claude-code-session-state"
import { log } from "../../shared"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import {
  HEPHAESTUS_NON_GPT_TOAST_MESSAGE,
  HEPHAESTUS_NON_GPT_TOAST_TITLE,
  HephaestusRequiresGptError,
} from "../../shared/model-family-eligibility"

const TOAST_TITLE = HEPHAESTUS_NON_GPT_TOAST_TITLE
const TOAST_MESSAGE = HEPHAESTUS_NON_GPT_TOAST_MESSAGE
type NoHephaestusNonGptHookOptions = {
  allowNonGptModel?: boolean
}

function showToast(ctx: PluginInput, sessionID: string, variant: "error" | "warning"): void {
  ctx.client.tui
    .showToast({
      body: {
        title: TOAST_TITLE,
        message: TOAST_MESSAGE,
        variant,
        duration: 10000,
      },
    })
    .catch((error) => {
      log("[no-hephaestus-non-gpt] Failed to show toast", {
        sessionID,
        error,
      })
    })
}

export function createNoHephaestusNonGptHook(ctx: PluginInput, options?: NoHephaestusNonGptHookOptions) {
  return {
    "chat.message": async (
      input: {
        sessionID: string
        agent?: string
        model?: { providerID: string; modelID: string }
      },
      output?: {
        message?: { agent?: string; [key: string]: unknown }
      },
    ): Promise<void> => {
      const rawAgent = input.agent ?? getSessionAgent(input.sessionID) ?? ""
      const agentKey = getAgentConfigKey(rawAgent)
      const modelID = input.model?.modelID
      const allowNonGptModel = options?.allowNonGptModel === true

      if (agentKey === "hephaestus" && modelID && !isGptModel(modelID)) {
        showToast(ctx, input.sessionID, allowNonGptModel ? "warning" : "error")
        if (allowNonGptModel) {
          return
        }
        const error = new HephaestusRequiresGptError(modelID)
        log("[no-hephaestus-non-gpt] Refusing non-GPT Hephaestus primary", {
          sessionID: input.sessionID,
          modelID,
          error: error.message,
        })
        throw error
      }
    },
  }
}
