import * as fs from "node:fs"
import { basename, dirname, extname, isAbsolute, join, relative } from "node:path"
import picomatch from "picomatch"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import type { DiscoveredProjectDirectory } from "@oh-my-opencode/skills-loader-core/shared/project-discovery-dirs"
import type { SkillScope } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/types"
import {
  checkSkillPath,
  skillProvenance,
  type SkillProvenance,
} from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-provenance"
import { log } from "../shared/logger"
import type { ScanSkillFileOptions } from "./skill-descriptor-file-scan"

export type ScanFileSink = (options: ScanSkillFileOptions) => void

export type ScanDirectoryOptions = {
  readonly skillsDir: string | DiscoveredProjectDirectory
  readonly scope: SkillScope
  readonly descriptorKind?: "discovered" | "omo-path" | "host-path"
  readonly provenance?: SkillProvenance
  readonly namePrefix?: string
  readonly depth?: number
  readonly maxDepth?: number
  readonly ancestry?: ReadonlySet<string>
  readonly acceptPath?: (skillPath: string) => boolean
  readonly scanFile: ScanFileSink
}

export type ConfigSourceSpec = {
  readonly path: string
  readonly recursive: boolean
  readonly glob?: string
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

function isAbsent(error: unknown, allowNotDirectory: boolean): boolean {
  const code = errorCode(error)
  return code === "ENOENT" || (allowNotDirectory && code === "ENOTDIR")
}

function pathPresent(path: string, allowNotDirectory: boolean): boolean {
  try {
    fs.lstatSync(path)
    return true
  } catch (error) {
    if (isAbsent(error, allowNotDirectory)) return false
    throw error
  }
}

export function resolveConfigSourcePath(path: string, configDir: string): string {
  if (path === "~") return userHomeDir()
  if (path.startsWith("~/")) return join(userHomeDir(), path.slice(2))
  if (isAbsolute(path)) return path
  return join(configDir, path)
}

function matchesSourceGlob(skillPath: string, sourceBaseDir: string, globPattern?: string): boolean {
  if (!globPattern) return true
  const normalized = relative(sourceBaseDir, skillPath).split("\\").join("/")
  return picomatch.isMatch(normalized, globPattern, { dot: true, bash: true })
}

export function scanSkillDirectory(options: ScanDirectoryOptions): void {
  const projectDirectory = typeof options.skillsDir === "string" ? undefined : options.skillsDir
  const discovered = typeof options.skillsDir === "string" ? options.skillsDir : options.skillsDir.discovered
  const supplied =
    options.provenance ??
    (projectDirectory
      ? {
          kind: "project-auto" as const,
          selectedRoot: projectDirectory.discovered,
          projectRoot: projectDirectory.projectRoot,
        }
      : undefined)
  const provenance = skillProvenance(discovered, options.scope, supplied)
  if (!pathPresent(discovered, true)) return
  const canonical = checkSkillPath(discovered, provenance, true)
  if (options.ancestry?.has(canonical)) return
  const ancestry = new Set([...(options.ancestry ?? []), canonical])
  const depth = options.depth ?? 0
  const maxDepth = options.maxDepth ?? 2
  const descriptorKind = options.descriptorKind ?? "discovered"
  const entries = fs.readdirSync(discovered, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue
    const entryPath = join(discovered, entry.name)
    const entryProvenance = skillProvenance(entryPath, options.scope, provenance)
    let resolved: string
    let stat: fs.Stats
    try {
      resolved = checkSkillPath(entryPath, entryProvenance, true)
      stat = fs.statSync(resolved)
    } catch (error) {
      if (!isAbsent(error, true)) throw error
      log("[opencode-v2] skill directory entry missing; skipping", { path: entryPath, code: errorCode(error) })
      continue
    }
    if (stat.isDirectory()) {
      if (ancestry.has(resolved)) continue
      const candidates = [join(entryPath, "SKILL.md"), join(entryPath, `${entry.name}.md`)]
      let found = false
      for (const skillPath of candidates) {
        if (!pathPresent(skillPath, false)) continue
        found = true
        if (!options.acceptPath || options.acceptPath(skillPath)) {
          options.scanFile({
            descriptorKind,
            path: skillPath,
            resolvedPath: resolved,
            defaultName: entry.name,
            ...(options.namePrefix ? { namePrefix: options.namePrefix } : {}),
            scope: options.scope,
            provenance: entryProvenance,
          })
        }
        break
      }
      if (!found && depth < maxDepth) {
        scanSkillDirectory({
          ...options,
          skillsDir: entryPath,
          provenance: entryProvenance,
          ancestry,
          namePrefix: options.namePrefix ? `${options.namePrefix}/${entry.name}` : entry.name,
          depth: depth + 1,
        })
      }
      continue
    }
    if (stat.isFile() && entryPath.toLowerCase().endsWith(".md")) {
      if (options.acceptPath && !options.acceptPath(entryPath)) continue
      options.scanFile({
        descriptorKind,
        path: entryPath,
        resolvedPath: canonical,
        defaultName: basename(entryPath, ".md"),
        ...(options.namePrefix ? { namePrefix: options.namePrefix } : {}),
        scope: options.scope,
        provenance: entryProvenance,
      })
    }
  }
}

export function scanConfigSource(options: {
  readonly source: ConfigSourceSpec
  readonly configDir: string
  readonly baseProvenance: SkillProvenance
  readonly descriptorKind: "omo-path" | "host-path"
  readonly scanFile: ScanFileSink
}): void {
  const { source, configDir, baseProvenance } = options
  if (source.path.startsWith("http://") || source.path.startsWith("https://")) return
  const absolutePath = resolveConfigSourcePath(source.path, configDir)
  let stat: fs.Stats
  try {
    stat = fs.statSync(absolutePath)
  } catch (error) {
    if (!isAbsent(error, true)) throw error
    log("[opencode-v2] skill source missing; skipping", { path: absolutePath, code: errorCode(error) })
    return
  }
  const provenance = skillProvenance(absolutePath, "config", { ...baseProvenance, selectedRoot: absolutePath })
  if (provenance.kind === "project-auto") checkSkillPath(absolutePath, provenance, true)
  if (stat.isFile()) {
    if (extname(absolutePath).toLowerCase() !== ".md") return
    if (!matchesSourceGlob(absolutePath, dirname(absolutePath), source.glob)) return
    options.scanFile({
      descriptorKind: options.descriptorKind,
      path: absolutePath,
      resolvedPath: dirname(absolutePath),
      defaultName: basename(absolutePath, ".md"),
      scope: "config",
      provenance,
    })
    return
  }
  if (!stat.isDirectory()) return
  scanSkillDirectory({
    skillsDir: absolutePath,
    scope: "config",
    descriptorKind: options.descriptorKind,
    provenance,
    maxDepth: source.recursive ? 10 : 0,
    ...(source.glob
      ? { acceptPath: (skillPath: string) => matchesSourceGlob(skillPath, absolutePath, source.glob) }
      : {}),
    scanFile: options.scanFile,
  })
}
