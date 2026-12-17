import type { ImageDimensions } from "./types"

export interface ResizeEntry {
  filename: string
  originalDims: ImageDimensions | null
  resizedDims: ImageDimensions | null
  status: "resized" | "within-limits" | "resize-skipped" | "unknown-dims"
}

const TOKEN_DIVISOR = 750

function calculateTokens(width: number, height: number): number {
  return Math.ceil((width * height) / TOKEN_DIVISOR)
}

export function formatResizeAppendix(entries: ResizeEntry[]): string {
  const header = entries.some((entry) => entry.status === "resized") ? "[Image Resize Info]" : "[Image Info]"
  const lines = [`\n\n${header}`]

  for (const entry of entries) {
    if (entry.status === "unknown-dims" || !entry.originalDims) {
      lines.push(`- ${entry.filename}: dimensions could not be parsed`)
      continue
    }

    const original = entry.originalDims
    const originalText = `${original.width}x${original.height}`
    const originalTokens = calculateTokens(original.width, original.height)

    if (entry.status === "within-limits") {
      lines.push(`- ${entry.filename}: ${originalText} (within limits, tokens: ${originalTokens})`)
      continue
    }

    if (entry.status === "resize-skipped") {
      lines.push(`- ${entry.filename}: ${originalText} (exceeds provider limits, image removed to prevent API error)`)
      continue
    }

    if (!entry.resizedDims) {
      lines.push(`- ${entry.filename}: ${originalText} (resize skipped, tokens: ${originalTokens})`)
      continue
    }

    const resized = entry.resizedDims
    const resizedText = `${resized.width}x${resized.height}`
    const resizedTokens = calculateTokens(resized.width, resized.height)
    lines.push(
      `- ${entry.filename}: ${originalText} -> ${resizedText} (resized, tokens: ${originalTokens} -> ${resizedTokens})`,
    )
  }

  return lines.join("\n")
}
