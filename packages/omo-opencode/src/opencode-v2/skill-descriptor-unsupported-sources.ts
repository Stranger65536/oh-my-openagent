import { existsSync, lstatSync, readdirSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { getHomeDirectory } from "@oh-my-opencode/utils"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { normalizeSkillsConfig } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/merger/skills-config-normalizer"
import { readOpencodeConfigSkills } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/opencode-config-skills-reader"
import { getClaudeConfigDir } from "@oh-my-opencode/skills-loader-core/shared/claude-config-dir"
import { getOpenCodeSkillDirs } from "@oh-my-opencode/skills-loader-core/shared/opencode-command-dirs"
import {
  detectWorktreePath,
  findProjectAgentsSkillDirs,
  findProjectClaudeSkillDirs,
  findProjectOpencodeSkillDirs,
} from "@oh-my-opencode/skills-loader-core/shared/project-discovery-dirs"
import type { OhMyOpenCodeConfig } from "../config"

const MAX_RECURSIVE_DEPTH = 10
const DEFAULT_DISCOVERY_DEPTH = 2

function isHttpUrl(path: string): boolean {
  return path.startsWith("http://") || path.startsWith("https://")
}

function toAbsolutePath(path: string, configDir: string): string {
  if (path === "~") return userHomeDir()
  if (path.startsWith("~/")) return join(userHomeDir(), path.slice(2))
  if (isAbsolute(path)) return path
  return join(configDir, path)
}

function hasSkillFile(directory: string, entryName: string): boolean {
  for (const candidate of [join(directory, "SKILL.md"), join(directory, `${entryName}.md`)]) {
    try {
      lstatSync(candidate)
      return true
    } catch (error) {
      // Only a missing path is absent; other errors make the inventory indeterminate so resolution fails closed.
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined
      if (code !== "ENOENT" && code !== "ENOTDIR") return true
    }
  }
  return false
}

function hasMarkdownCandidate(directory: string, maxDepth: number, depth = 0): boolean {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return true
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue
    const entryPath = join(directory, entry.name)
    let isDirectory = false
    let isFile = false
    try {
      const stat = statSync(entryPath)
      isDirectory = stat.isDirectory()
      isFile = stat.isFile()
    } catch {
      isDirectory = entry.isDirectory()
      isFile = entry.isFile()
    }
    if (isDirectory) {
      if (hasSkillFile(entryPath, entry.name)) return true
      if (depth < maxDepth && hasMarkdownCandidate(entryPath, maxDepth, depth + 1)) return true
    } else if (isFile && entry.name.toLowerCase().endsWith(".md")) {
      return true
    }
  }
  return false
}

function hasCandidateAtRoot(root: string, maxDepth: number): boolean {
  if (!existsSync(root)) return false
  try {
    const stat = statSync(root)
    if (stat.isFile()) return root.toLowerCase().endsWith(".md")
    if (!stat.isDirectory()) return false
  } catch {
    return true
  }
  return hasMarkdownCandidate(root, maxDepth)
}

// Metadata-only check: this must never open a skill file. Any real candidate in an unsupported source makes the
// descriptor inventory incomplete so lookups fail closed instead of quietly serving a lower-ranked skill.
export function hasUnsupportedFileSkillSources(directory: string, config: OhMyOpenCodeConfig): boolean {
  const normalized = normalizeSkillsConfig(config.skills)
  for (const source of normalized.sources) {
    const sourcePath = typeof source === "string" ? source : source.path
    if (isHttpUrl(sourcePath)) continue
    const maxDepth = typeof source === "string" ? 0 : source.recursive ? MAX_RECURSIVE_DEPTH : 0
    if (hasCandidateAtRoot(toAbsolutePath(sourcePath, directory), maxDepth)) return true
  }
  for (const sourcePath of readOpencodeConfigSkills(directory)?.paths ?? []) {
    if (isHttpUrl(sourcePath)) continue
    if (hasCandidateAtRoot(toAbsolutePath(sourcePath, directory), 0)) return true
  }
  const includeClaudeSkills = config.claude_code?.skills !== false
  // shortcut: without a git worktree root, stop project discovery at the session directory instead of walking to the
  // drive root (which can cross into an ambient user home skill dir in sandboxes); non-git ancestor skills are out of
  // scope for this safe subset until project discovery exposes a host-owned root.
  const projectStop = detectWorktreePath(directory) ?? directory
  const roots = [
    ...getOpenCodeSkillDirs({ binary: "opencode" }),
    ...findProjectOpencodeSkillDirs(directory, projectStop).map((entry) => entry.discovered),
    ...findProjectAgentsSkillDirs(directory, projectStop).map((entry) => entry.discovered),
    join(getHomeDirectory(), ".agents", "skills"),
    ...(includeClaudeSkills
      ? [
          join(getClaudeConfigDir(), "skills"),
          ...findProjectClaudeSkillDirs(directory, projectStop).map((entry) => entry.discovered),
        ]
      : []),
  ]
  return roots.some((root) => hasCandidateAtRoot(root, DEFAULT_DISCOVERY_DEPTH))
}
