import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { builtinToLoadedSkill } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/merger/builtin-skill-converter"
import { readMcpJsonFromDirChecked } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-mcp-config"
import type { OhMyOpenCodeConfig } from "../config"
import type { LoadedSkill } from "../features/opencode-skill-loader/types"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { buildSkillPreviewCatalog, previewSourceById, type SkillPreviewCatalog } from "./skill-descriptor-catalog"
import { readSkillFileMetadata, type SkillFileSource } from "./skill-descriptor-file-scan"
import { listActiveSkillDescriptors } from "./skill-tool-description"

function hasMcp(config: LoadedSkill["mcpConfig"]): boolean {
  return config !== undefined && Object.keys(config).length > 0
}

function loadFileSkillMetadata(descriptorName: string, source: SkillFileSource): LoadedSkill | undefined {
  try {
    const metadata = readSkillFileMetadata(source.path, source.defaultName, source.provenance)
    const directory = dirname(source.path)
    const sidecar = readMcpJsonFromDirChecked(directory, source.provenance)
    const mcpConfig = sidecar ?? metadata.mcpConfig
    if (!hasMcp(mcpConfig)) return undefined
    const sidecarPath = join(directory, "mcp.json")
    const mcpSourcePath = sidecar && existsSync(sidecarPath) ? sidecarPath : source.path
    return {
      name: descriptorName,
      provenance: source.provenance,
      mcpSourcePath,
      path: source.path,
      resolvedPath: source.resolvedPath,
      definition: {
        name: descriptorName,
        description: `(${source.scope} - Skill) ${metadata.description}`,
        template: "",
      },
      scope: source.scope,
      ...(metadata.license === undefined ? {} : { license: metadata.license }),
      ...(metadata.compatibility === undefined ? {} : { compatibility: metadata.compatibility }),
      mcpConfig,
    }
  } catch (error) {
    log("[opencode-v2] skill MCP metadata unreadable; skipping skill", {
      name: descriptorName,
      errorType: errorType(error),
    })
    return undefined
  }
}

// Descriptor metadata only: no skill body is read while resolving skill_mcp servers.
export function loadPreviewMcpSkillsFromCatalog(catalog: SkillPreviewCatalog): LoadedSkill[] {
  const skills: LoadedSkill[] = []
  for (const descriptor of listActiveSkillDescriptors(catalog)) {
    const source = previewSourceById(catalog, descriptor)
    if (!source) continue
    if (source.kind === "builtin") {
      const loaded = builtinToLoadedSkill(source.builtin)
      if (hasMcp(loaded.mcpConfig)) skills.push(loaded)
      continue
    }
    // V1 config entries (inline template or from:) never expose skill-embedded MCP configs.
    if (source.kind === "config") continue
    const loaded = loadFileSkillMetadata(descriptor.name, source)
    if (loaded) skills.push(loaded)
  }
  return skills
}

export function loadPreviewMcpSkills(directory: string, config: OhMyOpenCodeConfig): LoadedSkill[] {
  return loadPreviewMcpSkillsFromCatalog(buildSkillPreviewCatalog(directory, config))
}
