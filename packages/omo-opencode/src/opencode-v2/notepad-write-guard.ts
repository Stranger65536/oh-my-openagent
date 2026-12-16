import { realpathSync } from "node:fs"
import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { isNotepadPath, resolveNotepadWritePaths } from "../hooks/notepad-write-guard/notepad-path"
import { parsePatch } from "../hooks/prometheus-md-only/vendor/opencode-patch-parser"
import { resolveFileWritePath } from "../shared/resolve-file-write-path"
import { isStrictlyInsidePath } from "../shared/strictly-inside-path"

const HOOK_NAME = "notepad-write-guard"

function refusal(filePath: string): Error {
  return new Error(
    `Refused: Write to ${filePath} is blocked because notepad files are append-only and Write would destroy history. Report the original Edit failure to the user and ask for guidance instead.`,
  )
}

function physicalNotepadPath(directory: string, filePath: string): boolean {
  try {
    const root = realpathSync.native(directory)
    const roots = [".omo/notepads", ".sisyphus/notepads"].map((relative) =>
      resolveFileWritePath(relative, directory, true),
    )
    const target = resolveFileWritePath(filePath, directory, true)
    return roots.some(
      (notepadRoot) => isStrictlyInsidePath(notepadRoot, root) && isStrictlyInsidePath(target, notepadRoot),
    )
  } catch {
    return false
  }
}

function isNotepadTarget(directory: string, filePath: string): boolean {
  return isNotepadPath(filePath) || physicalNotepadPath(directory, filePath)
}

function patchPaths(input: Record<string, unknown>): string[] {
  if (typeof input.patchText !== "string") return []
  try {
    return parsePatch(input.patchText).hunks.flatMap((hunk) =>
      hunk.type === "update" && hunk.move_path !== undefined ? [hunk.path, hunk.move_path] : [hunk.path],
    )
  } catch {
    return []
  }
}

function notepadWriteTarget(directory: string, tool: string, input: Record<string, unknown>): string | undefined {
  if (tool === "write") {
    return resolveNotepadWritePaths(input).find((filePath) => isNotepadTarget(directory, filePath))
  }
  if (tool === "patch") {
    return patchPaths(input).find((filePath) => isNotepadTarget(directory, filePath))
  }
  return undefined
}

export async function registerNotepadWriteGuard(
  ctx: Pick<Plugin.Context, "location" | "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME) || ctx.location.workspaceID) return

  const directory = ctx.location.directory
  let active = true
  const registration = await ctx.tool.hook("execute.before", (event) => {
    if (!active) return
    const tool = event.tool.toLowerCase()
    if (tool !== "write" && tool !== "patch") return
    if (!isPlainRecord(event.input)) return
    const filePath = notepadWriteTarget(directory, tool, event.input)
    if (filePath) throw refusal(filePath)
  })

  return async () => {
    active = false
    await registration.dispose()
  }
}
