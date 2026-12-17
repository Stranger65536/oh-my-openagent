import type { ToolContext } from "@opencode/plugin/promise/tool"
import { spawn } from "../shared/bun-spawn-shim"
import { resolveGrepCliWithAutoInstall, type ResolvedCli } from "../shared/ripgrep-cli"
import { runRg, runRgCount, type SearchProcessSpawner } from "../tools/grep/cli"
import { formatCountResult, formatGrepResult } from "../tools/grep/result-formatter"
import { runRgFiles } from "../tools/glob/cli"
import { formatGlobResult } from "../tools/glob/result-formatter"
import {
  assertSearchPermissions,
  resolveSearchPath,
  type SearchLocation,
  type SearchPermission,
} from "./search-permission"

const SEARCH_LIMIT = 100

export interface SearchV1Deps {
  readonly resolveCli?: () => Promise<ResolvedCli>
  readonly spawner?: SearchProcessSpawner
}

export interface GlobSearchArgs {
  pattern: string
  path?: string
  hidden?: boolean
}

export interface GrepSearchArgs {
  pattern: string
  path?: string
  include?: string
  output_mode?: "content" | "files_with_matches" | "count"
  head_limit?: number
}

export interface RunV1SearchInput {
  readonly name: "glob" | "grep"
  readonly args: GlobSearchArgs | GrepSearchArgs
  readonly location: SearchLocation
  readonly context: ToolContext
  readonly permission: SearchPermission
  readonly deps?: SearchV1Deps
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function executeGlob(
  args: GlobSearchArgs,
  searchPath: string,
  context: ToolContext,
  deps: SearchV1Deps,
): Promise<string> {
  try {
    const cli = await (deps.resolveCli ?? resolveGrepCliWithAutoInstall)()
    const result = await runRgFiles(
      { pattern: args.pattern, paths: [searchPath], hidden: args.hidden ?? true, signal: context.signal },
      cli,
      deps.spawner ?? spawn,
    )
    context.signal.throwIfAborted()
    return formatGlobResult(result)
  } catch (error) {
    context.signal.throwIfAborted()
    return `Error: ${message(error)}`
  }
}

async function executeGrep(
  args: GrepSearchArgs,
  searchPath: string,
  context: ToolContext,
  deps: SearchV1Deps,
): Promise<string> {
  try {
    const cli = await (deps.resolveCli ?? resolveGrepCliWithAutoInstall)()
    const globs = args.include ? [args.include] : undefined
    const outputMode = args.output_mode ?? "files_with_matches"
    const headLimit = args.head_limit ?? 0
    if (outputMode === "count") {
      const results = await runRgCount(
        { pattern: args.pattern, paths: [searchPath], globs, signal: context.signal },
        cli,
        deps.spawner ?? spawn,
      )
      context.signal.throwIfAborted()
      return formatCountResult(headLimit > 0 ? results.slice(0, headLimit) : results)
    }
    const result = await runRg(
      { pattern: args.pattern, paths: [searchPath], globs, context: 0, outputMode, headLimit, signal: context.signal },
      cli,
      deps.spawner ?? spawn,
    )
    context.signal.throwIfAborted()
    return formatGrepResult(result)
  } catch (error) {
    context.signal.throwIfAborted()
    return `Error: ${message(error)}`
  }
}

export async function runV1Search(input: RunV1SearchInput): Promise<string> {
  const { name, args, location, context, permission, deps = {} } = input
  const searchPath = resolveSearchPath(location.directory, args.path ?? ".")
  await assertSearchPermissions({
    name,
    pattern: args.pattern,
    path: args.path,
    hidden: name === "glob" ? ((args as GlobSearchArgs).hidden ?? true) : undefined,
    include: name === "grep" ? (args as GrepSearchArgs).include : undefined,
    limit: SEARCH_LIMIT,
    searchPath,
    location,
    context,
    permission,
  })
  context.signal.throwIfAborted()
  return name === "glob"
    ? executeGlob(args as GlobSearchArgs, searchPath, context, deps)
    : executeGrep(args as GrepSearchArgs, searchPath, context, deps)
}
