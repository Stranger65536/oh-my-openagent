import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Result } from "@opencode/plugin/promise/tool"

export function toolResultText(result: Result): string | undefined {
  const { content } = result
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((part) => (part.type === "text" ? part.text : "")).join("")
  }
  if (typeof result.output === "string") return result.output
  if (isPlainRecord(result.output) && typeof result.output.output === "string") return result.output.output
  return undefined
}
