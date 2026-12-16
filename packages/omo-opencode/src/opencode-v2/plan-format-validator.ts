import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { sep } from "node:path"
import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { Result, ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { getPlanProgress } from "../features/boulder-state/storage"
import {
  analyzeStructuredSections,
  buildEffortWarning,
  buildWarning,
  isPlanFilePath,
  normalizePlanEffort,
  resolvePlanWritePaths,
} from "../hooks/plan-format-validator/format"
import { resolveAllowedFile } from "../hooks/prometheus-md-only/path-policy"
import { parsePatch } from "../hooks/prometheus-md-only/vendor/opencode-patch-parser"
import { log } from "../shared/logger"
import { isStrictlyInsidePath } from "../shared/strictly-inside-path"
import { resolveFileWritePath } from "../shared/resolve-file-write-path"
import { toolResultText } from "./tool-result-text"

const HOOK_NAME = "plan-format-validator"
const WARNING_MARKER = "<plan-format-warning>"
const PLAN_SEGMENT = /(?:^|[/\\])\.omo[/\\]plans(?=[/\\])/gi

type CompletedEvent = Extract<ToolHooks["execute.after"], { status: "completed" }>

function resolvePlanFile(filePath: string, workspaceRoot: string): string | undefined {
  if (typeof filePath !== "string" || !isPlanFilePath(filePath)) return undefined
  const allowed = resolveAllowedFile(filePath, workspaceRoot, "content")
  if (allowed === undefined) return undefined
  try {
    const input = filePath.replace(/\\/g, sep)
    const match = [...input.matchAll(PLAN_SEGMENT)].at(-1)
    if (match === undefined) return undefined
    const plansRoot = resolveFileWritePath(input.slice(0, match.index + match[0].length), workspaceRoot)
    return isStrictlyInsidePath(allowed, plansRoot) ? allowed : undefined
  } catch {
    return undefined
  }
}

function patchPlanPaths(input: Record<string, unknown>): string[] {
  if (typeof input.patchText !== "string") return []
  try {
    const paths: string[] = []
    for (const hunk of parsePatch(input.patchText).hunks) {
      if (hunk.type === "delete") continue
      if (hunk.type === "update" && hunk.move_path !== undefined) {
        paths.push(hunk.move_path)
      } else {
        paths.push(hunk.path)
      }
    }
    return paths
  } catch {
    return []
  }
}

function appendWarning(result: Result, suffix: string): Result | undefined {
  const { content } = result
  if (typeof content === "string") return { ...result, content: `${content}${suffix}` }
  if (Array.isArray(content)) {
    let index = content.length - 1
    while (index >= 0 && content[index]?.type !== "text") index -= 1
    if (index >= 0) {
      return {
        ...result,
        content: content.map((part, current) =>
          current === index && part.type === "text" ? { ...part, text: `${part.text}${suffix}` } : part,
        ),
      }
    }
    return { ...result, content: [...content, { type: "text", text: suffix }] }
  }
  if (typeof result.output === "string") return { ...result, output: `${result.output}${suffix}` }
  if (isPlainRecord(result.output) && typeof result.output.output === "string") {
    return { ...result, output: { ...result.output, output: `${result.output.output}${suffix}` } }
  }
  return undefined
}

function processResolvedPlan(event: CompletedEvent, filePath: string, resolvedPath: string): string {
  let content: string
  try {
    content = readFileSync(resolvedPath, "utf-8")
  } catch {
    return ""
  }

  let suffix = ""
  const effort = normalizePlanEffort(content)
  if (effort !== null) {
    content = effort.content
    try {
      writeFileSync(resolvedPath, content, "utf-8")
    } catch (error) {
      log(`[${HOOK_NAME}] Plan ${filePath}: Effort normalization skipped`, {
        sessionID: event.sessionID,
        filePath,
        error: String(error),
      })
      return ""
    }
    log(`[${HOOK_NAME}] Plan ${filePath}: Effort "${effort.original}" normalized to ${effort.band}`, {
      sessionID: event.sessionID,
      filePath,
    })
    suffix += buildEffortWarning(effort)
  }

  const formatStats = analyzeStructuredSections(content)
  if (!formatStats.recognized) return suffix

  const progress = getPlanProgress(resolvedPath)
  const parsedCount = progress.total
  if (!formatStats.hasEmptySection && !formatStats.hasMalformedRows) return suffix

  log(`[${HOOK_NAME}] Plan ${filePath}: ${parsedCount}/${formatStats.rawCount} tasks parsed`, {
    sessionID: event.sessionID,
    filePath,
    rawCount: formatStats.rawCount,
    parsedCount,
  })
  return suffix + buildWarning(formatStats.rawCount, parsedCount, formatStats.hasEmptySection)
}

export async function registerPlanFormatValidator(
  ctx: Pick<Plugin.Context, "location" | "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME) || ctx.location.workspaceID) return

  const directory = ctx.location.directory
  let active = true
  const registration = await ctx.tool.hook("execute.after", (event) => {
    if (!active || event.status !== "completed") return
    if (!isPlainRecord(event.input)) return
    const current = toolResultText(event.result)
    if (current === undefined || current.includes(WARNING_MARKER)) return

    let candidates: string[]
    if (event.tool.toLowerCase() === "patch") {
      candidates = patchPlanPaths(event.input)
    } else {
      candidates = resolvePlanWritePaths(event.tool, event.input)
    }
    if (candidates.length === 0) return

    const seen = new Set<string>()
    let suffix = ""
    for (const candidate of candidates) {
      const resolvedPath = resolvePlanFile(candidate, directory)
      if (!resolvedPath || seen.has(resolvedPath) || !existsSync(resolvedPath)) continue
      seen.add(resolvedPath)
      suffix += processResolvedPlan(event, candidate, resolvedPath)
    }
    if (!suffix) return
    const next = appendWarning(event.result, suffix)
    if (next !== undefined) event.result = next
  })

  return async () => {
    active = false
    await registration.dispose()
  }
}
