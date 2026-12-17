import { extractApplyPatchEdits } from "@oh-my-opencode/comment-checker-core"
import type { Plugin } from "@opencode/plugin"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import { transformToolName } from "../shared/tool-name"
import { claudeHookToolName } from "./claude-code-hooks-config"

type BeforeEvent = Pick<ToolHooks["execute.before"], "sessionID" | "agent" | "messageID" | "id">
type AssertInput = Parameters<Plugin.Context["permission"]["assert"]>[0]
export type HookPermissionOutcome = { readonly allowed: true } | { readonly allowed: false; readonly reason: string }

function permissionAction(tool: string): string {
  const name = tool.toLowerCase()
  if (name === "patch" || name === "edit" || name === "write") return "edit"
  if (name === "bash") return "shell"
  return name
}

function permissionResources(tool: string, input: Record<string, unknown>): string[] {
  const name = tool.toLowerCase()
  if (name === "patch") {
    const paths = extractApplyPatchEdits(undefined, input)
      .map(({ filePath }) => filePath)
      .filter((filePath) => filePath.length > 0)
    if (paths.length > 0) return [...new Set(paths)]
  }
  const fields =
    name === "shell" || name === "bash"
      ? ["command"]
      : name === "webfetch" || name === "websearch"
        ? ["url", "query"]
        : name === "skill"
          ? ["name", "id"]
          : ["path", "filePath", "file_path"]
  for (const field of fields) {
    const value = input[field]
    if (typeof value === "string" && value.length > 0) return [value]
  }
  return [tool]
}

export async function checkClaudeHookPermission(
  permission: Plugin.Context["permission"] | undefined,
  event: BeforeEvent,
  tool: string,
  input: Record<string, unknown>,
  reason: string | undefined,
): Promise<HookPermissionOutcome> {
  if (typeof permission?.assert !== "function") {
    return {
      allowed: false,
      reason: reason ?? "Claude Code hook requested permission but host permission assertion is unavailable",
    }
  }

  const assertion: AssertInput = {
    sessionID: event.sessionID,
    agent: event.agent,
    action: permissionAction(tool),
    resources: permissionResources(tool, input),
    metadata: { hook: "claude-code-hooks", tool: transformToolName(claudeHookToolName(tool)) },
    source: { type: "tool", messageID: String(event.messageID), id: String(event.id) },
  }
  try {
    await permission.assert(assertion)
    return { allowed: true }
  } catch (error) {
    const denial = error instanceof Error && error.message.length > 0 ? error.message : String(error)
    return { allowed: false, reason: reason ?? denial ?? "Claude Code hook permission denied" }
  }
}
