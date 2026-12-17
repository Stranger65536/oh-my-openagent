import { existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"

type AssertInput = Parameters<Plugin.Context["permission"]["assert"]>[0]
export type SearchPermission = Pick<Plugin.Context["permission"], "assert">
type InvocationContext = Pick<ToolContext, "sessionID" | "agent" | "messageID" | "id">

export interface SearchLocation {
  readonly directory: string
  readonly projectDirectory?: string
}

export interface SearchPermissionInput {
  readonly name: "glob" | "grep"
  readonly pattern: string
  readonly path?: string
  readonly hidden?: boolean
  readonly include?: string
  readonly limit: number
  readonly searchPath: string
  readonly location: SearchLocation
  readonly context: InvocationContext
  readonly permission: SearchPermission
}

function windowsPath(value: string): string {
  if (process.platform !== "win32") return value
  return value
    .replace(/^\/([a-zA-Z]):(?:[\\/]|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`)
    .replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`)
    .replace(/^\/cygdrive\/([a-zA-Z])(?:\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`)
    .replace(/^\/mnt\/([a-zA-Z])(?:\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`)
}

export function resolveSearchPath(directory: string, input: string, home = homedir()): string {
  const normalized = windowsPath(input)
  const expanded =
    normalized === "~"
      ? home
      : normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))
        ? join(home, normalized.slice(2))
        : normalized
  return resolve(directory, expanded)
}

function contains(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
}

function slash(value: string): string {
  return process.platform === "win32" ? value.replaceAll("\\", "/") : value
}

function projectRoot(start: string): string | undefined {
  for (let current = start; ; current = dirname(current)) {
    if (existsSync(join(current, ".git")) || existsSync(join(current, ".hg"))) return current
    if (dirname(current) === current) return undefined
  }
}

// shortcut: local host only; mirrors stock FileAccess for local paths and skips machine/workspace environments (preview excludes workspaceID).
function externalDirectory(absolute: string, kind: "directory" | undefined): { resources: string[]; save: string[] } {
  let directory: string
  if (kind === "directory") directory = absolute
  else {
    let isDirectory = false
    try {
      isDirectory = statSync(absolute).isDirectory()
    } catch {
      isDirectory = false
    }
    directory = isDirectory ? absolute : dirname(absolute)
  }
  const contents = slash(join(directory, "*"))
  const root = projectRoot(directory)
  return { resources: [contents], save: [root ? slash(join(root, "*")) : contents] }
}

export async function assertSearchPermissions(input: SearchPermissionInput): Promise<void> {
  const invocation = {
    sessionID: input.context.sessionID,
    agent: input.context.agent,
    source: { type: "tool" as const, messageID: String(input.context.messageID), id: String(input.context.id) },
  } satisfies Pick<AssertInput, "sessionID" | "agent" | "source">
  const { directory, projectDirectory } = input.location
  const internal =
    contains(directory, input.searchPath) ||
    (projectDirectory !== undefined &&
      projectDirectory !== dirname(projectDirectory) &&
      contains(projectDirectory, input.searchPath))
  if (!internal) {
    const boundary = externalDirectory(input.searchPath, input.name === "glob" ? "directory" : undefined)
    await input.permission.assert({
      ...invocation,
      action: "external_directory",
      resources: boundary.resources,
      save: boundary.save,
    })
  }
  const metadata: Record<string, unknown> =
    input.name === "glob"
      ? {
          root: input.path ?? ".",
          ...(input.path === undefined ? {} : { path: input.path }),
          ...(input.hidden === undefined ? {} : { hidden: input.hidden }),
          limit: input.limit,
        }
      : {
          root: ".",
          ...(input.path === undefined ? {} : { path: input.path }),
          ...(input.include === undefined ? {} : { include: input.include }),
          limit: input.limit,
        }
  await input.permission.assert({
    ...invocation,
    action: input.name,
    resources: [input.pattern],
    save: ["*"],
    metadata,
  })
}
