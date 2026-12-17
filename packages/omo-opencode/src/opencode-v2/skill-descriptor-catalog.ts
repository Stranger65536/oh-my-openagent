import { statSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { isWithinProject } from "@oh-my-opencode/utils"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { resolveActiveBuiltinSkills, type BuiltinSkill } from "@oh-my-opencode/skills-loader-core/builtin-skills"
import { getSkillSourceProvenance } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/config-source-discovery"
import { normalizeSkillsConfig } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/merger/skills-config-normalizer"
import { collectDisabledSkillAliases } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-disable-config"
import { skillProvenance } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-provenance"
import type {
  SkillDescriptor,
  SkillDescriptorRow,
  SkillDescriptorSnapshot,
} from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-descriptor-resolver"
import type { OhMyOpenCodeConfig } from "../config"
import type { SkillDefinition } from "../config/schema"
import { getSystemMcpServerNames } from "../features/claude-code-mcp-loader"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { readSkillFileMetadata, type SkillFileSource } from "./skill-descriptor-file-scan"
import { scanFileBackedSkillSources } from "./skill-descriptor-source-roots"

export type SkillPreviewSource =
  | { readonly kind: "builtin"; readonly name: string; readonly builtin: BuiltinSkill }
  | {
      readonly kind: "config"
      readonly name: string
      readonly entry: SkillDefinition
      readonly hasFrom: boolean
      readonly description?: string
    }
  | SkillFileSource

export type SkillPreviewCatalog = {
  readonly directory: string
  readonly config: OhMyOpenCodeConfig
  readonly snapshot: SkillDescriptorSnapshot
  readonly sources: ReadonlyMap<string, SkillPreviewSource>
  readonly overlays: ReadonlyMap<string, SkillDefinition>
}

function resolveConfigFromPath(from: string, directory: string): string {
  let filePath = from
  if (filePath.startsWith("{file:") && filePath.endsWith("}")) filePath = filePath.slice(6, -1)
  if (filePath.startsWith("~/")) return join(userHomeDir(), filePath.slice(2))
  if (isAbsolute(filePath)) return filePath
  return resolve(directory, filePath)
}

function buildConfigRows(
  directory: string,
  config: OhMyOpenCodeConfig,
  sources: Map<string, SkillPreviewSource>,
  overlays: Map<string, SkillDefinition>,
  ownerOverrides: Map<string, string>,
): SkillDescriptorRow[] {
  const normalized = normalizeSkillsConfig(config.skills)
  const provenance = getSkillSourceProvenance(config.skills) ?? skillProvenance(directory, "project")
  const rows: SkillDescriptorRow[] = []
  for (const [name, entry] of Object.entries(normalized.entries)) {
    if (typeof entry === "boolean" || entry.disable === true) continue
    const hasFrom = Boolean(entry.from)
    const hasTemplate = Boolean(entry.template)
    if (hasFrom) {
      const filePath = resolveConfigFromPath(entry.from ?? "", directory)
      if (!isWithinProject(filePath, directory)) continue
      let stat
      try {
        stat = statSync(filePath)
      } catch {
        continue
      }
      if (!stat.isFile()) continue
      let metadata
      try {
        metadata = readSkillFileMetadata(filePath, name, provenance)
      } catch (error) {
        log("[opencode-v2] skill config entry metadata unreadable; failing closed", {
          name,
          errorType: errorType(error),
        })
        rows.push({ kind: "unresolved", name })
        continue
      }
      const owner = typeof entry.agent === "string" && entry.agent.length > 0 ? entry.agent : metadata.owner
      const sourceId = `config:${name}`
      rows.push({
        kind: "config-entry",
        name,
        scope: "config",
        ...(owner ? { owner } : {}),
        sourceId,
        revision: metadata.revision,
      })
      sources.set(sourceId, {
        kind: "config",
        name,
        entry,
        hasFrom: true,
        ...(metadata.description ? { description: metadata.description } : {}),
      })
      continue
    }
    if (hasTemplate) {
      const sourceId = `config:${name}`
      rows.push({
        kind: "config-entry",
        name,
        scope: "config",
        ...(typeof entry.agent === "string" && entry.agent.length > 0 ? { owner: entry.agent } : {}),
        sourceId,
        revision: "inline",
      })
      sources.set(sourceId, { kind: "config", name, entry, hasFrom: false })
      continue
    }
    if (typeof entry.agent === "string" && entry.agent.length > 0) ownerOverrides.set(name, entry.agent)
    overlays.set(name, entry)
  }
  return rows
}

export function buildSkillPreviewCatalog(directory: string, config: OhMyOpenCodeConfig): SkillPreviewCatalog {
  const browserProvider = config.browser_automation_engine?.provider ?? "playwright"
  const disabled = collectDisabledSkillAliases(config)
  const normalized = normalizeSkillsConfig(config.skills)
  const sources = new Map<string, SkillPreviewSource>()
  const overlays = new Map<string, SkillDefinition>()
  const ownerOverrides = new Map<string, string>()
  const builtinRows: SkillDescriptor[] = resolveActiveBuiltinSkills({
    browserProvider,
    disabledSkills: disabled,
    teamModeEnabled: config.team_mode?.enabled ?? false,
    playwrightMcpArgs: config.browser_automation_engine?.playwright_mcp_args,
    systemMcpNames: getSystemMcpServerNames(),
  }).map((builtin) => {
    const sourceId = `builtin:${builtin.name}`
    sources.set(sourceId, { kind: "builtin", name: builtin.name, builtin })
    return {
      kind: "builtin",
      name: builtin.name,
      scope: "builtin",
      ...(builtin.agent ? { owner: builtin.agent } : {}),
      sourceId,
      revision: "builtin",
    }
  })
  const configRows = buildConfigRows(directory, config, sources, overlays, ownerOverrides)
  const scanned = scanFileBackedSkillSources(directory, config)
  for (const [sourceId, source] of scanned.sources) sources.set(sourceId, source)
  const complete = scanned.complete
  const baseRows = [...builtinRows, ...configRows, ...scanned.rows]
  const snapshot: SkillDescriptorSnapshot = {
    location: directory,
    generation: JSON.stringify({
      location: directory,
      complete,
      base: { complete, rows: baseRows },
      disabled: [...disabled].sort(),
      enable: normalized.enable,
      browserProvider,
      ownerOverrides: [...ownerOverrides.entries()],
    }),
    base: { complete, rows: baseRows },
    native: { complete: true, rows: [] },
    disabled,
    enable: normalized.enable,
    ownerOverrides,
    browserProvider,
  }
  return { directory, config, snapshot, sources, overlays }
}

export function previewSourceById(
  catalog: SkillPreviewCatalog,
  descriptor: SkillDescriptor,
): SkillPreviewSource | undefined {
  return catalog.sources.get(descriptor.sourceId)
}

export function previewSourceDescription(source: SkillPreviewSource): string {
  if (source.kind === "builtin") return `(opencode - Skill) ${source.builtin.description}`
  if (source.kind === "file") return `(${source.scope} - Skill) ${source.description}`
  return `(config - Skill) ${source.entry.description || source.description || ""}`
}

export function previewSourceProvenance(config: OhMyOpenCodeConfig) {
  return getSkillSourceProvenance(config.skills)
}
