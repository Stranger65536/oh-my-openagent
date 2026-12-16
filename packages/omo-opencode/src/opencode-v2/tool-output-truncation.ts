import type { Plugin } from "@opencode/plugin"
import type { Result } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { toolOutputTokenLimit } from "../hooks/tool-output-truncation-policy"
import {
  CHARS_PER_TOKEN_ESTIMATE,
  CONTEXT_WINDOW_TRUNCATION_NOTICE,
  truncateToTokenLimit,
} from "../shared/token-limit-truncator"

function truncateContent(content: Result["content"], maxTokens: number): Result["content"] {
  if (content === undefined) return content
  const text = typeof content === "string"
    ? content
    : content.map((part) => part.type === "text" ? part.text : "").join("")
  const maxChars = maxTokens * CHARS_PER_TOKEN_ESTIMATE
  if (text.length <= maxChars || CONTEXT_WINDOW_TRUNCATION_NOTICE.test(text)) return content

  const { result } = truncateToTokenLimit(text, maxTokens)
  const notice = CONTEXT_WINDOW_TRUNCATION_NOTICE.exec(result)
  if (!notice) return content

  // The V1 formatter may retain oversized header lines or split a surrogate pair.
  const prefix = result.slice(0, Math.min(notice.index, maxChars - notice[0].length)).replace(/[\uD800-\uDBFF]$/, "")
  if (typeof content === "string") return prefix + notice[0]

  const parts: (typeof content)[number][] = []
  let remaining = prefix.length
  let suffix = notice[0]
  for (const part of content) {
    if (part.type !== "text") {
      parts.push(part)
    } else if (part.text.length <= remaining) {
      parts.push(part)
      remaining -= part.text.length
    } else if (suffix) {
      parts.push({ ...part, text: part.text.slice(0, remaining) + suffix })
      remaining = 0
      suffix = ""
    }
  }
  return parts
}

export async function registerToolOutputTruncation(
  ctx: Pick<Plugin.Context, "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("tool-output-truncator")) return
  const truncateAll = config.experimental?.truncate_all_tool_outputs ?? false

  const registration = await ctx.tool.hook("execute.after", (event) => {
    if (event.status !== "completed" || event.codemode || event.result.metadata?.truncated === true) return
    const maxTokens = toolOutputTokenLimit(event.tool, truncateAll)
    if (maxTokens === undefined) return

    const content = truncateContent(event.result.content, maxTokens)
    if (content !== event.result.content) event.result = { ...event.result, content }
  })
  return () => registration.dispose()
}
