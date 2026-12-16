import { extractApplyPatchEdits, isRecord, type HookInput } from "@oh-my-opencode/comment-checker-core"
import type { Plugin } from "@opencode/plugin"
import type { Result, ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { getCommentCheckerPath, runCommentChecker } from "../hooks/comment-checker/cli"
import { log } from "../shared/logger"

const CHECKER_RESULT_BUDGET_MS = 2_000

type Completed = Extract<ToolHooks["execute.after"], { status: "completed" }>
type CheckerRequest = Pick<HookInput, "tool_name" | "tool_input">

function checkerRequests({ tool, input }: Completed): CheckerRequest[] {
  if (!isRecord(input)) return []
  // Stock calls it `patch`; `apply_patch` and `multiedit` are V1 names.
  if (tool === "patch" && typeof input.patchText === "string") {
    return extractApplyPatchEdits(undefined, input).map(({ filePath, before, after }) => ({
      tool_name: "Edit",
      tool_input: { file_path: filePath, old_string: before, new_string: after },
    }))
  }
  if (typeof input.path !== "string" || !input.path) return []
  if (tool === "write" && typeof input.content === "string" && input.content) {
    return [{ tool_name: "Write", tool_input: { file_path: input.path, content: input.content } }]
  }
  if (tool === "edit" && typeof input.oldString === "string" && typeof input.newString === "string" && input.newString) {
    return [{
      tool_name: "Edit",
      tool_input: { file_path: input.path, old_string: input.oldString, new_string: input.newString },
    }]
  }
  return []
}

function appendFeedback(result: Result, messages: string[]): Result {
  const feedback = messages.join("\n\n")
  const { content } = result
  const suffix = `\n\n${feedback}`
  if (typeof content === "string") return { ...result, content: content ? content + suffix : feedback }
  if (content === undefined || content.length === 0) {
    return { ...result, content: typeof result.output === "string" ? result.output + suffix : feedback }
  }
  const last = content.at(-1)
  if (last?.type === "text") {
    return { ...result, content: [...content.slice(0, -1), { ...last, text: last.text + suffix }] }
  }
  return { ...result, content: [...content, { type: "text", text: feedback }] }
}

export async function registerCommentChecker(
  ctx: { tool: Pick<Plugin.Context["tool"], "hook">; location: Pick<Plugin.Context["location"], "directory"> },
  config: OhMyOpenCodeConfig | undefined,
  checker = { getCommentCheckerPath, runCommentChecker },
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("comment-checker")) return

  const cwd = ctx.location.directory
  const customPrompt = config.comment_checker?.custom_prompt
  let active = true
  const registration = await ctx.tool.hook("execute.after", async (event) => {
    if (!active || event.status !== "completed" || event.codemode) return
    const requests = checkerRequests(event)
    if (requests.length === 0) return

    // The native result has one budget for provisioning and every file in the call.
    const expiresAt = performance.now() + CHECKER_RESULT_BUDGET_MS
    const deadline = Promise.withResolvers<undefined>()
    const timer = setTimeout(() => deadline.resolve(undefined), CHECKER_RESULT_BUDGET_MS)
    try {
      const binary = await Promise.race([checker.getCommentCheckerPath(), deadline.promise])
      if (!binary) return
      const messages: string[] = []
      for (const request of requests) {
        if (!active || performance.now() >= expiresAt) return
        const check = checker.runCommentChecker({
          ...request,
          session_id: event.sessionID,
          transcript_path: "",
          cwd,
          hook_event_name: "PostToolUse",
        }, binary, customPrompt)
        const result = await Promise.race([check, deadline.promise])
        if (!result) return
        if (result.hasComments && result.message) messages.push(result.message)
      }
      if (active && messages.length > 0 && performance.now() < expiresAt) {
        event.result = appendFeedback(event.result, messages)
      }
    } catch {
      log("[opencode-v2] comment checker failed; keeping the native tool result")
    } finally {
      clearTimeout(timer)
    }
  })
  return () => {
    active = false
    return registration.dispose()
  }
}
