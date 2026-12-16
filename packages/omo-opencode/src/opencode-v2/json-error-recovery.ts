import type { Plugin } from "@opencode/plugin"
import type { Result, ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import {
  JSON_ERROR_PATTERNS,
  JSON_ERROR_REMINDER,
  JSON_ERROR_REMINDER_MARKER,
  JSON_ERROR_TOOL_EXCLUDE_LIST,
} from "../hooks/json-error-recovery"

type AfterEvent = ToolHooks["execute.after"]

function matchesJsonError(text: string): boolean {
  return JSON_ERROR_PATTERNS.some((pattern) => pattern.test(text))
}

export function applyJsonErrorRecovery(event: AfterEvent): AfterEvent {
  if (event.status !== "completed") return event
  const tool = event.tool.toLowerCase()
  if (JSON_ERROR_TOOL_EXCLUDE_LIST.some((excluded) => excluded === tool)) return event

  const { content } = event.result
  if (typeof content === "string") {
    if (content.includes(JSON_ERROR_REMINDER_MARKER) || !matchesJsonError(content)) return event
    return { ...event, result: { ...event.result, content: `${content}\n${JSON_ERROR_REMINDER}` } }
  }
  if (!Array.isArray(content)) return event

  const parts: Exclude<Result["content"], string | undefined> = content
  let matchIndex = -1
  for (const [index, part] of parts.entries()) {
    if (part?.type !== "text" || typeof part.text !== "string") continue
    if (part.text.includes(JSON_ERROR_REMINDER_MARKER)) return event
    if (matchesJsonError(part.text)) matchIndex = index
  }
  if (matchIndex === -1) return event

  const recoveredContent = parts.map((part, index) =>
    index === matchIndex && part.type === "text" ? { ...part, text: `${part.text}\n${JSON_ERROR_REMINDER}` } : part,
  )
  return { ...event, result: { ...event.result, content: recoveredContent } }
}

export async function registerJsonErrorRecovery(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (config === undefined || config.disabled_hooks?.includes("json-error-recovery")) return

  const registration = await ctx.tool.hook("execute.after", (event) => {
    if (event.status !== "completed") return
    const recovered = applyJsonErrorRecovery(event)
    if (recovered !== event && recovered.status === "completed") event.result = recovered.result
  })
  return () => registration.dispose()
}
