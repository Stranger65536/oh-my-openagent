import { posix, win32 } from "node:path"
import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { SessionPrompt } from "@opencode/plugin/promise/session"
import { log } from "../shared/logger"

const PLAN_PATH_PATTERN = /[A-Za-z0-9_./\\:~-]*\.(?:sisyphus|omo)[\\/]plans[\\/][A-Za-z0-9._/\\~-]+\.md/gi

type StoredMessage = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type StoredAssistant = Extract<StoredMessage, { type: "assistant" }>
type StoredAssistantPart = StoredAssistant["content"][number]

function looksLikeWindowsAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || /^[/\\]{2}[^/\\]/.test(path)
}

function normalizePlanPath(directory: string, candidate: string): string {
  const trimmedCandidate = candidate.trim().replace(/^["'`]+|["'`]+$/g, "")
  if (looksLikeWindowsAbsolutePath(trimmedCandidate)) {
    return win32.resolve(trimmedCandidate)
  }
  if (looksLikeWindowsAbsolutePath(directory)) {
    return win32.resolve(directory, trimmedCandidate)
  }
  if (posix.isAbsolute(trimmedCandidate)) {
    return posix.resolve(trimmedCandidate)
  }
  return posix.resolve(directory, trimmedCandidate)
}

function normalizePlanPathKey(planPath: string): string {
  const resolvedPath = looksLikeWindowsAbsolutePath(planPath) ? win32.resolve(planPath) : posix.resolve(planPath)
  return resolvedPath.replaceAll("\\", "/")
}

function extractPlanPathsFromText(directory: string, text: string): string[] {
  const matches = text.match(PLAN_PATH_PATTERN) ?? []
  return matches.map((match) => normalizePlanPath(directory, match))
}

function extractPlanPathsFromValue(directory: string, value: unknown): string[] {
  if (typeof value === "string") return extractPlanPathsFromText(directory, value)
  if (Array.isArray(value)) return value.flatMap((item) => extractPlanPathsFromValue(directory, item))
  if (isPlainRecord(value)) return Object.values(value).flatMap((item) => extractPlanPathsFromValue(directory, item))
  return []
}

function extractPlanPathsFromInput(directory: string, input: Record<string, unknown>): string[] {
  const nestedCandidates = Object.entries(input)
    .filter(([key]) => key !== "filePath" && key !== "path" && key !== "file")
    .flatMap(([, value]) => extractPlanPathsFromValue(directory, value))
  const directCandidates = [input.filePath, input.path, input.file]
    .filter((value): value is string => typeof value === "string")
    .flatMap((value) => extractPlanPathsFromText(directory, value))
  return [...new Set([...nestedCandidates, ...directCandidates])]
}

function assistantPartCandidates(directory: string, part: StoredAssistantPart): string[] {
  if (part.type === "text" || part.type === "reasoning") {
    return typeof part.text === "string" ? extractPlanPathsFromText(directory, part.text) : []
  }
  if (part.type !== "tool") return []
  const state: unknown = part.state
  if (!isPlainRecord(state)) return []
  const candidates: string[] = []
  if (Array.isArray(state.content)) {
    for (const item of state.content) {
      if (isPlainRecord(item) && item.type === "text" && typeof item.text === "string") {
        candidates.push(...extractPlanPathsFromText(directory, item.text))
      }
    }
  }
  if (isPlainRecord(state.input)) {
    candidates.push(...extractPlanPathsFromInput(directory, state.input))
  }
  if (isPlainRecord(state.error) && typeof state.error.message === "string") {
    candidates.push(...extractPlanPathsFromText(directory, state.error.message))
  }
  return candidates
}

function extractPlanPathsFromStoredMessage(directory: string, message: StoredMessage): string[] {
  switch (message.type) {
    case "user":
    case "synthetic":
    case "system":
      return extractPlanPathsFromText(directory, message.text ?? "")
    case "compaction": {
      if (message.status === "completed") return extractPlanPathsFromText(directory, message.summary ?? "")
      const error = "error" in message && isPlainRecord(message.error) ? message.error.message : undefined
      return typeof error === "string" ? extractPlanPathsFromText(directory, error) : []
    }
    case "assistant": {
      const candidates: string[] = []
      const content = Array.isArray(message.content) ? message.content : []
      for (let index = content.length - 1; index >= 0; index -= 1) {
        const part = content[index]
        if (!part || typeof part !== "object") continue
        candidates.push(...assistantPartCandidates(directory, part))
      }
      return candidates
    }
    default:
      return []
  }
}

export async function findRecentSessionPlanPathFromContext(input: {
  readonly context: Pick<Plugin.Context, "session">
  readonly directory: string
  readonly sessionID: SessionPrompt["sessionID"]
  readonly availablePlans: string[]
}): Promise<string | null> {
  if (typeof input.context.session?.context !== "function") return null

  const availablePlansByKey = new Map(
    input.availablePlans.map((planPath) => [normalizePlanPathKey(planPath), planPath]),
  )
  if (availablePlansByKey.size === 0) return null

  try {
    const messages = await input.context.session.context({ sessionID: input.sessionID })
    if (!Array.isArray(messages)) return null
    for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
      const candidates = extractPlanPathsFromStoredMessage(input.directory, messages[messageIndex])
      const matchedPlan = candidates
        .map((planPath) => availablePlansByKey.get(normalizePlanPathKey(planPath)))
        .find((planPath): planPath is string => planPath !== undefined)
      if (matchedPlan) return matchedPlan
    }
  } catch (error) {
    log("[opencode-v2] ulw-execute could not inspect session context for a preferred plan", {
      sessionID: String(input.sessionID),
      error: String(error),
    })
  }

  return null
}
