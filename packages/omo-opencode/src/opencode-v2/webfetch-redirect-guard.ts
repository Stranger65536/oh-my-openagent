import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { Result, ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import {
  MAX_WEBFETCH_REDIRECTS,
  WEBFETCH_REDIRECT_ERROR_PATTERNS,
  WEBFETCH_REDIRECT_GUARD_STALE_TIMEOUT_MS,
} from "../hooks/webfetch-redirect-guard/constants"
import {
  resolveWebFetchRedirects,
  type WebFetchFormat,
} from "../hooks/webfetch-redirect-guard/redirect-resolution"
import { log } from "../shared/logger"

type BeforeEvent = ToolHooks["execute.before"]
type AfterEvent = ToolHooks["execute.after"]
type ErroredAfterEvent = Extract<AfterEvent, { status: "error" }>

type PendingRedirectFailure = {
  originalUrl: string
  storedAt: number
}

function isWebFetchTool(toolName: string): boolean {
  return toolName.toLowerCase() === "webfetch"
}

function makeKey(sessionID: string, callID: string): string {
  return `${sessionID}:${callID}`
}

function getWebFetchUrl(input: Record<string, unknown>): string | undefined {
  return typeof input.url === "string" && input.url.length > 0 ? input.url : undefined
}

function getWebFetchFormat(input: Record<string, unknown>): WebFetchFormat {
  return input.format === "text" || input.format === "html" ? input.format : "markdown"
}

function getTimeoutSeconds(input: Record<string, unknown>): number | undefined {
  return typeof input.timeout === "number" && Number.isFinite(input.timeout) ? input.timeout : undefined
}

function cleanupStaleEntries(pendingFailures: Map<string, PendingRedirectFailure>): void {
  const now = Date.now()
  for (const [key, value] of pendingFailures) {
    if (now - value.storedAt > WEBFETCH_REDIRECT_GUARD_STALE_TIMEOUT_MS) {
      pendingFailures.delete(key)
    }
  }
}

function isRedirectLoopError(text: string): boolean {
  return WEBFETCH_REDIRECT_ERROR_PATTERNS.some((pattern) => pattern.test(text))
}

function isToolErrorOutput(text: string): boolean {
  return text.trimStart().toLowerCase().startsWith("error:")
}

function buildRedirectLimitMessage(url?: string): string {
  const suffix = url ? ` for ${url}` : ""
  return `Error: WebFetch failed: exceeded maximum redirects (${MAX_WEBFETCH_REDIRECTS})${suffix}`
}

function resultText(result: Result): string | undefined {
  const { content } = result
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((part) => (part.type === "text" ? part.text : "")).join("")
  }
  if (typeof result.output === "string") return result.output
  if (isPlainRecord(result.output) && typeof result.output.output === "string") return result.output.output
  return undefined
}

function rewriteResult(result: Result, message: string): Result {
  if (typeof result.content === "string") return { ...result, content: message }
  if (Array.isArray(result.content)) {
    return {
      ...result,
      content: [{ type: "text", text: message }],
      ...(isPlainRecord(result.output) && typeof result.output.output === "string"
        ? { output: { ...result.output, output: message } }
        : {}),
    }
  }
  if (typeof result.output === "string") return { ...result, output: message }
  if (isPlainRecord(result.output) && typeof result.output.output === "string") {
    return { ...result, output: { ...result.output, output: message } }
  }
  return { ...result, content: [{ type: "text", text: message }] }
}

function causeMessage(cause: unknown): string | undefined {
  if (typeof cause === "string") return cause
  if (isPlainRecord(cause) && typeof cause.message === "string") return cause.message
  return undefined
}

function normalizeError(error: ErroredAfterEvent["error"], message: string): void {
  const target = error as { message: string; error?: unknown }
  target.message = message
  delete target.error
}

export async function registerWebFetchRedirectGuard(
  ctx: Pick<Plugin.Context, "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("webfetch-redirect-guard")) return

  const pendingFailures = new Map<string, PendingRedirectFailure>()
  let active = true

  const applyBefore = async (event: BeforeEvent) => {
    if (!active || !isWebFetchTool(event.tool)) return
    if (!isPlainRecord(event.input)) return
    const input = event.input
    const url = getWebFetchUrl(input)
    if (!url) return

    cleanupStaleEntries(pendingFailures)

    try {
      const resolution = await resolveWebFetchRedirects({
        url,
        format: getWebFetchFormat(input),
        timeoutSeconds: getTimeoutSeconds(input),
      })
      if (!active) return
      if (resolution.type === "resolved") {
        if (resolution.url !== url) event.input = { ...input, url: resolution.url }
        return
      }
      pendingFailures.set(makeKey(event.sessionID, event.id), {
        originalUrl: url,
        storedAt: Date.now(),
      })
    } catch (error) {
      log("[webfetch-redirect-guard] Failed to pre-resolve redirects", {
        sessionID: event.sessionID,
        callID: event.id,
        url,
        error,
      })
    }
  }

  const applyAfter = (event: AfterEvent) => {
    if (!active || !isWebFetchTool(event.tool)) return
    const key = makeKey(event.sessionID, event.id)
    const pendingFailure = pendingFailures.get(key)
    if (pendingFailure) {
      pendingFailures.delete(key)
      const message = buildRedirectLimitMessage(pendingFailure.originalUrl)
      if (event.status === "completed") event.result = rewriteResult(event.result, message)
      else normalizeError(event.error, message)
      return
    }

    if (event.status === "completed") {
      const text = resultText(event.result)
      if (text === undefined || !isToolErrorOutput(text) || !isRedirectLoopError(text)) return
      event.result = rewriteResult(event.result, buildRedirectLimitMessage())
      return
    }

    const { error } = event
    const texts = [error.message, causeMessage(error.error)]
    if (!texts.some((text) => text !== undefined && isRedirectLoopError(text))) return
    normalizeError(error, buildRedirectLimitMessage())
  }

  const registrations: Array<{ dispose(): Promise<void> }> = []
  const cleanup = async () => {
    active = false
    pendingFailures.clear()
    const results = await Promise.allSettled(registrations.splice(0).map((registration) => registration.dispose()))
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 webfetch redirect guard cleanup failed")
  }

  try {
    registrations.push(await ctx.tool.hook("execute.before", applyBefore))
    registrations.push(await ctx.tool.hook("execute.after", applyAfter))
    return cleanup
  } catch (error) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 webfetch redirect guard setup and cleanup failed")
    }
    throw error
  }
}
