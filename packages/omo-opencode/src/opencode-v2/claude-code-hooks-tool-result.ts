import type { Result } from "@opencode/plugin/promise/tool"
import { normalizeHookTextList } from "../hooks/claude-code-hooks/hook-text"
import { toolResultText } from "./tool-result-text"

function hookFeedbackAddition(sections: readonly (string | undefined)[]): string | undefined {
  const normalized = normalizeHookTextList(sections)
  return normalized.length === 0 ? undefined : normalized.join("\n\n")
}

function joinText(base: string, addition: string): string {
  return base.length === 0 ? addition : `${base}\n\n${addition}`
}

export function appendToolResultFeedback(
  result: Result,
  sections: readonly (string | undefined)[],
): Result | undefined {
  const addition = hookFeedbackAddition(sections)
  if (addition === undefined) return undefined

  const { content } = result
  if (typeof content === "string") return { ...result, content: joinText(content, addition) }
  if (Array.isArray(content)) {
    if (content.length === 0) return { ...result, content: [{ type: "text", text: addition }] }
    const last = content.at(-1)
    if (last?.type === "text") {
      return {
        ...result,
        content: [...content.slice(0, -1), { ...last, text: joinText(last.text, addition) }],
      }
    }
    return { ...result, content: [...content, { type: "text", text: addition }] }
  }

  const outputText = toolResultText(result)
  if (outputText !== undefined) return { ...result, content: joinText(outputText, addition) }
  return { ...result, content: addition }
}

export function appendToolErrorFeedback(error: { message: string }, sections: readonly (string | undefined)[]): void {
  const addition = hookFeedbackAddition(sections)
  if (addition === undefined) return
  error.message = joinText(error.message, addition)
}
