import { dirname } from "node:path"
import type { LoadedSkill } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/types"
import { builtinToLoadedSkill } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/merger/builtin-skill-converter"
import { configEntryToLoadedSkill } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/merger/config-skill-entry-loader"
import { loadSkillFromPath } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/loaded-skill-from-path"
import { injectGitMasterConfig } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/git-master-template-injection"
import { isGitSkillName } from "@oh-my-opencode/skills-loader-core/builtin-skills/skills/git-skill-metadata"
import type { SkillDescriptor } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-descriptor-resolver"
import { extractSkillBody } from "../tools/skill/skill-body"
import type { SkillPreviewCatalog } from "./skill-descriptor-catalog"
import { previewSourceById, previewSourceProvenance } from "./skill-descriptor-catalog"

export type PreviewSkillBody = {
  readonly body: string
  readonly baseDir: string
  readonly output: string
  readonly skill: LoadedSkill
}

async function materializeSkill(catalog: SkillPreviewCatalog, descriptor: SkillDescriptor): Promise<LoadedSkill> {
  const source = previewSourceById(catalog, descriptor)
  if (!source) throw new Error(`Skill "${descriptor.name}" could not be loaded`)
  if (source.kind === "builtin") return builtinToLoadedSkill(source.builtin)
  if (source.kind === "file") {
    const loaded = await loadSkillFromPath({
      skillPath: source.path,
      resolvedPath: source.resolvedPath,
      defaultName: source.defaultName,
      namePrefix: source.namePrefix,
      scope: source.scope,
      provenance: source.provenance,
    })
    if (!loaded) throw new Error(`Skill "${descriptor.name}" could not be loaded`)
    return loaded
  }
  const loaded = configEntryToLoadedSkill(
    source.name,
    source.entry,
    catalog.directory,
    previewSourceProvenance(catalog.config),
  )
  if (!loaded) throw new Error(`Skill "${descriptor.name}" could not be loaded`)
  return loaded
}

export async function loadPreviewSkillBody(
  catalog: SkillPreviewCatalog,
  descriptor: SkillDescriptor,
): Promise<PreviewSkillBody> {
  const loaded = await materializeSkill(catalog, descriptor)
  let body = await extractSkillBody(loaded)
  if (isGitSkillName(descriptor.name)) {
    body = injectGitMasterConfig(body, catalog.config.git_master)
  }
  const baseDir = loaded.path ? dirname(loaded.path) : loaded.resolvedPath || catalog.directory
  const output = [`## Skill: ${descriptor.name}`, "", `**Base directory**: ${baseDir}`, "", body].join("\n")
  return { body, baseDir, output, skill: loaded }
}
