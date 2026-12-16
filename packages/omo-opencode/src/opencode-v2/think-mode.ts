import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import { Model, type Plugin } from "@opencode/plugin"
import type { SessionModelResolve } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import { detectThinkKeyword } from "../hooks/think-mode/detector"
import { isAlreadyHighVariant } from "../hooks/think-mode/switcher"
import { looksLikeSlashCommand } from "../hooks/keyword-detector/detector"
import { hasInternalInitiatorMarker } from "../shared/internal-initiator-marker"
import { log } from "../shared/logger"
import { isSystemDirective, removeSystemReminders } from "../shared/system-directive"
import { configuredModelSelection } from "./model-selection"
import { readRosterConfig } from "./register-agents"

const ADMISSION_KEY = "oh-my-openagent.think-mode"
const THINK_VARIANT = "high"
const MAX_APPLIED_SESSIONS = 256

type Stored = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type StoredPrompt = Extract<Stored, { type: "user" | "synthetic" }>
type AppliedVariant = { providerID: string; id: string; variant: string }

function readAdmission(
  metadata: Readonly<Record<string, unknown>> | undefined,
  sessionID: string,
  messageID: string,
): boolean {
  const admission = metadata?.[ADMISSION_KEY]
  return isPlainRecord(admission) && admission.sessionID === sessionID && admission.messageID === messageID
}

function skipPrompt(text: string): boolean {
  return text.length === 0 || hasInternalInitiatorMarker(text) || isSystemDirective(text) || looksLikeSlashCommand(text)
}

export async function registerThinkMode(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("think-mode")) return undefined

  const { directory } = ctx.location
  const readConfig = () => {
    const result = readRosterConfig(directory, { substituteDisabledProviderModels: false })
    return result.valid ? result.config : undefined
  }
  const applied = new Map<string, AppliedVariant>()
  let active = true

  async function applyVariant(event: SessionModelResolve) {
    if (event.model.variant !== undefined && event.model.variant !== "default") return
    if (isAlreadyHighVariant(event.model.id)) return
    let models: Awaited<ReturnType<Plugin.Context["model"]["list"]>>["data"]
    try {
      ;({ data: models } = await ctx.model.list({ location: { directory }, types: ["chat"] }))
    } catch (error) {
      if (active)
        log("[opencode-v2] think mode could not read the model catalog", {
          sessionID: event.sessionID,
          error: String(error),
        })
      return
    }
    if (!active) return
    const target = models.find(
      (model) => model.enabled && model.providerID === event.model.providerID && model.id === event.model.id,
    )
    if (!target?.variants.some((variant) => variant.id === THINK_VARIANT)) return

    const providerID = event.model.providerID
    const id = event.model.id
    event.model = { providerID, id, variant: Model.VariantID.make(THINK_VARIANT) }
    if (!applied.has(event.sessionID) && applied.size >= MAX_APPLIED_SESSIONS) {
      const oldest = applied.keys().next().value
      if (oldest !== undefined) applied.delete(oldest)
    }
    applied.set(event.sessionID, { providerID, id, variant: THINK_VARIANT })
    log("[opencode-v2] think mode requested a high reasoning variant", {
      sessionID: event.sessionID,
      providerID,
      modelID: id,
    })
  }

  function isExplicitVariant(
    model: { readonly providerID: string; readonly id: string; readonly variant?: string } | undefined,
    previous: AppliedVariant,
  ): boolean {
    return model?.providerID === previous.providerID && model.id === previous.id && model.variant === previous.variant
  }

  async function restoreVariant(event: SessionModelResolve, liveConfig: OhMyOpenCodeConfig | undefined) {
    const previous = applied.get(event.sessionID)
    if (!previous) return
    const current = event.model
    if (current.providerID !== previous.providerID || current.id !== previous.id || current.variant === undefined) {
      applied.delete(event.sessionID)
      return
    }
    if (current.variant !== previous.variant) {
      applied.delete(event.sessionID)
      return
    }
    const configured = liveConfig ? configuredModelSelection(event, liveConfig) : undefined
    if (configured?.id === current.id && configured.variant === previous.variant) {
      applied.delete(event.sessionID)
      return
    }
    try {
      const [session, { data: agent }] = await Promise.all([
        ctx.session.get({ sessionID: event.sessionID }),
        ctx.agent.get({ agentID: event.agent, location: { directory } }),
      ])
      if (!active) return
      if (isExplicitVariant(session?.model, previous) || isExplicitVariant(agent?.model, previous)) {
        applied.delete(event.sessionID)
        return
      }
    } catch (error) {
      if (active)
        log("[opencode-v2] think mode could not read the explicit variant selection", {
          sessionID: event.sessionID,
          error: String(error),
        })
      return
    }
    event.model = { providerID: current.providerID, id: current.id }
    applied.delete(event.sessionID)
    log("[opencode-v2] think mode restored the default reasoning variant", {
      sessionID: event.sessionID,
      providerID: current.providerID,
      modelID: current.id,
    })
  }

  async function handleResolve(event: SessionModelResolve) {
    if (!active || event.kind !== "primary") return
    try {
      const liveConfig = readConfig()
      if (!liveConfig) return
      if (liveConfig.disabled_hooks?.includes("think-mode")) {
        await restoreVariant(event, liveConfig)
        return
      }
      let stored: Stored[]
      try {
        stored = await ctx.session.context({ sessionID: event.sessionID })
      } catch (error) {
        if (active)
          log("[opencode-v2] think mode could not read the session context", {
            sessionID: event.sessionID,
            error: String(error),
          })
        return
      }
      if (!active) return
      const latest = stored.findLast(
        (message): message is StoredPrompt => message.type === "user" || message.type === "synthetic",
      )
      const requested = latest?.type === "user" && readAdmission(latest.metadata, event.sessionID, String(latest.id))
      if (requested) {
        await applyVariant(event)
      } else {
        await restoreVariant(event, liveConfig)
      }
    } catch (error) {
      if (active)
        log("[opencode-v2] think mode could not evaluate the request", {
          sessionID: event.sessionID,
          error: String(error),
        })
    }
  }

  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let deletions: Promise<void> | undefined
  async function dispose() {
    active = false
    applied.clear()
    stop.abort()
    const results = await Promise.allSettled([
      ...registrations.map(async (registration) => registration.dispose()),
      deletions,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 think mode cleanup failed")
  }

  try {
    registrations.push(
      await ctx.session.hook("prompt", (event) => {
        if (!active) return
        const liveConfig = readConfig()
        if (!liveConfig || liveConfig.disabled_hooks?.includes("think-mode")) return
        const text = event.prompt.text
        if (skipPrompt(text) || !detectThinkKeyword(removeSystemReminders(text))) return
        event.metadata = {
          ...event.metadata,
          [ADMISSION_KEY]: { sessionID: event.sessionID, messageID: event.messageID },
        }
      }),
    )
    registrations.push(await ctx.session.hook("experimental.model.resolve", handleResolve))
    deletions = (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        applied.delete(event.data.sessionID)
      }
    })().catch((error: unknown) => {
      if (active) log("[opencode-v2] think mode could not observe session deletion", { error: String(error) })
    })
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 think mode setup and cleanup failed")
    }
    throw error
  }
}
