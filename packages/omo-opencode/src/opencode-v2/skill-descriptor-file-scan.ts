import * as fs from "node:fs"
import { createHash } from "node:crypto"
import { parseFrontmatter } from "@oh-my-opencode/utils"
import type { SkillScope } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/types"
import {
  checkSkillPath,
  type SkillProvenance,
} from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-provenance"
import type { SkillDescriptor } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-descriptor-resolver"
import { parseSkillMcpConfigFromFrontmatter } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-mcp-config"

const FRONTMATTER_LIMIT = 64 * 1024
const READ_CHUNK = 1024
const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n?---\r?\n/

export type SkillFileSource = {
  readonly kind: "file"
  readonly name: string
  readonly scope: SkillScope
  readonly description: string
  readonly license?: string
  readonly compatibility?: string
  readonly path: string
  readonly resolvedPath: string
  readonly defaultName: string
  readonly namePrefix: string
  readonly provenance: SkillProvenance
}

export type ScanSkillFileOptions = {
  readonly descriptorKind: "discovered" | "omo-path" | "host-path"
  readonly path: string
  readonly resolvedPath: string
  readonly defaultName: string
  readonly namePrefix?: string
  readonly scope: SkillScope
  readonly provenance: SkillProvenance
}

export type ScannedSkillFile = {
  readonly row: SkillDescriptor
  readonly source: SkillFileSource
}

type ParsedFrontmatter = {
  readonly data: Record<string, unknown>
  readonly prefix?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringField(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key]
  return typeof value === "string" ? value : undefined
}

function withCheckedSkillFile<T>(
  path: string,
  provenance: SkillProvenance,
  read: (fd: number, opened: fs.Stats) => T,
): T {
  const canonical = checkSkillPath(path, provenance)
  const expected = fs.lstatSync(canonical)
  if (!expected.isFile()) throw new Error(`expected a skill file: ${path}`)
  const noFollow = fs.constants.O_NOFOLLOW ?? 0
  const fd = fs.openSync(canonical, fs.constants.O_RDONLY | noFollow)
  try {
    const opened = fs.fstatSync(fd)
    if (
      !opened.isFile() ||
      opened.dev !== expected.dev ||
      opened.ino !== expected.ino ||
      fs.lstatSync(canonical).isSymbolicLink()
    ) {
      checkSkillPath(path, provenance)
      throw new Error(`ESTALE: skill file changed during metadata read: ${path}`)
    }
    return read(fd, opened)
  } finally {
    fs.closeSync(fd)
  }
}

function readFrontmatterPrefix(fd: number): ParsedFrontmatter {
  const chunks: Buffer[] = []
  let total = 0
  let eof = false
  let openingChecked = false
  while (!eof) {
    const chunk = Buffer.alloc(READ_CHUNK)
    const bytesRead = fs.readSync(fd, chunk, 0, READ_CHUNK, null)
    if (bytesRead > 0) {
      chunks.push(chunk.subarray(0, bytesRead))
      total += bytesRead
    }
    if (bytesRead < READ_CHUNK) eof = true
    const combined = Buffer.concat(chunks, total).toString("utf8")
    const normalized = combined.startsWith("\uFEFF") ? combined.slice(1) : combined
    if (!openingChecked) {
      if (total < 8 && !eof) continue
      openingChecked = true
      if (!normalized.startsWith("---\n") && !normalized.startsWith("---\r\n")) {
        return { data: {} }
      }
    }
    if (total > FRONTMATTER_LIMIT) throw new Error("skill frontmatter exceeds metadata limit")
    const match = FRONTMATTER_PATTERN.exec(normalized)
    if (match) {
      const parsed = parseFrontmatter<Record<string, unknown>>(match[0])
      if (parsed.parseError) throw new Error("skill frontmatter parse error")
      return { data: isRecord(parsed.data) ? parsed.data : {}, prefix: match[0] }
    }
    if (eof) return { data: {} }
  }
  return { data: {} }
}

export function readSkillFileMetadata(path: string, defaultName: string, provenance: SkillProvenance) {
  return withCheckedSkillFile(path, provenance, (fd, opened) => {
    const parsed = readFrontmatterPrefix(fd)
    const data = parsed.data
    const rawName = data.name
    const baseName =
      rawName && (typeof rawName === "string" || typeof rawName === "number" || typeof rawName === "boolean")
        ? String(rawName)
        : defaultName
    const rawDescription = data.description
    const description = rawDescription === undefined || rawDescription === null ? "" : String(rawDescription)
    const rawAgent = data.agent
    if (rawAgent !== undefined && rawAgent !== null && rawAgent !== "" && typeof rawAgent !== "string") {
      throw new Error("skill frontmatter agent must be a string")
    }
    const owner = typeof rawAgent === "string" && rawAgent.length > 0 ? rawAgent : undefined
    const statRevision = `${opened.size}:${Math.trunc(opened.mtimeMs)}`
    const revision = parsed.prefix
      ? `${statRevision}:${createHash("sha256").update(parsed.prefix).digest("hex")}`
      : `${statRevision}:nofrontmatter`
    return {
      baseName,
      description,
      owner,
      license: stringField(data, "license"),
      compatibility: stringField(data, "compatibility"),
      mcpConfig: parsed.prefix ? parseSkillMcpConfigFromFrontmatter(parsed.prefix) : undefined,
      revision,
    }
  })
}

export function scanSkillFile(options: ScanSkillFileOptions): ScannedSkillFile {
  const metadata = readSkillFileMetadata(options.path, options.defaultName, options.provenance)
  const prefix = options.namePrefix ?? ""
  const name = prefix ? `${prefix}/${metadata.baseName}` : metadata.baseName
  const sourceId = `file:${options.scope}:${options.path}`
  const row: SkillDescriptor = {
    kind: options.descriptorKind,
    name,
    scope: options.scope,
    ...(metadata.owner ? { owner: metadata.owner } : {}),
    sourceId,
    revision: metadata.revision,
  }
  const source: SkillFileSource = {
    kind: "file",
    name,
    scope: options.scope,
    description: metadata.description,
    ...(metadata.license === undefined ? {} : { license: metadata.license }),
    ...(metadata.compatibility === undefined ? {} : { compatibility: metadata.compatibility }),
    path: options.path,
    resolvedPath: options.resolvedPath,
    defaultName: options.defaultName,
    namePrefix: prefix,
    provenance: options.provenance,
  }
  return { row, source }
}
