import { formatCombinedDescription } from "../tools/skill/description-formatter"
import type { SkillInfo } from "../tools/skill/types"
import type { CommandInfo } from "../tools/slashcommand/types"
import type { SkillDescriptor } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-descriptor-resolver"
import { resolveSkillDescriptor } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-descriptor-resolver"
import type { SkillPreviewCatalog } from "./skill-descriptor-catalog"
import { previewSourceById, previewSourceDescription } from "./skill-descriptor-catalog"

function candidateNames(catalog: SkillPreviewCatalog): string[] {
  const names = new Set<string>()
  for (const row of catalog.snapshot.base.rows) {
    if (row.kind === "ineligible" || row.kind === "unresolved") continue
    names.add(row.name)
  }
  return [...names]
}

export function listActiveSkillDescriptors(catalog: SkillPreviewCatalog): SkillDescriptor[] {
  const active: SkillDescriptor[] = []
  const seenSources = new Set<string>()
  for (const name of candidateNames(catalog)) {
    const resolution = resolveSkillDescriptor(catalog.snapshot, name)
    if (resolution.kind !== "selected") continue
    if (seenSources.has(resolution.descriptor.sourceId)) continue
    seenSources.add(resolution.descriptor.sourceId)
    active.push(resolution.descriptor)
  }
  return active
}

export function activeSkillNames(catalog: SkillPreviewCatalog): string[] {
  return listActiveSkillDescriptors(catalog).map((descriptor) => descriptor.name)
}

function skillInfo(catalog: SkillPreviewCatalog, descriptor: SkillDescriptor): SkillInfo | undefined {
  const source = previewSourceById(catalog, descriptor)
  if (!source) return undefined
  const overlay = catalog.overlays.get(descriptor.name)
  const description = overlay?.description
    ? `(${descriptor.scope} - Skill) ${overlay.description}`
    : previewSourceDescription(source)
  const compatibility =
    overlay?.compatibility ??
    (source.kind === "builtin"
      ? source.builtin.compatibility
      : source.kind === "config"
        ? source.entry.compatibility
        : source.compatibility)
  const license =
    overlay?.license ??
    (source.kind === "builtin"
      ? source.builtin.license
      : source.kind === "config"
        ? source.entry.license
        : source.license)
  return {
    name: descriptor.name,
    description,
    scope: descriptor.scope,
    ...(license === undefined ? {} : { license }),
    ...(compatibility === undefined ? {} : { compatibility }),
  }
}

export function buildSkillToolDescription(catalog: SkillPreviewCatalog, commands: readonly CommandInfo[] = []): string {
  const infos = listActiveSkillDescriptors(catalog)
    .filter((descriptor) => descriptor.owner === undefined)
    .flatMap((descriptor) => {
      const info = skillInfo(catalog, descriptor)
      return info ? [info] : []
    })
  return formatCombinedDescription(infos, [...commands], { includeSkills: true })
}
