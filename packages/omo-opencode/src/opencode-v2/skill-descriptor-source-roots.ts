import { join } from "node:path"
import { getHomeDirectory } from "@oh-my-opencode/utils"
import { sharedSkillsRootPath } from "@oh-my-opencode/shared-skills"
import { getClaudeConfigDir } from "@oh-my-opencode/skills-loader-core/shared/claude-config-dir"
import { getOpenCodeSkillDirs } from "@oh-my-opencode/skills-loader-core/shared/opencode-command-dirs"
import {
  detectWorktreePath,
  findProjectAgentsSkillDirs,
  findProjectClaudeSkillDirs,
  findProjectOpencodeSkillDirs,
  type DiscoveredProjectDirectory,
} from "@oh-my-opencode/skills-loader-core/shared/project-discovery-dirs"
import { normalizeSkillsConfig } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/merger/skills-config-normalizer"
import { readOpencodeConfigSkills } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/opencode-config-skills-reader"
import { getSkillSourceProvenance } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/config-source-discovery"
import type { SkillProvenance } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-provenance"
import type { SkillDescriptor } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-descriptor-resolver"
import type { OhMyOpenCodeConfig } from "../config"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import {
  scanConfigSource,
  scanSkillDirectory,
  resolveConfigSourcePath,
  type ScanFileSink,
} from "./skill-descriptor-directory-scan"
import { scanSkillFile, type SkillFileSource } from "./skill-descriptor-file-scan"

export type FileBackedSkillScan = {
  readonly rows: SkillDescriptor[]
  readonly sources: ReadonlyMap<string, SkillFileSource>
  readonly complete: boolean
}

function projectDirectoryProvenance(
  directory: DiscoveredProjectDirectory,
  sourceProvenance: SkillProvenance | undefined,
): SkillProvenance {
  return {
    ...(sourceProvenance ?? {}),
    kind: "project-auto",
    selectedRoot: directory.discovered,
    projectRoot: directory.projectRoot,
  }
}

export function scanFileBackedSkillSources(directory: string, config: OhMyOpenCodeConfig): FileBackedSkillScan {
  const rows: SkillDescriptor[] = []
  const sources = new Map<string, SkillFileSource>()
  const scanFile: ScanFileSink = (options) => {
    const scanned = scanSkillFile(options)
    rows.push(scanned.row)
    sources.set(scanned.row.sourceId, scanned.source)
  }
  try {
    const normalized = normalizeSkillsConfig(config.skills)
    const sourceProvenance = getSkillSourceProvenance(config.skills)
    const worktreeRoot = detectWorktreePath(directory)
    const projectRoot = worktreeRoot ?? directory
    const projectBase: SkillProvenance = sourceProvenance ?? {
      kind: "project-auto",
      selectedRoot: directory,
      projectRoot,
    }
    for (const source of normalized.sources) {
      const spec =
        typeof source === "string"
          ? { path: source, recursive: false }
          : {
              path: source.path,
              recursive: source.recursive ?? false,
              ...(source.glob === undefined ? {} : { glob: source.glob }),
            }
      scanConfigSource({
        source: spec,
        configDir: directory,
        baseProvenance: projectBase,
        descriptorKind: "omo-path",
        scanFile,
      })
    }
    const hostSkills = readOpencodeConfigSkills(directory)
    if (hostSkills && hostSkills.paths && hostSkills.paths.length > 0) {
      const hostBase: SkillProvenance = {
        ...(sourceProvenance ?? {}),
        kind: "host",
        selectedRoot: directory,
        projectRoot,
      }
      for (const sourcePath of hostSkills.paths) {
        const absolutePath = resolveConfigSourcePath(sourcePath, directory)
        const userSelected = (hostSkills.userPaths ?? []).some(
          (candidate) => resolveConfigSourcePath(candidate, directory) === absolutePath,
        )
        const projectSelected = (hostSkills.projectPaths ?? []).some(
          (candidate) => resolveConfigSourcePath(candidate, directory) === absolutePath,
        )
        const baseProvenance: SkillProvenance = userSelected
          ? { ...hostBase, kind: "user" }
          : projectSelected
            ? { ...hostBase, kind: "project-auto" }
            : hostBase
        scanConfigSource({
          source: { path: sourcePath, recursive: false },
          configDir: directory,
          baseProvenance,
          descriptorKind: "host-path",
          scanFile,
        })
      }
    }
    const includeClaudeSkills = config.claude_code?.skills !== false
    if (includeClaudeSkills) {
      scanSkillDirectory({
        skillsDir: join(getClaudeConfigDir(), "skills"),
        scope: "user",
        scanFile,
      })
    }
    scanSkillDirectory({
      skillsDir: join(getHomeDirectory(), ".agents", "skills"),
      scope: "user",
      scanFile,
    })
    scanSkillDirectory({
      skillsDir: sharedSkillsRootPath(),
      scope: "shared",
      scanFile,
    })
    for (const skillsDir of getOpenCodeSkillDirs({ binary: "opencode" })) {
      scanSkillDirectory({ skillsDir, scope: "opencode", scanFile })
    }
    if (includeClaudeSkills) {
      for (const projectSkillDir of findProjectClaudeSkillDirs(directory, worktreeRoot)) {
        scanSkillDirectory({
          skillsDir: projectSkillDir,
          scope: "project",
          provenance: projectDirectoryProvenance(projectSkillDir, sourceProvenance),
          scanFile,
        })
      }
    }
    for (const projectSkillDir of findProjectAgentsSkillDirs(directory, worktreeRoot)) {
      scanSkillDirectory({
        skillsDir: projectSkillDir,
        scope: "project",
        provenance: projectDirectoryProvenance(projectSkillDir, sourceProvenance),
        scanFile,
      })
    }
    for (const projectSkillDir of findProjectOpencodeSkillDirs(directory, worktreeRoot)) {
      scanSkillDirectory({
        skillsDir: projectSkillDir,
        scope: "opencode-project",
        provenance: projectDirectoryProvenance(projectSkillDir, sourceProvenance),
        scanFile,
      })
    }
    return { rows, sources, complete: true }
  } catch (error) {
    log("[opencode-v2] skill descriptor scan incomplete; failing closed", { errorType: errorType(error) })
    return { rows: [], sources: new Map<string, SkillFileSource>(), complete: false }
  }
}
