import type { Plugin } from "@opencode/plugin"
import { z } from "zod"
import type { OhMyOpenCodeConfig } from "../config"
import { runNativeSearchFallback } from "./search-native-fallback"
import { runV1Search, type SearchV1Deps } from "./search-v1"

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
  output_mode: z
    .enum(["content", "files_with_matches", "count"])
    .optional()
    .describe("Matching lines, matching file paths (default), or counts of matching lines per file."),
  head_limit: z
    .number()
    .optional()
    .describe("Limit the selected output mode to the first N entries. 0 means no limit."),
})

type SearchCompatibilityContext = Pick<Plugin.Context, "app" | "location" | "tool"> & {
  readonly permission?: Pick<Plugin.Context["permission"], "assert">
}

export async function registerSearchCompatibility(
  ctx: SearchCompatibilityContext,
  config: OhMyOpenCodeConfig | undefined,
  deps?: SearchV1Deps,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("search-compatibility")) return
  if (ctx.app.version !== "2.5.1" || ctx.location.workspaceID) return

  const { directory } = ctx.location
  const projectDirectory = ctx.location.project?.directory
  // Without the public permission API, keep the native wrapper so search authorization stays host-owned.
  const permission = typeof ctx.permission?.assert === "function" ? ctx.permission : undefined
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
          tool.description =
            "Search file contents with a regular expression. Returns matching file paths, matching lines, or per-file counts."
        }
        tool.execute = async (input, context) => {
          const { signal } = context
          signal.throwIfAborted()
          const args = schema.parse(input)
          if (permission) {
            const content = await runV1Search({
              name,
              args,
              location: { directory, projectDirectory },
              context,
              permission,
              deps,
            })
            signal.throwIfAborted()
            return { content }
          }
          return runNativeSearchFallback({ name, args, directory, context, execute })
        }
      })
    }
  })
  return () => registration.dispose()
}
