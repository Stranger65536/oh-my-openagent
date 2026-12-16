import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

import type { PluginInput } from "@opencode-ai/plugin"

import { getPlanProgress } from "../../features/boulder-state/storage"
import { log } from "../../shared/logger"
import {
  analyzeStructuredSections,
  buildEffortWarning,
  buildWarning,
  isPlanFilePath,
  isPlanWrite,
  normalizePlanEffort,
} from "./format"

/**
 * Programmatic plan format validator.
 *
 * After any agent writes to a `.omo/plans/*.md` file, compares the
 * raw top-level checkbox count against `getPlanProgress()` to detect
 * malformed task labels. Warns the agent when some or all tasks
 * will be skipped by the progress counter.
 */
export function createPlanFormatValidatorHook(_ctx: PluginInput) {
  return {
    "tool.execute.after": async (
      input: { tool: string; sessionID: string; callID: string; args?: Record<string, unknown> },
      output: { title: string; output: string; metadata: unknown },
    ): Promise<void> => {
      if (!input.args) return
      if (typeof output.output !== "string") return
      if (output.output.includes("<plan-format-warning>")) return

      const filePath = isPlanWrite(input.tool, input.args)
      if (!filePath) return
      if (!isPlanFilePath(filePath)) return

      const resolvedPath = resolve(_ctx.directory, filePath)
      if (!existsSync(resolvedPath)) return

      let content = readFileSync(resolvedPath, "utf-8")
      const effort = normalizePlanEffort(content)
      if (effort !== null) {
        content = effort.content
        writeFileSync(resolvedPath, content, "utf-8")
        log(`[plan-format-validator] Plan ${filePath}: Effort "${effort.original}" normalized to ${effort.band}`, {
          sessionID: input.sessionID,
          filePath,
        })
        output.output = `${output.output}${buildEffortWarning(effort)}`
      }

      const formatStats = analyzeStructuredSections(content)
      if (!formatStats.recognized) return

      const progress = getPlanProgress(resolvedPath)
      const parsedCount = progress.total

      if (!formatStats.hasEmptySection && !formatStats.hasMalformedRows) return

      log(`[plan-format-validator] Plan ${filePath}: ${parsedCount}/${formatStats.rawCount} tasks parsed`, {
        sessionID: input.sessionID,
        filePath,
        rawCount: formatStats.rawCount,
        parsedCount,
      })

      output.output = `${output.output}${buildWarning(formatStats.rawCount, parsedCount, formatStats.hasEmptySection)}`
    },
  }
}
