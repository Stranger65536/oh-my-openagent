import type { Plugin } from "@opencode/plugin"
import type { Result, ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { EDIT_ERROR_PATTERNS, EDIT_ERROR_REMINDER } from "../hooks/edit-error-recovery"

type AfterEvent = ToolHooks["execute.after"]
type ErroredAfterEvent = Extract<AfterEvent, { status: "error" }>

const REMINDER_MARKER = "[EDIT ERROR - IMMEDIATE ACTION REQUIRED]"
// Stock 2.5.1 reports edit failures as Tool.Error messages with different wording from V1's output strings.
const STOCK_EDIT_ERROR_PATTERNS = [
  "oldString and newString are identical",
  "could not find oldString",
  "matches for oldString, but expected exactly one",
] as const
const PATTERNS = [...EDIT_ERROR_PATTERNS, ...STOCK_EDIT_ERROR_PATTERNS]

function matchesEditError(text: string): boolean {
  const lower = text.toLowerCase()
  return PATTERNS.some((pattern) => lower.includes(pattern.toLowerCase()))
}

function withReminder(text: string): string | undefined {
  if (text.includes(REMINDER_MARKER) || !matchesEditError(text)) return undefined
  return `${text}\n${EDIT_ERROR_REMINDER}`
}

function appendToResult(result: Result): Result | undefined {
  const { content } = result
  if (typeof content === "string") {
    const next = withReminder(content)
    return next === undefined ? undefined : { ...result, content: next }
  }
  if (Array.isArray(content)) {
    let matchIndex = -1
    for (const [index, part] of content.entries()) {
      if (part?.type !== "text" || typeof part.text !== "string") continue
      if (part.text.includes(REMINDER_MARKER)) return undefined
      if (matchesEditError(part.text)) matchIndex = index
    }
    if (matchIndex === -1) return undefined
    return {
      ...result,
      content: content.map((part, index) =>
        index === matchIndex && part.type === "text"
          ? { ...part, text: `${part.text}\n${EDIT_ERROR_REMINDER}` }
          : part,
      ),
    }
  }
  if (content === undefined && typeof result.output === "string") {
    const next = withReminder(result.output)
    return next === undefined ? undefined : { ...result, output: next }
  }
  return undefined
}

function setErrorMessage(error: ErroredAfterEvent["error"], message: string): void {
  const target = error as { message: string }
  target.message = message
}

function applyEditErrorRecovery(event: AfterEvent): void {
  if (event.tool.toLowerCase() !== "edit") return
  if (event.status === "error") {
    const next = withReminder(event.error.message)
    if (next !== undefined) setErrorMessage(event.error, next)
    return
  }
  const next = appendToResult(event.result)
  if (next !== undefined) event.result = next
}

export async function registerEditErrorRecovery(
  ctx: Pick<Plugin.Context, "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("edit-error-recovery")) return

  const registration = await ctx.tool.hook("execute.after", (event) => {
    applyEditErrorRecovery(event)
  })
  return () => registration.dispose()
}
