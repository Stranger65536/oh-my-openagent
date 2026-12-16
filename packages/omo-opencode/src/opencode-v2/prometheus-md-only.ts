import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { isPrometheusAgent } from "../hooks/prometheus-md-only/agent-matcher"
import {
  BLOCKED_TOOLS,
  HOOK_NAME,
  PATCH_TOOLS,
  PLANNING_CONSULT_WARNING,
  PLANNING_CONTEXT_OPEN,
} from "../hooks/prometheus-md-only/constants"
import { resolveAllowedFile } from "../hooks/prometheus-md-only/path-policy"
import { parsePatch } from "../hooks/prometheus-md-only/vendor/opencode-patch-parser"
import { log } from "../shared/logger"

type ExecuteBeforeEvent = ToolHooks["execute.before"]

const TASK_TOOLS = ["task", "call_omo_agent", "subagent"]
const WRITE_PATH_FIELDS = ["filePath", "file_path", "path", "file"]
const PATCH_TEXT_FIELDS = ["patchText", "input", "patch"]
const PATCH_PATH_HEADERS = ["*** Add File:", "*** Update File:", "*** Delete File:", "*** Move to:"]

function patchedPaths(args: Record<string, unknown>) {
  const field = PATCH_TEXT_FIELDS.find((key) => typeof args[key] === "string")
  if (field === undefined) return undefined
  const paths: { path: string; line: number; prefix: string }[] = []
  const lines = (args[field] as string).trim().split("\n")
  let inUpdateBody = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // Only an unindented "***" ends executor Update chunks; leading spaces are context.
    if (inUpdateBody && !line.startsWith("***")) continue
    inUpdateBody = false
    const header = PATCH_PATH_HEADERS.find((prefix) => line.startsWith(prefix))
    if (header !== undefined) {
      const path = line.slice(header.length).trim()
      if (!path) return undefined
      paths.push({ path, line: i, prefix: header })
      if (header === "*** Update File:") {
        inUpdateBody = true
        if (lines[i + 1]?.startsWith("*** Move to:")) {
          const destination = lines[++i].slice("*** Move to:".length).trim()
          if (!destination) return undefined
          paths.push({ path: destination, line: i, prefix: "*** Move to:" })
        }
      }
    } else if (
      line.trimStart().startsWith("***") &&
      !["*** Begin Patch", "*** End Patch", "*** End of File"].includes(line.trim())
    ) {
      // Includes indented headers: the executor does not classify them, so fail closed.
      return undefined
    }
  }
  return { field, lines, paths }
}

function writeTargets(args: Record<string, unknown>) {
  const paths = WRITE_PATH_FIELDS.flatMap((field) => {
    const value = args[field]
    return typeof value === "string" && value.length > 0 ? [{ field, path: value }] : []
  })
  if (paths.length === 0) return undefined
  if (typeof args.rename === "string" && args.rename.length > 0) {
    paths.push({ field: "rename", path: args.rename })
  }
  return { paths }
}

function blockedWriteError(path: string): Error {
  return new Error(
    `[${HOOK_NAME}] Prometheus is a planning agent. File operations restricted to .omo/*.md plan files only. ` +
      `Do NOT route this change through a subagent either - delegated implementation is still implementation. ` +
      `Record the intended change as a todo in the plan; implementation starts only when the user runs /ulw-execute. ` +
      `Attempted to modify: ${path}.`,
  )
}

function replaceInput(
  event: ExecuteBeforeEvent,
  current: Record<string, unknown>,
  replacements: Record<string, unknown>,
) {
  if (!Object.entries(replacements).some(([field, value]) => current[field] !== value)) return
  event.input = { ...current, ...replacements }
}

export async function registerPrometheusMdOnlyGuard(
  ctx: Pick<Plugin.Context, "location" | "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME) || ctx.location.workspaceID) return
  const directory = ctx.location.directory
  let active = true

  const registration = await ctx.tool.hook("execute.before", (event) => {
    if (!active || !isPrometheusAgent(event.agent)) return
    const toolName = event.tool
    const agentName = String(event.agent)

    if (TASK_TOOLS.includes(toolName)) {
      if (!isPlainRecord(event.input) || typeof event.input.prompt !== "string") return
      const prompt = event.input.prompt
      if (prompt.length > 0 && !prompt.includes(PLANNING_CONTEXT_OPEN)) {
        event.input = { ...event.input, prompt: PLANNING_CONSULT_WARNING + prompt }
        log(`[${HOOK_NAME}] Injected planning warning to ${toolName}`, {
          sessionID: event.sessionID,
          tool: toolName,
          agent: agentName,
        })
      }
      return
    }

    const isPatchTool = PATCH_TOOLS.includes(toolName) || toolName === "patch"
    if (!isPatchTool && !BLOCKED_TOOLS.includes(toolName)) return
    if (!isPlainRecord(event.input)) {
      throw blockedWriteError("(unrecognized file argument)")
    }
    const args = event.input
    const deny = (path: string): Error => {
      log(`[${HOOK_NAME}] Blocked: Prometheus can only write to .omo/*.md`, {
        sessionID: event.sessionID,
        tool: toolName,
        filePath: path,
        agent: agentName,
      })
      return blockedWriteError(path)
    }

    if (isPatchTool) {
      const patch = patchedPaths(args)
      if (!patch) throw deny("(unrecognized file argument)")
      const resolved = patch.paths.map((target) => {
        const mode: "entry" | "content" =
          target.prefix === "*** Delete File:" ||
          (target.prefix === "*** Update File:" && patch.lines[target.line + 1]?.startsWith("*** Move to:"))
            ? "entry"
            : "content"
        return { target, mode, path: resolveAllowedFile(target.path, directory, mode) }
      })
      for (const entry of resolved) {
        if (
          entry.path === undefined ||
          (entry.mode === "entry" && resolveAllowedFile(entry.target.path, directory) === undefined)
        ) {
          throw deny(entry.target.path)
        }
      }
      const lines = [...patch.lines]
      for (const entry of resolved) {
        if (entry.path === undefined) throw deny(entry.target.path)
        if (/[\r\n]/.test(entry.path) || entry.path.trim() !== entry.path) throw deny(entry.target.path)
        lines[entry.target.line] = entry.target.prefix + " " + entry.path
      }
      const rewritten = lines.join("\n")
      const original = args[patch.field] as string
      const executableTargets = (text: string) =>
        parsePatch(text).hunks.flatMap((hunk) => [
          {
            prefix: `*** ${hunk.type === "add" ? "Add" : hunk.type === "delete" ? "Delete" : "Update"} File:`,
            path: hunk.path,
          },
          ...(hunk.type === "update" && hunk.move_path !== undefined
            ? [{ prefix: "*** Move to:", path: hunk.move_path }]
            : []),
        ])
      let executedRewritten: ReturnType<typeof executableTargets>
      try {
        executedRewritten = executableTargets(rewritten)
        executableTargets(original)
      } catch {
        throw deny("(unrepresentable patch)")
      }
      const matchesAuthorized = (executed: ReturnType<typeof executableTargets>) =>
        executed.length === resolved.length &&
        executed.every((entry, index) => {
          const allowed = resolved[index]
          return allowed !== undefined && entry.prefix === allowed.target.prefix && entry.path === allowed.path
        })
      if (!matchesAuthorized(executedRewritten)) throw deny("(patch target round trip)")
      // Stock 2.5.1 requires a spaced header even when the input path is already canonical.
      const value = rewritten
      try {
        replaceInput(event, args, { [patch.field]: value })
      } catch {
        throw deny("(immutable tool arguments)")
      }
      if (!isPlainRecord(event.input) || event.input[patch.field] !== value) {
        throw deny("(tool arguments did not reach execution)")
      }
      log(`[${HOOK_NAME}] Allowed: .omo/*.md write permitted`, {
        sessionID: event.sessionID,
        tool: toolName,
        filePath: resolved[0]?.target.path ?? "",
        agent: agentName,
      })
      return
    }

    const targets = writeTargets(args)
    if (!targets) throw deny("(unrecognized file argument)")
    const mode: "entry" | "content" = args.delete === true || typeof args.rename === "string" ? "entry" : "content"
    const resolved = targets.paths.map((target) => ({
      target,
      mode,
      path: resolveAllowedFile(target.path, directory, mode),
    }))
    for (const entry of resolved) {
      if (
        entry.path === undefined ||
        (entry.mode === "entry" && resolveAllowedFile(entry.target.path, directory) === undefined)
      ) {
        throw deny(entry.target.path)
      }
    }
    const replacements: Record<string, string> = {}
    for (const entry of resolved) {
      if (entry.path === undefined) throw deny(entry.target.path)
      replacements[entry.target.field] = entry.path
    }
    try {
      replaceInput(event, args, replacements)
    } catch {
      throw deny("(immutable tool arguments)")
    }
    for (const [field, value] of Object.entries(replacements)) {
      if (!isPlainRecord(event.input) || event.input[field] !== value) {
        throw deny("(tool arguments did not reach execution)")
      }
    }
    log(`[${HOOK_NAME}] Allowed: .omo/*.md write permitted`, {
      sessionID: event.sessionID,
      tool: toolName,
      filePath: targets.paths[0]?.path ?? "",
      agent: agentName,
    })
  })

  return async () => {
    active = false
    await registration.dispose()
  }
}
