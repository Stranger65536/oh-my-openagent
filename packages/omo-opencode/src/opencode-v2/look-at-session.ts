import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { log } from "../shared/logger"
import { isAmbiguousPromptDispatchFailure } from "../shared/prompt-failure-classifier"
import { MULTIMODAL_LOOKER_AGENT } from "../tools/look-at/constants"
import type { LookAtFilePart, LookAtInputPart } from "../tools/look-at/look-at-input-preparer"
import { buildLookAtPrompt } from "../tools/look-at/look-at-prompt"
import { resolveLookAtModel } from "./look-at-model"
import { extractLookAtContextOutcome } from "./look-at-outcome"
import { buildLookAtPromptPayload } from "./look-at-prompt-payload"

const DEFAULT_WAIT_TIMEOUT_MS = 120_000

export interface LookAtSessionOptions {
  waitTimeoutMs?: number
}

export interface RunLookAtSessionInput {
  ctx: Pick<Plugin.Context, "location" | "session" | "agent" | "model">
  config?: OhMyOpenCodeConfig
  toolContext: Pick<ToolContext, "sessionID" | "signal">
  goal: string
  inputParts: readonly LookAtInputPart[]
  options?: LookAtSessionOptions
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function abortError(sessionID: string): Error {
  return new Error(`look_at aborted while waiting for session ${sessionID}`)
}

function timeoutError(sessionID: string, timeoutMs: number): Error {
  return new Error(`[look_at] Polling timed out after ${timeoutMs}ms waiting for session ${sessionID} to become idle`)
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("look_at aborted before creating child session")
}

function unauthorizedError(original: string): string {
  return `Error: Failed to create session (Unauthorized). This may be due to:
1. OAuth token restrictions (e.g., Claude Code credentials are restricted to Claude Code only)
2. Provider authentication issues
3. Session permission inheritance problems

Try using a different provider or API key authentication.

Original error: ${original}`
}

async function interruptChild(ctx: Pick<Plugin.Context, "session">, sessionID: string): Promise<void> {
  try {
    await ctx.session.interrupt({ sessionID })
  } catch (error) {
    log(`[look_at] Failed to abort child session ${sessionID}:`, error)
  }
}

function waitForSession(
  ctx: Pick<Plugin.Context, "session">,
  sessionID: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(sessionID))
  const outcome = Promise.withResolvers<never>()
  const controller = new AbortController()
  const onAbort = () => {
    controller.abort()
    outcome.reject(abortError(sessionID))
  }
  const timer = setTimeout(() => {
    controller.abort()
    outcome.reject(timeoutError(sessionID, timeoutMs))
  }, timeoutMs)
  signal.addEventListener("abort", onAbort, { once: true })
  const waited = ctx.session.wait({ sessionID }, { signal: controller.signal })
  return Promise.race([waited, outcome.promise]).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
  })
}

export async function runLookAtSession({
  ctx,
  config,
  toolContext,
  goal,
  inputParts,
  options,
}: RunLookAtSessionInput): Promise<string> {
  const fileParts = inputParts.filter((part): part is LookAtFilePart => part.type === "file")
  const prompt = buildLookAtPrompt(goal, fileParts)
  const payload = buildLookAtPromptPayload(prompt, inputParts)
  throwIfAborted(toolContext.signal)
  const model = await resolveLookAtModel(ctx, config)
  throwIfAborted(toolContext.signal)

  log(`[look_at] Creating session with parent: ${toolContext.sessionID}`)
  let sessionID: string
  try {
    const created = await ctx.session.create(
      {
        parentID: toolContext.sessionID,
        title: `look_at: ${goal.substring(0, 50)}`,
        agent: MULTIMODAL_LOOKER_AGENT,
        ...(model ? { model } : {}),
        location: { directory: ctx.location.directory },
        // V2 has no per-turn tools map; denying every action leaves the child with no callable tools.
        permissions: [{ action: "*", resource: "*", effect: "deny" }],
      },
      { signal: toolContext.signal },
    )
    sessionID = String(created.id)
  } catch (error) {
    if (toolContext.signal.aborted) throwIfAborted(toolContext.signal)
    log("[look_at] Session create error:", error)
    const errorString = errorMessage(error)
    if (errorString.toLowerCase().includes("unauthorized")) return unauthorizedError(errorString)
    return `Error: Failed to create session: ${errorString}`
  }
  log(`[look_at] Created session: ${sessionID}`)

  log(`[look_at] Sending prompt with ${fileParts.length} file(s) to session ${sessionID}`)
  let shouldWaitForStatus = true
  try {
    await ctx.session.prompt(
      {
        sessionID,
        text: payload.text,
        ...(payload.files.length === 0 ? {} : { files: payload.files }),
      },
      { signal: toolContext.signal },
    )
  } catch (error) {
    log("[look_at] Prompt dispatch failed; checking child session evidence:", error)
    shouldWaitForStatus = isAmbiguousPromptDispatchFailure(error)
  }
  if (toolContext.signal.aborted) {
    await interruptChild(ctx, sessionID)
    throw abortError(sessionID)
  }
  if (shouldWaitForStatus) {
    try {
      await waitForSession(ctx, sessionID, toolContext.signal, options?.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
    } catch (error) {
      await interruptChild(ctx, sessionID)
      if (toolContext.signal.aborted) throw abortError(sessionID)
      throw error
    }
  }
  if (toolContext.signal.aborted) {
    await interruptChild(ctx, sessionID)
    throw abortError(sessionID)
  }

  let messages: Awaited<ReturnType<Plugin.Context["session"]["context"]>>
  try {
    messages = await ctx.session.context({ sessionID }, { signal: toolContext.signal })
  } catch (error) {
    if (toolContext.signal.aborted) {
      await interruptChild(ctx, sessionID)
      throw abortError(sessionID)
    }
    log("[look_at] Messages error:", error)
    return `Error: Failed to get messages: ${errorMessage(error)}`
  }
  log(`[look_at] Got ${messages.length} messages`)
  const outcome = extractLookAtContextOutcome(messages)
  if (outcome.text) {
    log(`[look_at] Got response, length: ${outcome.text.length}`)
    return outcome.text
  }
  log("[look_at] No assistant message found")
  if (outcome.error) {
    log("[look_at] multimodal-looker error:", outcome.error)
    return `Error: No response from multimodal-looker agent (${outcome.error})`
  }
  return "Error: No response from multimodal-looker agent"
}
