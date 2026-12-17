import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { ShellCreateBefore } from "@opencode/plugin/promise/shell"
import type { Result, ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { WARNING_MESSAGE, isSimpleFileReadCommand } from "../hooks/bash-file-read-guard"
import { HOOK_NAME, NON_INTERACTIVE_ENV } from "../hooks/non-interactive-env/constants"
import { bannedCommandWarning, detectBannedCommand } from "../hooks/non-interactive-env/policy"
import { log } from "../shared/logger"
import { openCodeShellTypeResolver, shellTypeForOpenCodeShell } from "../shared/opencode-shell"
import { rememberLatest } from "../shared/remember-latest"
import { buildEnvPrefix, type ShellType } from "../shared/shell-env"

type BeforeEvent = ToolHooks["execute.before"]
type AfterEvent = ToolHooks["execute.after"]
type ErroredAfterEvent = Extract<AfterEvent, { status: "error" }>

const FILE_READ_GUARD_HOOK = "bash-file-read-guard"
const MAX_PENDING_WARNINGS = 1024

export interface BashToolGuardDeps {
  resolveShellType?: () => ShellType
}

// Stock OpenCode 2.5.1 registers the shell tool as "shell"; V1 delivers the same tool as "bash".
function isShellTool(tool: string): boolean {
  const name = tool.toLowerCase()
  return name === "bash" || name === "shell"
}

function callKey(event: BeforeEvent | AfterEvent): string {
  return JSON.stringify([event.sessionID, event.messageID, event.id])
}

function appendWarning(text: string, warning: string): string {
  return text ? `${text}\n${warning}` : warning
}

function appendWarningsToResult(result: Result, warnings: string[]): Result {
  const warning = warnings.join("\n")
  const { content } = result
  if (typeof content === "string") return { ...result, content: appendWarning(content, warning) }
  if (Array.isArray(content)) {
    let lastText = -1
    for (let i = content.length - 1; i >= 0; i--) {
      if (content[i]?.type === "text") {
        lastText = i
        break
      }
    }
    if (lastText === -1) return { ...result, content: [...content, { type: "text", text: warning }] }
    return {
      ...result,
      content: content.map((part, index) =>
        index === lastText && part.type === "text" ? { ...part, text: appendWarning(part.text, warning) } : part,
      ),
    }
  }
  if (typeof result.output === "string") return { ...result, content: appendWarning(result.output, warning) }
  if (isPlainRecord(result.output) && typeof result.output.output === "string") {
    return { ...result, content: appendWarning(result.output.output, warning) }
  }
  return { ...result, content: warning }
}

function appendWarningToError(error: ErroredAfterEvent["error"], warnings: string[]): void {
  const target = error as { message: string }
  target.message = appendWarning(target.message, warnings.join("\n"))
}

function prefixGitCommand(command: string, shellType: ShellType, sessionID?: string): string {
  const envPrefix = buildEnvPrefix(NON_INTERACTIVE_ENV, shellType)
  if (command.trim().startsWith(envPrefix.trim())) return command
  log(`[${HOOK_NAME}] Prepended non-interactive env vars to git command`, { sessionID, envPrefix })
  return `${envPrefix} ${command}`
}

function applyShellEnv(event: ShellCreateBefore, sessionID?: string): void {
  if (!/\bgit\b/.test(event.command)) return
  event.env = { ...event.env, ...NON_INTERACTIVE_ENV }
  event.command = prefixGitCommand(event.command, shellTypeForOpenCodeShell(event.shell), sessionID)
}

export async function registerBashToolGuards(
  ctx: Pick<Plugin.Context, "location" | "tool"> & Partial<Pick<Plugin.Context, "shell">>,
  config: OhMyOpenCodeConfig | undefined,
  deps: BashToolGuardDeps = {},
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return
  const nonInteractiveEnabled = !config.disabled_hooks?.includes(HOOK_NAME)
  const fileReadEnabled = !config.disabled_hooks?.includes(FILE_READ_GUARD_HOOK)
  if (!nonInteractiveEnabled && !fileReadEnabled) return

  const resolveShellType = deps.resolveShellType ?? (() => openCodeShellTypeResolver.resolveShellType())
  const shellHook = typeof ctx.shell?.hook === "function" ? ctx.shell : undefined
  // shortcut: V2 execute.before has no output.message warning channel; warnings are queued per call id and
  // appended to the completed shell result or error message in execute.after. Surface them earlier if the host adds one.
  const pendingWarnings = new Map<string, string[]>()
  let active = true

  const before = (event: BeforeEvent) => {
    if (!active || !isShellTool(event.tool) || !isPlainRecord(event.input)) return
    const command = event.input.command
    if (typeof command !== "string") return
    const warnings: string[] = []
    if (nonInteractiveEnabled && command) {
      const bannedCommand = detectBannedCommand(command)
      if (bannedCommand) warnings.push(bannedCommandWarning(bannedCommand))
      const shellHookOwnsCommand = shellHook !== undefined && event.tool.toLowerCase() === "shell"
      if (!shellHookOwnsCommand && /\bgit\b/.test(command)) {
        const next = prefixGitCommand(command, resolveShellType(), event.sessionID)
        if (next !== command) event.input = { ...event.input, command: next }
      }
    }
    if (fileReadEnabled && isSimpleFileReadCommand(command)) {
      warnings.push(WARNING_MESSAGE)
      log("[bash-file-read-guard] warned on bash file read command", {
        sessionID: event.sessionID,
        command,
      })
    }
    if (warnings.length > 0) rememberLatest(pendingWarnings, callKey(event), warnings, MAX_PENDING_WARNINGS)
  }

  const shellBefore = (event: ShellCreateBefore) => {
    if (!active || !nonInteractiveEnabled) return
    applyShellEnv(event)
  }

  const after = (event: AfterEvent) => {
    if (!active) return
    const key = callKey(event)
    const warnings = pendingWarnings.get(key)
    if (!warnings) return
    pendingWarnings.delete(key)
    if (!isShellTool(event.tool)) return
    if (event.status === "completed") {
      event.result = appendWarningsToResult(event.result, warnings)
      return
    }
    appendWarningToError(event.error, warnings)
  }

  const registrations: { dispose(): Promise<void> }[] = []
  const cleanup = async () => {
    active = false
    pendingWarnings.clear()
    const results = await Promise.allSettled(
      registrations.splice(0).map(async (registration) => registration.dispose()),
    )
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 bash tool guards cleanup failed")
  }

  try {
    registrations.push(await ctx.tool.hook("execute.before", before))
    registrations.push(await ctx.tool.hook("execute.after", after))
    if (shellHook && nonInteractiveEnabled) registrations.push(await shellHook.hook("create.before", shellBefore))
    return cleanup
  } catch (error) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 bash tool guards setup and cleanup failed")
    }
    throw error
  }
}
