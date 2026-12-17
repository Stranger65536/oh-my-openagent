import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import type { LoadedSkill } from "../features/opencode-skill-loader/types"
import { SkillMcpManager } from "../features/skill-mcp-manager"
import { log } from "../shared/logger"
import { createSkillMcpTool } from "../tools/skill-mcp"
import { toPreviewTool } from "./preview-tool"
import { loadPreviewMcpSkills } from "./skill-mcp-metadata"

export const SKILL_MCP_TOOL_NAME = "skill_mcp"

export type SkillMcpToolDeps = {
  readonly manager?: SkillMcpManager
  readonly getLoadedSkills?: () => LoadedSkill[] | Promise<LoadedSkill[]>
}

// shortcut: stock OpenCode 2.5.1 exposes no plugin client or merged-config query, so V1's
// permission.skill=deny skill_mcp disable shim and /omo-mcp-env-grant command stay V1-only;
// upgrade when V2 exposes tool config or command-config parity.
export function createSkillMcpManager(): SkillMcpManager {
  return new SkillMcpManager({
    onEnvironmentNotice: (message) => log(`[opencode-v2] ${message}`),
  })
}

type SkillMcpToolContext = Pick<Plugin.Context, "location" | "tool"> & Partial<Pick<Plugin.Context, "event">>

export async function registerSkillMcpTool(
  ctx: SkillMcpToolContext,
  config: OhMyOpenCodeConfig | undefined,
  deps: SkillMcpToolDeps = {},
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return
  if (config.disabled_tools?.includes(SKILL_MCP_TOOL_NAME)) return

  const directory = ctx.location.directory
  const workspaceID = ctx.location.workspaceID
  const manager = deps.manager ?? createSkillMcpManager()
  const ownsManager = deps.manager === undefined
  const definition = createSkillMcpTool({
    manager,
    getLoadedSkills: deps.getLoadedSkills ?? (() => loadPreviewMcpSkills(directory, config)),
  })
  const tool = toPreviewTool(SKILL_MCP_TOOL_NAME, definition, directory)
  const stop = new AbortController()
  let active = true
  let disposed = false
  let watching: Promise<void> | undefined
  let registration: { dispose(): Promise<void> | void } | undefined

  async function observe(): Promise<void> {
    const subscribe = ctx.event?.subscribe
    if (typeof subscribe !== "function") return
    try {
      for await (const event of subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (event.location && (event.location.directory !== directory || event.location.workspaceID !== workspaceID)) {
          continue
        }
        const sessionID = event.data?.sessionID
        if (typeof sessionID !== "string" || sessionID.length === 0) continue
        try {
          await manager.disconnectSession(sessionID)
        } catch (error) {
          if (active) {
            log("[opencode-v2] skill_mcp session disconnect failed", { sessionID, error: String(error) })
          }
        }
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log("[opencode-v2] skill_mcp session cleanup watcher stopped", { error: String(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    stop.abort()
    const results = await Promise.allSettled([
      watching,
      Promise.resolve().then(() => registration?.dispose()),
      ownsManager ? manager.disconnectAll() : undefined,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 skill_mcp cleanup failed")
  }

  try {
    watching = observe()
    registration = await ctx.tool.transform((editor) => {
      if (!active) return
      editor.add(tool)
    })
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 skill_mcp setup and cleanup failed")
    }
    throw error
  }
}
