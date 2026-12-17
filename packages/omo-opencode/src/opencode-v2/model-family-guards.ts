import { Model, type Plugin } from "@opencode/plugin"
import type { SessionModelResolve, SessionPrompt } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { getAgentConfigKey } from "../shared/agent-display-names"
import { log } from "../shared/logger"
import { HephaestusRequiresGptError } from "../shared/model-family-eligibility"
import { enforceHephaestus, nativeSisyphusVariant } from "./model-family-policy"
import { maybeRedirectSisyphus } from "./model-family-selection"
import { readRosterConfig } from "./register-agents"

export async function registerModelFamilyGuards(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return undefined
  const sisyphusEnabled = !config.disabled_hooks?.includes("no-sisyphus-gpt")
  const hephaestusEnabled = !config.disabled_hooks?.includes("no-hephaestus-non-gpt")
  if (!sisyphusEnabled && !hephaestusEnabled) return undefined

  const { directory } = ctx.location
  const readConfig = () => {
    const result = readRosterConfig(directory, { substituteDisabledProviderModels: false })
    return result.valid ? result.config : undefined
  }
  const registrations: Array<{ dispose(): Promise<void> | void }> = []
  let active = true
  let disposed = false
  const isActive = () => active

  async function applySisyphusVariant(event: SessionModelResolve): Promise<void> {
    const variant = nativeSisyphusVariant(event.model)
    if (variant === undefined) return

    let models: Awaited<ReturnType<Plugin.Context["model"]["list"]>>["data"]
    try {
      ;({ data: models } = await ctx.model.list({ location: { directory }, types: ["chat"] }))
    } catch (error) {
      if (active) {
        log("[opencode-v2] no-sisyphus-gpt could not read the model catalog", {
          sessionID: event.sessionID,
          error: String(error),
        })
      }
      return
    }
    if (!active) return

    const providerID = event.model.providerID
    const modelID = event.model.id
    const target = models.find((model) => model.enabled && model.providerID === providerID && model.id === modelID)
    if (!target?.variants.some((entry) => entry.id === variant)) return

    const live = readConfig()
    if (!active || !live || live.disabled_hooks?.includes("no-sisyphus-gpt")) return
    event.model = { providerID, id: modelID, variant: Model.VariantID.make(variant) }
    log("[opencode-v2] no-sisyphus-gpt requested the native Sisyphus GPT variant", {
      sessionID: event.sessionID,
      providerID,
      modelID,
      variant,
    })
  }

  async function handleResolve(event: SessionModelResolve): Promise<void> {
    if (!active || event.kind !== "primary") return
    try {
      const live = readConfig()
      if (!live) return
      if (!live.disabled_hooks?.includes("no-sisyphus-gpt") && getAgentConfigKey(event.agent) === "sisyphus") {
        try {
          await applySisyphusVariant(event)
        } catch (error) {
          if (active) {
            log("[opencode-v2] no-sisyphus-gpt could not evaluate the variant policy", {
              sessionID: event.sessionID,
              error: String(error),
            })
          }
        }
      }
      const liveAfterVariant = readConfig()
      if (!liveAfterVariant) return
      if (!liveAfterVariant.disabled_hooks?.includes("no-hephaestus-non-gpt")) {
        enforceHephaestus(event, liveAfterVariant)
      }
    } catch (error) {
      if (error instanceof HephaestusRequiresGptError) throw error
      if (active) {
        log("[opencode-v2] could not evaluate the model-family guards", {
          sessionID: event.sessionID,
          error: String(error),
        })
      }
    }
  }

  async function handlePrompt(event: SessionPrompt): Promise<void> {
    if (!active) return
    try {
      const live = readConfig()
      if (!live || live.disabled_hooks?.includes("no-sisyphus-gpt")) return
      await maybeRedirectSisyphus(ctx, directory, event.sessionID, readConfig, isActive)
    } catch (error) {
      if (active) {
        log("[opencode-v2] no-sisyphus-gpt could not evaluate the prompt", {
          sessionID: event.sessionID,
          error: String(error),
        })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    const results = await Promise.allSettled(registrations.map(async (registration) => registration.dispose()))
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 model-family guard cleanup failed")
  }

  try {
    if (sisyphusEnabled) {
      registrations.push(
        await ctx.session.hook("prompt", async (event) => {
          await handlePrompt(event)
        }),
      )
    }
    if (sisyphusEnabled || hephaestusEnabled) {
      registrations.push(await ctx.session.hook("experimental.model.resolve", handleResolve))
    }
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 model-family guard setup and cleanup failed")
    }
    throw error
  }
}
