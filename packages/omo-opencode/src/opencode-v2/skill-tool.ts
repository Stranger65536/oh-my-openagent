import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import type { SkillMcpManager } from "../features/skill-mcp-manager"
import { buildSkillPreviewCatalog } from "./skill-descriptor-catalog"
import { buildSkillToolDescription } from "./skill-tool-description"
import { discoverSkillToolCommands } from "./skill-tool-commands"
import { executeOmoSkill } from "./skill-tool-execute"
import { createSkillMcpManager, registerSkillMcpTool } from "./skill-mcp-tool"
import {
  NATIVE_SKILL_INPUT_SCHEMA,
  SKILL_TOOL_EDITOR_INPUT_SCHEMA,
  SKILL_TOOL_MODEL_INPUT_SCHEMA,
  SKILL_TOOL_NAME,
  isOmoSkillAgent,
} from "./skill-tool-schema"

type SkillRegistration = { dispose(): Promise<void> | void }

function skillNameArgs(input: unknown): { name: string; user_message?: string } | undefined {
  if (!input || typeof input !== "object") return undefined
  const record = input as Record<string, unknown>
  if (typeof record.name !== "string") return undefined
  return typeof record.user_message === "string"
    ? { name: record.name, user_message: record.user_message }
    : { name: record.name }
}

function applyModelSchema(event: SessionContext, description: string): void {
  const skill = event.tools[SKILL_TOOL_NAME]
  if (!skill) return
  if (!isOmoSkillAgent(String(event.agent))) {
    skill.input = NATIVE_SKILL_INPUT_SCHEMA
    return
  }
  skill.description = description
  skill.input = SKILL_TOOL_MODEL_INPUT_SCHEMA
}

export type SkillToolDeps = {
  readonly mcpManager?: SkillMcpManager
}

export async function registerSkillTool(
  ctx: Pick<Plugin.Context, "location" | "tool" | "session" | "permission">,
  config: OhMyOpenCodeConfig | undefined,
  deps: SkillToolDeps = {},
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return undefined
  if (config.disabled_tools?.includes(SKILL_TOOL_NAME)) return undefined
  const directory = ctx.location.directory
  const registrations: SkillRegistration[] = []
  let active = true
  let disposed = false

  const dispose = async () => {
    if (disposed) return
    disposed = true
    active = false
    const results = await Promise.allSettled(
      registrations.splice(0).map(async (registration) => registration.dispose()),
    )
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 skill tool cleanup failed")
  }

  try {
    const toolRegistration = await ctx.tool.transform((editor) => {
      if (!active) return
      const stockSkill = editor.list().find((tool) => tool.name === SKILL_TOOL_NAME)
      if (!stockSkill) return
      editor.update(stockSkill.id, (draft) => {
        const nativeExecute = draft.execute
        draft.input = SKILL_TOOL_EDITOR_INPUT_SCHEMA
        draft.execute = async (input, context) => {
          const args = skillNameArgs(input)
          if (args && active && isOmoSkillAgent(String(context.agent))) {
            return executeOmoSkill(args, context, {
              directory,
              config,
              permission: ctx.permission,
              ...(deps.mcpManager === undefined ? {} : { mcpManager: deps.mcpManager }),
            })
          }
          return nativeExecute(input, context)
        }
      })
    })
    registrations.push(toolRegistration)
    const contextRegistration = await ctx.session.hook("context", (event) => {
      if (!active || !event.tools[SKILL_TOOL_NAME]) return
      const description = isOmoSkillAgent(String(event.agent))
        ? buildSkillToolDescription(
            buildSkillPreviewCatalog(directory, config),
            discoverSkillToolCommands(directory, config),
          )
        : ""
      applyModelSchema(event, description)
    })
    registrations.push(contextRegistration)
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 skill tool setup and cleanup failed")
    }
    throw error
  }
}

type SkillPreviewContext = Pick<Plugin.Context, "location" | "tool" | "session" | "permission"> &
  Partial<Pick<Plugin.Context, "event">>

export async function registerSkillPreview(
  ctx: SkillPreviewContext,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return undefined
  const manager = createSkillMcpManager()
  const cleanups: Plugin.Cleanup[] = []
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    const results = await Promise.allSettled([
      ...cleanups.splice(0).map(async (cleanup) => cleanup()),
      manager.disconnectAll(),
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 skill preview cleanup failed")
  }
  try {
    const skillCleanup = await registerSkillTool(ctx, config, { mcpManager: manager })
    if (skillCleanup) cleanups.push(skillCleanup)
    const mcpCleanup = await registerSkillMcpTool(ctx, config, { manager })
    if (mcpCleanup) cleanups.push(mcpCleanup)
    if (cleanups.length === 0) {
      await manager.disconnectAll()
      return undefined
    }
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 skill preview setup and cleanup failed")
    }
    throw error
  }
}
