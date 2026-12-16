import { extractApplyPatchEdits } from "@oh-my-opencode/comment-checker-core"
import {
  clearProjectRootCache,
  createContentHash,
  createRuleScanCache,
  findProjectRoot,
  findRuleFiles,
  isDuplicateByContentHash,
  isDuplicateByRealPath,
  shouldApplyRule,
  type FindRuleFilesOptions,
  type RuleScanCache,
} from "@oh-my-opencode/rules-engine"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import { readFile, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Result, ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { findReadmeMdUp } from "../hooks/directory-readme-injector/finder"
import { createMatchDecisionCache } from "../hooks/rules-injector/match-decision-cache"
import { createParsedRuleReader, clearParsedRuleCache } from "../hooks/rules-injector/parsed-rule-cache"
import { getRuleMatchReason } from "../hooks/rules-injector/rule-match-reason"
import { log } from "../shared/logger"
import { truncateToTokenLimit } from "../shared/token-limit-truncator"

// Stock OpenCode 2.5.1 injects root and nested AGENTS.md/CLAUDE.md instructions natively, so this
// module only ports V1 rules-injector and directory-readme-injector to avoid duplicate context.
const MAX_INJECTED_TOKENS = 50_000
const MAX_SESSIONS = 256
const RULE_TOOLS = new Set(["read", "write", "edit", "multiedit", "patch", "apply_patch"])
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu
const TRUNCATION_NOTE = "\n\n[Note: Content was truncated to save context window space. For full context, please read the file directly: "

type SessionState = {
  ruleRealPaths: Set<string>
  ruleContentHashes: Set<string>
  readmeDirectories: Set<string>
  ruleScanCache: RuleScanCache
}

type RuleToInject = {
  relativePath: string
  matchReason: string
  content: string
  distance: number
}

export type ContextInjectionOptions = {
  homedir?: () => string
  maxInjectedTokens?: number
}

function sanitizeInline(value: string): string {
  return escapeForDisplay(value)
}

function sanitizeBlock(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(UNSAFE_CHARACTERS, (character) =>
    character === "\n" || character === "\t" ? character : escapeForDisplay(character),
  )
}

function filePaths(event: ToolHooks["execute.after"]): { paths: string[]; read: boolean } {
  const tool = event.tool.toLowerCase()
  if (!RULE_TOOLS.has(tool) || !isPlainRecord(event.input)) return { paths: [], read: tool === "read" }
  if (tool === "patch" || tool === "apply_patch") {
    const paths = extractApplyPatchEdits(undefined, event.input)
      .map(({ filePath }) => filePath)
      .filter((path) => path.length > 0)
    return { paths, read: false }
  }
  const path = typeof event.input.path === "string" ? event.input.path : event.input.filePath
  return { paths: typeof path === "string" && path.length > 0 ? [path] : [], read: tool === "read" }
}

function appendContext(result: Result, addition: string): Result | undefined {
  const { content } = result
  if (typeof content === "string") {
    return { ...result, content: content ? content + addition : addition }
  }
  if (Array.isArray(content)) {
    if (content.length === 0) return { ...result, content: [{ type: "text", text: addition }] }
    const last = content.at(-1)
    if (last?.type === "text") {
      return { ...result, content: [...content.slice(0, -1), { ...last, text: last.text + addition }] }
    }
    return { ...result, content: [...content, { type: "text", text: addition }] }
  }
  if (typeof result.output === "string") {
    return { ...result, content: result.output + addition }
  }
  return undefined
}

function canAppend(result: Result): boolean {
  return typeof result.content === "string" || Array.isArray(result.content) || typeof result.output === "string"
}

function isInside(root: string, target: string): boolean {
  const path = relative(root, target)
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

async function resolveRealPath(target: string): Promise<string | undefined> {
  const missing: string[] = []
  let current = target
  while (true) {
    try {
      return resolve(await realpath(current), ...missing.reverse())
    } catch (error) {
      if (!(error instanceof Error)) throw error
      const code = "code" in error ? error.code : undefined
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined
      const parent = dirname(current)
      if (parent === current) return undefined
      missing.push(basename(current))
      current = parent
    }
  }
}

async function resolveWorkspacePath(workspaceDirectory: string, filePath: string): Promise<string | undefined> {
  if (!filePath) return undefined
  const root = resolve(workspaceDirectory)
  let rootReal = root
  try {
    rootReal = await realpath(root)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    const code = "code" in error ? error.code : undefined
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error
  }
  const candidate = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath)
  if (!isInside(root, candidate) && !isInside(rootReal, candidate)) return undefined
  const physical = await resolveRealPath(candidate)
  if (!physical || !isInside(rootReal, physical)) return undefined
  return candidate
}

export async function registerContextInjection(
  ctx: Pick<Plugin.Context, "tool" | "event" | "location">,
  config: OhMyOpenCodeConfig | undefined,
  options: ContextInjectionOptions = {},
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return
  const rulesEnabled = !config.disabled_hooks?.includes("rules-injector")
  const readmeEnabled = !config.disabled_hooks?.includes("directory-readme-injector")
  if (!rulesEnabled && !readmeEnabled) return

  const workspaceDirectory = ctx.location.directory
  const homeDirectory = options.homedir ?? userHomeDir
  const maxTokens = options.maxInjectedTokens ?? MAX_INJECTED_TOKENS
  const skipClaudeUserRules = config.claude_code?.hooks === false
  const finderOptions: FindRuleFilesOptions = skipClaudeUserRules
    ? { skipClaudeUserRules: true, workspaceDirectory }
    : { workspaceDirectory }
  const getParsedRule = createParsedRuleReader()
  const matchDecisionCache = createMatchDecisionCache()
  const sessions = new Map<string, SessionState>()

  function getSessionState(sessionID: string): SessionState {
    const existing = sessions.get(sessionID)
    if (existing) return existing
    const state: SessionState = {
      ruleRealPaths: new Set(),
      ruleContentHashes: new Set(),
      readmeDirectories: new Set(),
      ruleScanCache: createRuleScanCache(),
    }
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value
      if (oldest !== undefined) sessions.delete(oldest)
    }
    sessions.set(sessionID, state)
    return state
  }

  async function truncate(content: string): Promise<{ result: string; truncated: boolean }> {
    const sanitized = sanitizeBlock(content)
    const { result, truncated } = truncateToTokenLimit(sanitized, maxTokens, 3)
    return { result, truncated }
  }

  async function collectRules(filePath: string, sessionID: string): Promise<string> {
    const resolved = await resolveWorkspacePath(workspaceDirectory, filePath)
    if (!resolved) return ""
    const projectRoot = findProjectRoot(resolved)
    const state = getSessionState(sessionID)
    const candidates = findRuleFiles(projectRoot, homeDirectory(), resolved, finderOptions, state.ruleScanCache)
    const toInject: RuleToInject[] = []

    for (const candidate of candidates) {
      if (isDuplicateByRealPath(candidate.realPath, state.ruleRealPaths)) continue
      try {
        const { metadata, body, statFingerprint } = getParsedRule(candidate.path, candidate.realPath)
        const matchReason = getRuleMatchReason({
          matchDecisionCache,
          isSingleFile: candidate.isSingleFile,
          projectRoot,
          resolved,
          realPath: candidate.realPath,
          statFingerprint,
          metadata,
          shouldApplyRuleImpl: shouldApplyRule,
        })
        if (matchReason === null) continue
        const contentHash = createContentHash(body)
        if (isDuplicateByContentHash(contentHash, state.ruleContentHashes)) continue
        toInject.push({
          relativePath: candidate.relativePath.split("\\").join("/"),
          matchReason,
          content: body,
          distance: candidate.distance,
        })
        state.ruleRealPaths.add(candidate.realPath)
        state.ruleContentHashes.add(contentHash)
      } catch (error) {
        if (!(error instanceof Error)) throw error
      }
    }

    toInject.sort((left, right) => left.distance - right.distance)
    let addition = ""
    for (const rule of toInject) {
      const { result, truncated } = await truncate(rule.content)
      const label = sanitizeInline(rule.relativePath)
      const reason = sanitizeInline(rule.matchReason)
      const notice = truncated ? `${TRUNCATION_NOTE}${label}]` : ""
      addition += `\n\n[Rule: ${label}]\n[Match: ${reason}]\n${result}${notice}`
    }
    return addition
  }

  async function collectReadmes(filePath: string, sessionID: string): Promise<string> {
    const resolved = await resolveWorkspacePath(workspaceDirectory, filePath)
    if (!resolved) return ""
    const state = getSessionState(sessionID)
    const readmePaths = await findReadmeMdUp({ startDir: dirname(resolved), rootDir: workspaceDirectory })
    let addition = ""
    for (const readmePath of readmePaths) {
      const readmeDirectory = dirname(readmePath)
      if (state.readmeDirectories.has(readmeDirectory)) continue
      try {
        const safeReadmePath = await resolveWorkspacePath(workspaceDirectory, readmePath)
        if (!safeReadmePath) continue
        const content = await readFile(safeReadmePath, "utf-8")
        const { result, truncated } = await truncate(content)
        const label = sanitizeInline(safeReadmePath)
        const notice = truncated ? `${TRUNCATION_NOTE}${label}]` : ""
        addition += `\n\n[Project README: ${label}]\n${result}${notice}`
        state.readmeDirectories.add(readmeDirectory)
      } catch (error) {
        log("[opencode-v2] skipped README injection after read or truncation failure", {
          error: error instanceof Error ? error.message : String(error),
          readmePath: sanitizeInline(readmePath),
          sessionID,
        })
      }
    }
    return addition
  }

  let active = true
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let watching: Promise<void> | undefined

  function observeSessionCleanup(): Promise<void> {
    if (watching) return watching
    watching = (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.deleted", "session.compaction.ended"],
        signal: stop.signal,
      })) {
        if (stop.signal.aborted) return
        if (event.location && (
          event.location.directory !== ctx.location.directory ||
          event.location.workspaceID !== ctx.location.workspaceID
        )) continue
        const sessionID = event.data.sessionID
        if (typeof sessionID !== "string") continue
        sessions.delete(sessionID)
        clearProjectRootCache()
        clearParsedRuleCache()
      }
    })().catch((error: unknown) => {
      if (active) log("[opencode-v2] context injection could not observe session cleanup", { error: String(error) })
    })
    return watching
  }

  async function dispose() {
    active = false
    sessions.clear()
    stop.abort()
    const results = await Promise.allSettled([
      ...registrations.map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 context injection cleanup failed")
  }

  try {
    registrations.push(await ctx.tool.hook("execute.after", async (event) => {
      if (!active || event.status !== "completed" || event.codemode) return
      const { paths, read } = filePaths(event)
      if (paths.length === 0 || !canAppend(event.result)) return
      observeSessionCleanup()
      const sessionID = event.sessionID
      let addition = ""
      if (rulesEnabled) {
        for (const path of paths) {
          try {
            addition += await collectRules(path, sessionID)
          } catch (error) {
            if (active) log("[opencode-v2] rules injection failed; keeping the native tool result", {
              error: String(error),
              sessionID,
            })
          }
        }
      }
      if (readmeEnabled && read) {
        for (const path of paths) {
          try {
            addition += await collectReadmes(path, sessionID)
          } catch (error) {
            if (active) log("[opencode-v2] README injection failed; keeping the native tool result", {
              error: String(error),
              sessionID,
            })
          }
        }
      }
      if (!active || !addition) return
      const next = appendContext(event.result, addition)
      if (next) event.result = next
    }))

    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 context injection setup and cleanup failed")
    }
    throw error
  }
}
