import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext, SessionPrompt } from "@opencode/plugin/promise/session"
import { clearStopHookActive } from "../hooks/claude-code-hooks/stop"
import { executeUserPromptSubmitHooks } from "../hooks/claude-code-hooks/user-prompt-submit"
import { isRealUserTextPart } from "../shared/internal-initiator-marker"
import { log } from "../shared/logger"
import { CLAUDE_HOOK_CONTEXT_KEY, loadClaudeHookConfigs } from "./claude-code-hooks-config"

const PROMPT_TAG_OPEN = "<user-prompt-submit-hook>"
const PROMPT_TAG_CLOSE = "</user-prompt-submit-hook>"

type PromptDeps = {
  readonly directory: string
  readonly session: Pick<Plugin.Context["session"], "get">
}

function readAdmission(
  metadata: Readonly<Record<string, unknown>> | undefined,
  sessionID: string,
  messageID: string | undefined,
): string | undefined {
  if (!metadata || !messageID) return undefined
  const admission = metadata[CLAUDE_HOOK_CONTEXT_KEY]
  if (!isPlainRecord(admission)) return undefined
  if (admission.sessionID !== sessionID || admission.messageID !== messageID) return undefined
  const content = admission.content
  return typeof content === "string" && content.length > 0 ? content : undefined
}

export async function handleClaudePrompt(event: SessionPrompt, deps: PromptDeps): Promise<void> {
  const text = event.prompt?.text
  if (typeof text !== "string" || text.length === 0) return
  const part = { type: "text" as const, text }
  if (!isRealUserTextPart(part)) return

  const sessionID = String(event.sessionID)
  let parentSessionID: string | undefined
  try {
    const info = await deps.session.get({ sessionID: event.sessionID })
    parentSessionID = typeof info?.parentID === "string" && info.parentID.length > 0 ? info.parentID : undefined
  } catch (error) {
    log("chat.message parent session lookup failed", { sessionID, error: String(error) })
  }

  const hasPromptTags = text.includes(PROMPT_TAG_OPEN) && text.includes(PROMPT_TAG_CLOSE)
  if (parentSessionID === undefined && !hasPromptTags) clearStopHookActive(sessionID)

  const { hooks, extended } = await loadClaudeHookConfigs(deps.directory)
  if (!hooks) return

  const result = await executeUserPromptSubmitHooks(
    {
      sessionId: sessionID,
      parentSessionId: parentSessionID,
      prompt: text,
      parts: [part],
      cwd: deps.directory,
    },
    hooks,
    extended,
  )
  if (result.block) {
    log("[opencode-v2] claude-code-hooks UserPromptSubmit blocked", {
      sessionID,
      reason: result.reason ?? "Hook blocked the prompt",
    })
    throw new Error(result.reason ?? "Hook blocked the prompt")
  }
  if (result.messages.length === 0) return

  const content = result.messages.join("\n\n")
  const messageID = String(event.messageID)
  event.metadata = {
    ...event.metadata,
    [CLAUDE_HOOK_CONTEXT_KEY]: { sessionID, messageID, content },
  }
  log("[opencode-v2] claude-code-hooks UserPromptSubmit injected context", {
    sessionID,
    messageID,
    messageCount: result.messages.length,
    contentLength: content.length,
  })
}

export function injectClaudeHookContext(event: SessionContext): void {
  const sessionID = String(event.sessionID)
  let injected = 0
  const messages = event.messages.map((message) => {
    if (message.role !== "user" || !Array.isArray(message.content)) return message
    const messageID = typeof message.id === "string" ? message.id : undefined
    const content = readAdmission(message.metadata, sessionID, messageID)
    if (!content) return message
    const first = message.content[0]
    if (first?.type === "text" && first.text === content) return message
    injected += 1
    return { ...message, content: [{ type: "text" as const, text: content }, ...message.content] }
  })
  if (injected === 0) return
  event.messages = messages
  log("[opencode-v2] claude-code-hooks injected prompt hook context", { sessionID, injected })
}
