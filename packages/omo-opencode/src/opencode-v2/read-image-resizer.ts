import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { Result, ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { formatResizeAppendix, type ResizeEntry } from "../hooks/read-image-resizer/appendix"
import { parseImageDimensions } from "../hooks/read-image-resizer/image-dimensions"
import { calculateTargetDimensions, resizeImage } from "../hooks/read-image-resizer/image-resizer"
import { log } from "../shared/logger"
import { rememberLatest } from "../shared/remember-latest"

const HOOK_NAME = "read-image-resizer"
const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])
const MAX_FILENAME_CHARS = 200
const MAX_APPENDIX_CHARS = 8192
const MAX_SESSIONS = 256
const APPENDIX_TRUNCATION = "\n... [image info truncated]"

type AfterEvent = ToolHooks["execute.after"]
type ResultContent = Exclude<Result["content"], string | undefined>
type ContentPart = ResultContent[number]
type FilePart = Extract<ContentPart, { type: "file" }>

function resolveFilename(part: FilePart, index: number): string {
  if (typeof part.name === "string" && part.name.trim().length > 0) return part.name
  return `image-${index + 1}`
}

function boundFilename(filename: string): string {
  const sanitized = filename.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
  if (sanitized.length <= MAX_FILENAME_CHARS) return sanitized
  return sanitized.slice(0, MAX_FILENAME_CHARS - 3).replace(/[\uD800-\uDBFF]$/, "") + "..."
}

function boundAppendix(appendix: string): string {
  if (appendix.length <= MAX_APPENDIX_CHARS) return appendix
  const kept = appendix.slice(0, MAX_APPENDIX_CHARS - APPENDIX_TRUNCATION.length)
  return kept.replace(/[\uD800-\uDBFF]$/, "") + APPENDIX_TRUNCATION
}

function isImageFilePart(part: unknown): part is FilePart {
  if (!isPlainRecord(part) || part.type !== "file") return false
  if (typeof part.uri !== "string" || typeof part.mime !== "string") return false
  return part.name === undefined || typeof part.name === "string"
}

function normalizedPart(part: FilePart, mime: string, uri?: string): FilePart | undefined {
  if (uri !== undefined) return { ...part, mime, uri }
  if (part.mime !== mime) return { ...part, mime }
  return undefined
}

async function resizeReadResult(result: Result): Promise<Result | undefined> {
  const content = result.content
  if (!Array.isArray(content)) return undefined
  const entries: ResizeEntry[] = []
  const replacements = new Map<FilePart, FilePart>()
  const removals = new Set<FilePart>()
  let imageIndex = 0

  for (const part of content) {
    if (!isImageFilePart(part)) continue
    const mime = part.mime.toLowerCase()
    if (!SUPPORTED_IMAGE_MIMES.has(mime)) continue
    const filename = boundFilename(resolveFilename(part, imageIndex))
    imageIndex += 1

    try {
      const originalDims = parseImageDimensions(part.uri, mime)
      if (!originalDims) {
        entries.push({ filename, originalDims: null, resizedDims: null, status: "unknown-dims" })
        const replacement = normalizedPart(part, mime)
        if (replacement) replacements.set(part, replacement)
        continue
      }

      const targetDims = calculateTargetDimensions(originalDims.width, originalDims.height)
      if (!targetDims) {
        entries.push({ filename, originalDims, resizedDims: null, status: "within-limits" })
        const replacement = normalizedPart(part, mime)
        if (replacement) replacements.set(part, replacement)
        continue
      }

      const resized = await resizeImage(part.uri, mime, targetDims)
      if (!resized) {
        removals.add(part)
        entries.push({ filename, originalDims, resizedDims: null, status: "resize-skipped" })
        continue
      }

      const replaced = normalizedPart(part, mime, resized.resizedDataUrl)
      if (replaced) replacements.set(part, replaced)
      entries.push({
        filename,
        originalDims: resized.original,
        resizedDims: resized.resized,
        status: "resized",
      })
    } catch (error) {
      log("[read-image-resizer] attachment processing failed", {
        error: error instanceof Error ? error.message : String(error),
        filename,
      })
      entries.push({ filename, originalDims: null, resizedDims: null, status: "unknown-dims" })
      const replacement = normalizedPart(part, mime)
      if (replacement) replacements.set(part, replacement)
    }
  }

  if (entries.length === 0) return undefined

  const nextContent: ContentPart[] = []
  for (const part of content) {
    if (removals.has(part)) continue
    nextContent.push(replacements.get(part) ?? part)
  }
  nextContent.push({ type: "text", text: boundAppendix(formatResizeAppendix(entries)) })
  return { ...result, content: nextContent }
}

export async function registerReadImageResizer(
  ctx: Pick<Plugin.Context, "location" | "tool" | "session">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME) || ctx.location.workspaceID) return

  const sessionProviders = new Map<string, string>()
  let active = true
  const registrations: Array<{ dispose(): Promise<void> }> = []
  const cleanup = async () => {
    active = false
    const results = await Promise.allSettled(registrations.splice(0).map(async (registration) => registration.dispose()))
    sessionProviders.clear()
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 read image resizer cleanup failed")
  }

  try {
    registrations.push(await ctx.session.hook("model.request", (event) => {
      if (!active || event.kind !== "primary") return
      rememberLatest(sessionProviders, event.sessionID, event.model.providerID, MAX_SESSIONS)
    }))
    registrations.push(await ctx.tool.hook("execute.after", async (event: AfterEvent) => {
      if (!active || event.status !== "completed" || event.codemode) return
      if (event.tool.toLowerCase() !== "read") return
      if (sessionProviders.get(event.sessionID) !== "anthropic") return
      try {
        const next = await resizeReadResult(event.result)
        if (next) event.result = next
      } catch (error) {
        log("[read-image-resizer] result processing failed", {
          error: error instanceof Error ? error.message : String(error),
          sessionID: event.sessionID,
        })
      }
    }))
    return cleanup
  } catch (error) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 read image resizer setup and cleanup failed")
    }
    throw error
  }
}
