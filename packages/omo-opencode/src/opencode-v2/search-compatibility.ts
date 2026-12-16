import { relative, resolve, sep } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Result } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { OhMyOpenCodeConfig } from "../config"
import { formatGlobResult } from "../tools/glob/result-formatter"
import { formatCountResult, formatGrepResult } from "../tools/grep/result-formatter"

const SEARCH_LIMIT = 100
const STOCK_GREP_MAX_BYTES = 50 * 1024
const TRUNCATED = "[Output truncated due to size limit]"
const STOCK_GREP_TRUNCATION = /\n\n\(Results are truncated: showing first (\d+) results\. [^\n]+\)$/
const searchInput = z.object({
  pattern: z.string(),
  path: z.string().optional().describe("Search path. Omit to search the current directory."),
})
const globInput = searchInput.extend({
  hidden: z.boolean().optional().describe("Include hidden files and directories (default: true)."),
})
const grepInput = searchInput.extend({
  pattern: z.string().min(1).describe("Regular expression to match in file contents."),
  include: z.string().optional().describe('File glob filter, for example "*.txt".'),
  output_mode: z.enum(["content", "files_with_matches", "count"]).optional()
    .describe("Matching lines, matching file paths (default), or counts of matching lines per file."),
  head_limit: z.number().optional().describe("Limit the selected output mode to the first N entries. 0 means no limit."),
})

const entry = z.object({ path: z.string() })
const globOutput = z.array(entry).max(SEARCH_LIMIT)
const grepOutput = z.array(z.object({
  entry,
  line: z.number().int().positive(),
  text: z.string(),
})).max(SEARCH_LIMIT)

function formatGlob(directory: string, result: Result): string | undefined {
  const parsed = globOutput.safeParse(result.output)
  if (!parsed.success) return
  const files = parsed.data.map(({ path }) => ({ path: resolve(directory, path) }))
  // shortcut: native entries have no mtime; retain stock order until the executor can sort before limiting.
  return formatGlobResult({ files, totalFiles: files.length, truncated: result.metadata?.truncated === true })
}

function fitGrepRows<T>(rows: T[], maxBytes: number, render: (rows: T[], clipped: boolean) => string): string {
  const full = render(rows, false)
  if (Buffer.byteLength(full) <= maxBytes) return full

  // Measure the complete rendered prefix, including its header and truncation notice.
  let fits = 0
  let over = rows.length
  let content = TRUNCATED
  while (fits + 1 < over) {
    const length = Math.floor((fits + over) / 2)
    const candidate = render(rows.slice(0, length), true)
    if (Buffer.byteLength(candidate) <= maxBytes) {
      fits = length
      content = candidate
    } else {
      over = length
    }
  }
  return content
}

function formatGrep(directory: string, args: z.infer<typeof grepInput>, result: Result): string | undefined {
  const parsed = grepOutput.safeParse(result.output)
  if (!parsed.success) return
  const { include, path, output_mode = "files_with_matches", head_limit = 0 } = args
  const nativeTruncated = result.metadata?.truncated === true
  const nativeContent = nativeTruncated && typeof result.content === "string" ? result.content : ""
  // Stock's structured output includes previews that its model-facing byte budget may have dropped.
  const shown = STOCK_GREP_TRUNCATION.exec(nativeContent)?.[1]
  const maxBytes = shown === undefined ? STOCK_GREP_MAX_BYTES : Math.min(STOCK_GREP_MAX_BYTES, Buffer.byteLength(nativeContent))
  const visible = shown !== undefined && output_mode === "content" ? parsed.data.slice(0, Number(shown)) : parsed.data
  const root = resolve(directory, path ?? ".")
  const hasPositiveGlob = include !== undefined && include !== "" && !include.startsWith("!")
  const matches = visible.map(({ entry, line, text }) => ({ file: resolve(directory, entry.path), line, text }))
    .filter(({ file }) => {
      // V1's positive include glob can reveal hidden files. Stock already searched before this output filter.
      const fromRoot = relative(root, file)
      return hasPositiveGlob || fromRoot.startsWith(`..${sep}`) || !fromRoot.split(sep).some((part) => part.startsWith("."))
    })
  const counts = new Map<string, number>()
  for (const { file } of matches) counts.set(file, (counts.get(file) ?? 0) + 1)
  const take = <T>(items: T[]) => head_limit > 0 ? items.slice(0, head_limit) : items

  if (output_mode === "count") {
    const rows = take([...counts].map(([file, count]) => ({ file, count })))
    // There is no native count query or continuation; a truncated line search can undercount files.
    return fitGrepRows(rows, maxBytes, (selected, clipped) => {
      const content = formatCountResult(selected)
      return nativeTruncated || clipped ? `${content}\n\n${TRUNCATED}` : content
    })
  }

  const rows = output_mode === "content" ? matches : [...counts.keys()].map((file) => ({ file, line: 0, text: "" }))
  const limited = take(rows)
  if (nativeTruncated && limited.length === 0) return `No matches found\n\n${TRUNCATED}`
  return fitGrepRows(limited, maxBytes, (selected, clipped) =>
    formatGrepResult({
      matches: selected,
      totalMatches: selected.length,
      filesSearched: new Set(selected.map(({ file }) => file)).size,
      truncated: nativeTruncated || clipped || limited.length < rows.length,
    }),
  )
}

function mapSearchError(name: "glob" | "grep", error: unknown): string | undefined {
  // Wrapped authorization failures retain their cause for the host to settle.
  if (!(error instanceof Error) || ("error" in error && error.error !== undefined)) return
  const { message } = error
  if (message.startsWith("Search path does not exist: ")) {
    return name === "grep" ? "No matches found" : `Error: ENOENT: ${message}`
  }
  if (name === "grep" && message.startsWith("Invalid regex pattern: ")) {
    return `Error: ${message.slice("Invalid regex pattern: ".length)}`
  }
  if (message.startsWith("Invalid glob in ") || (name === "glob" && message.startsWith("Search path is not a directory: "))) {
    return `Error: ${message}`
  }
}

export async function registerSearchCompatibility(
  ctx: Pick<Plugin.Context, "app" | "location" | "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("search-compatibility")) return
  if (ctx.app.version !== "2.5.1" || ctx.location.workspaceID) return

  const { directory } = ctx.location
  const registration = await ctx.tool.transform((editor) => {
    for (const name of ["glob", "grep"] as const) {
      if (config.disabled_tools?.includes(name)) continue
      editor.update(name, (tool) => {
        if (!tool.output || tool.options?.codemode !== false) return
        const execute = tool.execute
        const schema = name === "glob" ? globInput : grepInput
        tool.input = schema
        tool.output = undefined
        if (name === "grep") {
          tool.description = "Search file contents with a regular expression. Returns matching file paths, matching lines, or per-file counts."
        }
        tool.execute = async (input, context) => {
          const { signal } = context
          signal.throwIfAborted()
          const args = schema.parse(input)
          let result: Result
          try {
            result = await execute({
              pattern: args.pattern,
              path: args.path,
              ...("include" in args ? { include: args.include } : {}),
              ...(name === "glob" ? { hidden: "hidden" in args ? args.hidden ?? true : true } : {}),
              limit: SEARCH_LIMIT,
            }, context)
          } catch (error) {
            if (signal.aborted) throw error
            const content = mapSearchError(name, error)
            if (content === undefined) throw error
            return { content }
          }
          signal.throwIfAborted()
          const content = name === "glob" ? formatGlob(directory, result) : formatGrep(directory, args, result)
          return { content: content ?? result.content, metadata: result.metadata }
        }
      })
    }
  })
  return () => registration.dispose()
}
