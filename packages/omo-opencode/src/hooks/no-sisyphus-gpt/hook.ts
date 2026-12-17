import type { PluginInput } from "@opencode-ai/plugin"
import {
  getSessionAgent,
  isAgentRegistered,
  resolveRegisteredAgentName,
  updateSessionAgent,
} from "../../features/claude-code-session-state"
import { log } from "../../shared"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import {
  appliesNativeSisyphusGptVariant,
  getNativeSisyphusGptVariant,
  needsHephaestusRedirect,
  SISYPHUS_GPT_HEPHAESTUS_UNAVAILABLE_MESSAGE,
  SISYPHUS_GPT_TOAST_MESSAGE,
  SISYPHUS_GPT_TOAST_TITLE,
} from "../../shared/model-family-eligibility"

const TOAST_TITLE = SISYPHUS_GPT_TOAST_TITLE
const TOAST_MESSAGE = SISYPHUS_GPT_TOAST_MESSAGE
const HEPHAESTUS_UNAVAILABLE_TOAST_MESSAGE = SISYPHUS_GPT_HEPHAESTUS_UNAVAILABLE_MESSAGE

function showToast(ctx: PluginInput, sessionID: string, message: string): void {
  ctx.client.tui
    .showToast({
      body: {
        title: TOAST_TITLE,
        message,
        variant: "error",
        duration: 10000,
      },
    })
    .catch((error) => {
      log("[no-sisyphus-gpt] Failed to show toast", {
        sessionID,
        error,
      })
    })
}

export function createNoSisyphusGptHook(ctx: PluginInput) {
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

      if (
        agentKey === "sisyphus" &&
        input.model &&
        modelID &&
        appliesNativeSisyphusGptVariant(modelID) &&
        output?.message &&
        output.message.variant === undefined
      ) {
        const variant = getNativeSisyphusGptVariant(input.model)
        if (variant !== undefined) {
          output.message.variant = variant
        }
      }

      if (agentKey === "sisyphus" && modelID && needsHephaestusRedirect(modelID)) {
        if (!isAgentRegistered("hephaestus")) {
          showToast(ctx, input.sessionID, HEPHAESTUS_UNAVAILABLE_TOAST_MESSAGE)
          log("[no-sisyphus-gpt] Hephaestus is not registered; keeping Sisyphus instead of redirecting", {
            sessionID: input.sessionID,
            modelID,
          })
          return
        }

        const hephaestusAgent = resolveRegisteredAgentName("hephaestus") ?? "hephaestus"
        showToast(ctx, input.sessionID, TOAST_MESSAGE)
        input.agent = hephaestusAgent
        if (output?.message) {
          output.message.agent = hephaestusAgent
        }
        updateSessionAgent(input.sessionID, "hephaestus")
      }
    },
  }
}
