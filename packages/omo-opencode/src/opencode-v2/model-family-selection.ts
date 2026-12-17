import type { Plugin } from "@opencode/plugin"
import type { SessionModelResolve } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { getAgentConfigKey } from "../shared/agent-display-names"
import { log } from "../shared/logger"
import {
  needsHephaestusRedirect,
  SISYPHUS_GPT_HEPHAESTUS_UNAVAILABLE_MESSAGE,
  SISYPHUS_GPT_TOAST_MESSAGE,
  SISYPHUS_GPT_TOAST_TITLE,
} from "../shared/model-family-eligibility"

type SessionID = SessionModelResolve["sessionID"]
type PromptModel = { readonly providerID: string; readonly id: string }
type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type SelectionContext = Pick<Plugin.Context, "agent" | "session" | "model">

async function readPromptModel(
  ctx: SelectionContext,
  active: () => boolean,
  directory: string,
  sessionID: SessionID,
  session: { readonly agent?: string; readonly model?: PromptModel | null },
): Promise<PromptModel | undefined> {
  if (session.model) return session.model
  if (!session.agent) return undefined

  try {
    const { data: agent } = await ctx.agent.get({ agentID: session.agent, location: { directory } })
    if (agent?.model) return agent.model
  } catch (error) {
    if (active()) {
      log("[opencode-v2] no-sisyphus-gpt could not read the selected agent", {
        sessionID,
        error: String(error),
      })
    }
    return undefined
  }

  try {
    const stored = await ctx.session.context({ sessionID })
    if (!active()) return undefined
    const lastAssistant = stored.findLast(
      (message): message is Extract<Stored, { type: "assistant" }> => message.type === "assistant",
    )
    if (lastAssistant?.model) return lastAssistant.model
  } catch (error) {
    if (active()) {
      log("[opencode-v2] no-sisyphus-gpt could not read the session context", {
        sessionID,
        error: String(error),
      })
    }
    return undefined
  }

  try {
    const { data: fallback } = await ctx.model.default({ location: { directory } })
    return fallback ? { providerID: fallback.providerID, id: fallback.id } : undefined
  } catch (error) {
    if (active()) {
      log("[opencode-v2] no-sisyphus-gpt could not read the default model", {
        sessionID,
        error: String(error),
      })
    }
    return undefined
  }
}

export async function maybeRedirectSisyphus(
  ctx: Pick<Plugin.Context, "agent" | "session" | "model">,
  directory: string,
  sessionID: SessionID,
  readConfig: () => OhMyOpenCodeConfig | undefined,
  active: () => boolean,
): Promise<void> {
  let session: Awaited<ReturnType<Plugin.Context["session"]["get"]>> | undefined
  try {
    session = await ctx.session.get({ sessionID })
  } catch (error) {
    if (active()) {
      log("[opencode-v2] no-sisyphus-gpt could not read the session", { sessionID, error: String(error) })
    }
    return
  }
  if (!active() || !session?.agent) return
  if (getAgentConfigKey(session.agent) !== "sisyphus") return

  const model = await readPromptModel(ctx, active, directory, sessionID, session)
  if (!active() || !model) return
  const modelID = model.id
  if (!needsHephaestusRedirect(modelID)) return

  const live = readConfig()
  if (!active() || !live || live.disabled_hooks?.includes("no-sisyphus-gpt")) return

  try {
    const { data: hephaestus } = await ctx.agent.get({ agentID: "hephaestus", location: { directory } })
    if (!active()) return
    if (!hephaestus) {
      log("[opencode-v2] no-sisyphus-gpt kept Sisyphus because Hephaestus is not registered", {
        sessionID,
        modelID,
        message: SISYPHUS_GPT_HEPHAESTUS_UNAVAILABLE_MESSAGE,
      })
      return
    }
  } catch (error) {
    if (active()) {
      log("[opencode-v2] no-sisyphus-gpt kept Sisyphus because Hephaestus is unavailable", {
        sessionID,
        modelID,
        error: String(error),
        message: SISYPHUS_GPT_HEPHAESTUS_UNAVAILABLE_MESSAGE,
      })
    }
    return
  }

  const liveBeforeSwitch = readConfig()
  if (!active() || !liveBeforeSwitch || liveBeforeSwitch.disabled_hooks?.includes("no-sisyphus-gpt")) return

  try {
    await ctx.session.switchAgent({ sessionID, agent: "hephaestus" })
  } catch (error) {
    if (active()) {
      log("[opencode-v2] no-sisyphus-gpt could not switch the session agent", {
        sessionID,
        modelID,
        error: String(error),
      })
    }
    return
  }
  log("[opencode-v2] no-sisyphus-gpt switched Sisyphus to Hephaestus for a non-native GPT model", {
    sessionID,
    providerID: model.providerID,
    modelID,
    title: SISYPHUS_GPT_TOAST_TITLE,
    message: SISYPHUS_GPT_TOAST_MESSAGE,
  })
}
