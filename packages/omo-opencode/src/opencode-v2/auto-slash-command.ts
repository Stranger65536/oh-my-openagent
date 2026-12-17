import type { Plugin } from "@opencode/plugin"
import type { SessionPrompt } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import type { LoadedSkill } from "../features/opencode-skill-loader"
import {
  AUTO_SLASH_COMMAND_TAG_CLOSE,
  AUTO_SLASH_COMMAND_TAG_OPEN,
  HOOK_NAME,
} from "../hooks/auto-slash-command/constants"
import { detectSlashCommand } from "../hooks/auto-slash-command/detector"
import { executeSlashCommand } from "../hooks/auto-slash-command/executor"
import { createProcessedCommandStore } from "../hooks/auto-slash-command/processed-command-store"
import { STOP_CONTINUATION_PATTERN } from "../hooks/keyword-detector/constants"
import * as skillContext from "../plugin/skill-context"
import { hasInternalInitiatorMarker } from "../shared/internal-initiator-marker"
import { log } from "../shared/logger"
import { isSystemDirective } from "../shared/system-directive"

const LOG_PREFIX = "[opencode-v2] auto-slash-command"

function skipPrompt(text: string): boolean {
  return (
    text.length === 0 ||
    hasInternalInitiatorMarker(text) ||
    isSystemDirective(text) ||
    text.includes(AUTO_SLASH_COMMAND_TAG_OPEN) ||
    text.includes(AUTO_SLASH_COMMAND_TAG_CLOSE) ||
    STOP_CONTINUATION_PATTERN.test(text)
  )
}

export async function registerAutoSlashCommand(
  ctx: Pick<Plugin.Context, "location" | "session" | "event">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME) || ctx.location.workspaceID) return undefined

  const pluginConfig = config
  const { directory } = ctx.location
  const processed = createProcessedCommandStore()
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> | void }> = []
  let active = true
  let disposed = false
  let watching: Promise<void> | undefined
  let skillsPromise: Promise<LoadedSkill[]> | undefined

  function loadSkills(): Promise<LoadedSkill[]> {
    if (!skillsPromise) {
      skillsPromise = skillContext
        .createSkillContext({ directory, pluginConfig })
        .then(({ mergedSkills }) => mergedSkills)
        .catch((error: unknown) => {
          skillsPromise = undefined
          if (active) log(`${LOG_PREFIX} could not load skills`, { error: String(error) })
          return []
        })
    }
    return skillsPromise
  }

  async function readSessionAgent(sessionID: SessionPrompt["sessionID"]): Promise<string | undefined> {
    if (typeof ctx.session.get !== "function") return undefined
    try {
      const session = await ctx.session.get({ sessionID })
      return session?.agent
    } catch {
      return undefined
    }
  }

  async function handleAutoSlashPrompt(event: SessionPrompt): Promise<void> {
    if (!active) return
    const text = event.prompt?.text
    if (typeof text !== "string" || skipPrompt(text)) return
    const parsed = detectSlashCommand(text)
    if (!parsed) return
    const key = `${event.sessionID}:${event.messageID}`
    if (processed.has(key)) return
    processed.add(key)
    try {
      const [skills, agent] = await Promise.all([loadSkills(), readSessionAgent(event.sessionID)])
      if (!active) return
      const result = await executeSlashCommand(parsed, {
        skills,
        pluginsEnabled: pluginConfig.claude_code?.plugins ?? true,
        enabledPluginsOverride: pluginConfig.claude_code?.plugins_override,
        directory,
        sessionID: event.sessionID,
        agent,
      })
      if (!active) return
      if (!result.success || !result.replacementText) {
        log(`${LOG_PREFIX} command not found; leaving prompt unchanged`, {
          sessionID: event.sessionID,
          messageID: event.messageID,
          command: parsed.command,
          error: result.error,
        })
        return
      }
      event.prompt.text = `${AUTO_SLASH_COMMAND_TAG_OPEN}\n${result.replacementText}\n${AUTO_SLASH_COMMAND_TAG_CLOSE}`
      log(`${LOG_PREFIX} expanded slash command`, {
        sessionID: event.sessionID,
        messageID: event.messageID,
        command: parsed.command,
      })
    } catch (error) {
      if (active) {
        log(`${LOG_PREFIX} failed; leaving prompt unchanged`, {
          sessionID: event.sessionID,
          messageID: event.messageID,
          command: parsed.command,
          error: String(error),
        })
      }
    }
  }

  async function observe(): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (
          event.location &&
          (event.location.directory !== ctx.location.directory ||
            event.location.workspaceID !== ctx.location.workspaceID)
        ) {
          continue
        }
        const sessionID = event.data?.sessionID
        if (typeof sessionID !== "string" || sessionID.length === 0) continue
        processed.cleanupSession(sessionID)
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log(`${LOG_PREFIX} could not observe session deletion`, { error: String(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    processed.clear()
    stop.abort()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 auto slash command cleanup failed")
  }

  try {
    registrations.push(await ctx.session.hook("prompt", handleAutoSlashPrompt))
    watching = observe()
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 auto slash command setup and cleanup failed")
    }
    throw error
  }
}
