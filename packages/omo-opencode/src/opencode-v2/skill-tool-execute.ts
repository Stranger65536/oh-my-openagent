import { dirname } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Result, ToolContext } from "@opencode/plugin/promise/tool"
import {
  loadAuthorizedSkill,
  resolveSkillDescriptor,
} from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-descriptor-resolver"
import { matchCommandByName } from "@oh-my-opencode/skills-loader-core/skill/skill-matcher"
import type { OhMyOpenCodeConfig } from "../config"
import type { LoadedSkill } from "../features/opencode-skill-loader/types"
import type { SkillMcpManager } from "../features/skill-mcp-manager"
import { formatMcpCapabilities } from "../tools/skill/mcp-capability-formatter"
import { buildSkillPreviewCatalog } from "./skill-descriptor-catalog"
import { loadPreviewSkillBody } from "./skill-tool-body"
import { discoverSkillToolCommands, executeSkillToolCommand } from "./skill-tool-commands"
import { activeSkillNames } from "./skill-tool-description"

export type SkillToolExecuteDeps = {
  readonly directory: string
  readonly config: OhMyOpenCodeConfig
  readonly permission: Plugin.Context["permission"] | undefined
  readonly mcpManager?: SkillMcpManager
}

function indeterminateError(originalName: string): Error {
  return new Error(
    `Skill "${originalName}" could not be resolved: descriptor metadata is incomplete; no skill body was read.`,
  )
}

function notFoundError(availableNames: readonly string[], originalName: string, requestedName: string): Error {
  const normalized = requestedName.toLowerCase()
  const partial = availableNames.filter((name) => name.toLowerCase().includes(normalized))
  if (partial.length > 0) {
    return new Error(`Skill or command "${originalName}" not found. Did you mean: ${partial.join(", ")}?`)
  }
  return new Error(`Skill or command "${originalName}" not found. Available: ${availableNames.join(", ") || "none"}`)
}

async function assertSkillPermission(
  permission: Plugin.Context["permission"] | undefined,
  context: ToolContext,
  name: string,
): Promise<void> {
  if (typeof permission?.assert !== "function") throw new Error("skill permission unavailable")
  await permission.assert({
    sessionID: context.sessionID,
    agent: context.agent,
    action: "skill",
    resources: [name],
    save: [name],
    metadata: { skill: name },
    source: { type: "tool", messageID: context.messageID, id: context.id },
  })
}

export async function executeOmoSkill(
  args: { readonly name: string; readonly user_message?: string },
  context: ToolContext,
  deps: SkillToolExecuteDeps,
): Promise<Result> {
  const requestedName = args.name.replace(/^\//, "")
  const initialCatalog = buildSkillPreviewCatalog(deps.directory, deps.config)
  const initial = resolveSkillDescriptor(initialCatalog.snapshot, requestedName)
  if (initial.kind === "indeterminate") throw indeterminateError(args.name)
  if (initial.kind !== "selected") {
    const commands = discoverSkillToolCommands(deps.directory, deps.config)
    const matchedCommand = matchCommandByName(commands, requestedName)
    if (matchedCommand) {
      const content = await executeSkillToolCommand(matchedCommand, args.user_message)
      const directory = matchedCommand.path ? dirname(matchedCommand.path) : deps.directory
      return { content, output: { directory, content } }
    }
    const available = [...activeSkillNames(initialCatalog), ...commands.map((command) => `/${command.name}`)]
    throw notFoundError(available, args.name, requestedName)
  }
  const selected = initial.descriptor
  let baseDir: string | undefined
  let loadedSkill: LoadedSkill | undefined
  const loaded = await loadAuthorizedSkill(
    { name: requestedName, location: deps.directory, agent: String(context.agent) },
    {
      readSnapshot: (location) =>
        location === deps.directory ? buildSkillPreviewCatalog(deps.directory, deps.config).snapshot : undefined,
      async loadBody(binding) {
        const body = await loadPreviewSkillBody(initialCatalog, binding.descriptor)
        baseDir = body.baseDir
        loadedSkill = body.skill
        return body.output
      },
    },
    async (binding): Promise<"allow"> => {
      await assertSkillPermission(deps.permission, context, binding.descriptor.name)
      return "allow"
    },
  )
  if (loaded.kind === "loaded") {
    let content = loaded.body
    if (loadedSkill?.mcpConfig && deps.mcpManager && context.sessionID) {
      const mcpInfo = await formatMcpCapabilities(loadedSkill, deps.mcpManager, context.sessionID, deps.directory)
      if (mcpInfo) content = `${content}\n${mcpInfo}`
    }
    const directory = baseDir ?? deps.directory
    return { content, output: { directory, content } }
  }
  if (loaded.kind === "denied") {
    throw new Error(`Skill "${selected.name}" is restricted to agent "${selected.owner ?? ""}"`)
  }
  if (loaded.kind === "indeterminate") throw indeterminateError(args.name)
  if (loaded.kind === "stale") {
    throw new Error(`Skill "${args.name}" changed during authorization; no skill body was read.`)
  }
  const commands = discoverSkillToolCommands(deps.directory, deps.config)
  const available = [...activeSkillNames(initialCatalog), ...commands.map((command) => `/${command.name}`)]
  throw notFoundError(available, args.name, requestedName)
}
