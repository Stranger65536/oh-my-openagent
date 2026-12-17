import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import { getWorkForSession } from "../features/boulder-state"
import { executePostToolUseHooks } from "../hooks/claude-code-hooks/post-tool-use"
import { executePreToolUseHooks } from "../hooks/claude-code-hooks/pre-tool-use"
import { log } from "../shared/logger"
import { claudeHookToolName, loadClaudeHookConfigs } from "./claude-code-hooks-config"
import { checkClaudeHookPermission } from "./claude-code-hooks-permission"
import { appendToolErrorFeedback, appendToolResultFeedback } from "./claude-code-hooks-tool-result"
import { toolResultText } from "./tool-result-text"

type BeforeEvent = ToolHooks["execute.before"]
type AfterEvent = ToolHooks["execute.after"]
const MAX_CACHED_INPUTS = 1024

export type ClaudeToolInputCache = {
  set(key: string, sessionID: string, input: Record<string, unknown>): void
  take(key: string): Record<string, unknown> | undefined
  clearSession(sessionID: string): void
  clear(): void
}

export function createClaudeToolInputCache(maxEntries = MAX_CACHED_INPUTS): ClaudeToolInputCache {
  const entries = new Map<string, { sessionID: string; input: Record<string, unknown> }>()
  return {
    set(key, sessionID, input) {
      entries.delete(key)
      entries.set(key, { sessionID, input })
      if (entries.size > maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest !== undefined) entries.delete(oldest)
      }
    },
    take(key) {
      const entry = entries.get(key)
      entries.delete(key)
      return entry?.input
    },
    clearSession(sessionID) {
      for (const [key, entry] of [...entries]) {
        if (entry.sessionID === sessionID) entries.delete(key)
      }
    },
    clear() {
      entries.clear()
    },
  }
}

export type ClaudeToolDeps = {
  readonly directory: string
  readonly permission?: Plugin.Context["permission"]
  readonly inputCache: ClaudeToolInputCache
}

function toolCallKey(event: BeforeEvent | AfterEvent): string {
  return JSON.stringify([String(event.sessionID), String(event.messageID), String(event.id)])
}

function resolveToolCwd(tool: string, input: Record<string, unknown>, directory: string, sessionID: string): string {
  const name = tool.trim().toLowerCase()
  if (name !== "shell" && name !== "bash") return directory
  // Stock 2.5.1 shell exposes workdir; V1 and existing fixtures use cwd.
  for (const candidate of [input.cwd, input.workdir]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate
  }
  const worktreePath = getWorkForSession(directory, sessionID)?.worktree_path
  // V2 Location.Info has no worktree field, so untracked sessions fall back to the location directory.
  return typeof worktreePath === "string" && worktreePath.trim().length > 0 ? worktreePath : directory
}

export async function handleClaudeToolBefore(event: BeforeEvent, deps: ClaudeToolDeps): Promise<void> {
  if (!isPlainRecord(event.input)) return
  const rawTool = event.tool
  const toolName = claudeHookToolName(rawTool)
  const input = event.input
  const sessionID = String(event.sessionID)
  const key = toolCallKey(event)
  deps.inputCache.set(key, sessionID, input)

  const { hooks, extended } = await loadClaudeHookConfigs(deps.directory)
  if (!hooks) return

  const result = await executePreToolUseHooks(
    {
      sessionId: sessionID,
      toolName,
      toolInput: input,
      cwd: resolveToolCwd(rawTool, input, deps.directory, sessionID),
      toolUseId: String(event.id),
    },
    hooks,
    extended,
  )

  if (result.decision === "deny") {
    log("[opencode-v2] claude-code-hooks PreToolUse denied", {
      sessionID,
      tool: toolName,
      hook: result.hookName ?? null,
    })
    throw new Error(result.reason ?? "Hook blocked the operation")
  }

  const effectiveInput = result.modifiedInput ? { ...input, ...result.modifiedInput } : input
  if (result.decision === "ask") {
    const outcome = await checkClaudeHookPermission(deps.permission, event, rawTool, effectiveInput, result.reason)
    if (!outcome.allowed) {
      log("[opencode-v2] claude-code-hooks PreToolUse permission denied", {
        sessionID,
        tool: toolName,
      })
      throw new Error(outcome.reason)
    }
  }

  if (result.modifiedInput) {
    event.input = effectiveInput
    deps.inputCache.set(key, sessionID, effectiveInput)
  }
}

export async function handleClaudeToolAfter(event: AfterEvent, deps: ClaudeToolDeps): Promise<void> {
  const key = toolCallKey(event)
  const cached = deps.inputCache.take(key)
  const input = cached ?? (isPlainRecord(event.input) ? event.input : undefined)
  if (!input) return

  const rawTool = event.tool
  const toolName = claudeHookToolName(rawTool)
  const { hooks, extended } = await loadClaudeHookConfigs(deps.directory)
  if (!hooks) return

  if (event.status === "completed") {
    const outputText = toolResultText(event.result) ?? ""
    const metadata = isPlainRecord(event.result.metadata) ? event.result.metadata : undefined
    const result = await executePostToolUseHooks(
      {
        sessionId: String(event.sessionID),
        toolName,
        toolInput: input,
        toolOutput: { title: rawTool, output: outputText, ...(metadata === undefined ? {} : { metadata }) },
        cwd: deps.directory,
        toolUseId: String(event.id),
      },
      hooks,
      extended,
    )
    if (result.block) {
      log("[opencode-v2] claude-code-hooks PostToolUse blocked", {
        sessionID: String(event.sessionID),
        tool: toolName,
        hook: result.hookName ?? null,
        reason: result.reason ?? null,
      })
    }
    const next = appendToolResultFeedback(event.result, [
      ...(result.warnings ?? []),
      result.additionalContext,
      result.message,
    ])
    if (next) event.result = next
    return
  }

  const errorMessage = event.error?.message ?? "Tool execution failed"
  const result = await executePostToolUseHooks(
    {
      sessionId: String(event.sessionID),
      toolName,
      toolInput: input,
      toolOutput: { title: rawTool, output: errorMessage },
      cwd: deps.directory,
      toolUseId: String(event.id),
      hookEventName: "PostToolUseFailure",
      error: errorMessage,
    },
    hooks,
    extended,
  )
  if (result.block) {
    log("[opencode-v2] claude-code-hooks PostToolUseFailure blocked", {
      sessionID: String(event.sessionID),
      tool: toolName,
      hook: result.hookName ?? null,
      reason: result.reason ?? null,
    })
  }
  if (event.error) {
    appendToolErrorFeedback(event.error, [...(result.warnings ?? []), result.additionalContext, result.message])
  }
}
