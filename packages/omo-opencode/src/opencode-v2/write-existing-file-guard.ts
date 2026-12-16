import { realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { Info, ToolHooks } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { OhMyOpenCodeConfig } from "../config"

const MAX_SESSIONS = 256
const MAX_PATHS_PER_SESSION = 1024
const MAX_PENDING_READS = 1024

const writeFieldDescriptions = {
  path: "Path to the file to write to",
  content: "Content to write to the file",
}
const writeInput = z.looseObject({
  path: z.string().describe(writeFieldDescriptions.path),
  content: z.string().describe(writeFieldDescriptions.content),
})

function isStockWriteInput(input: Info["input"]): boolean {
  if (typeof input !== "function" || !("ast" in input) || "~standard" in input) return false
  const { ast } = input
  if (ast._tag !== "Objects" || ast.checks || ast.encoding || ast.context || ast.annotations || ast.encodingChecks) return false
  if (ast.propertySignatures.length !== 2 || ast.indexSignatures.length !== 0) return false

  return ast.propertySignatures.every(({ name, type }) =>
    (name === "path" || name === "content") &&
    type._tag === "String" && !type.checks && !type.encoding && !type.context &&
    type.annotations?.description === writeFieldDescriptions[name] && Reflect.ownKeys(type.annotations).length === 1,
  )
}

function resolveLocalPath(directory: string, input: string): string | undefined {
  const path =
    process.platform === "win32"
      ? input
          .replace(/^\/([a-z]):(?:[\\/]|$)/i, (_, drive: string) => `${drive}:/`)
          .replace(/^\/(?:(?:cygdrive|mnt)\/)?([a-z])(?:\/|$)/i, (_, drive: string) => `${drive}:/`)
      : input
  // Machine-qualified paths and virtual skills do not identify local files.
  if (!isAbsolute(path) && /^[a-z][\w+.-]*:/i.test(path)) return
  if (path === "~") return homedir()
  if (path.startsWith("~/") || (sep === "\\" && path.startsWith("~\\"))) return join(homedir(), path.slice(2))
  return resolve(directory, path)
}

function canonicalPath(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    // Let stock handle paths the guard cannot resolve, including missing files.
    return undefined
  }
}

function readVersion(path: string): string | undefined {
  try {
    const file = statSync(path, { bigint: true, throwIfNoEntry: false })
    if (file?.isFile()) return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`
  } catch {
    // If metadata cannot be confirmed, the Read cannot establish a grant.
    return undefined
  }
}

function rememberLatest<Key, Value>(map: Map<Key, Value>, key: Key, value: Value, limit: number) {
  map.delete(key)
  map.set(key, value)
  if (map.size <= limit) return
  const oldest = map.keys().next()
  if (!oldest.done) map.delete(oldest.value)
}

function readCallKey(event: ToolHooks["execute.before"] | ToolHooks["execute.after"]): string {
  return JSON.stringify([event.sessionID, event.messageID, event.id])
}

export async function registerWriteExistingFileGuard(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("write-existing-file-guard") || ctx.location.workspaceID) return

  const directory = ctx.location.directory
  const root = canonicalPath(directory)
  if (!root) return
  const grants = new Map<string, Map<string, true>>()
  const pendingReads = new Map<string, { sessionID: string; path: string; version: string }>()

  const existingPath = (input: unknown) => {
    if (!isPlainRecord(input) || typeof input.path !== "string" || !input.path) return
    const resolved = resolveLocalPath(directory, input.path)
    const path = resolved && canonicalPath(resolved)
    if (!path) return
    const withinRoot = relative(root, path)
    if (withinRoot === ".." || withinRoot.startsWith(`..${sep}`) || isAbsolute(withinRoot)) return
    return path
  }

  let active = true
  const beforeWriteOrRead = (event: ToolHooks["execute.before"]) => {
    if (!active || (event.tool !== "read" && event.tool !== "write")) return
    let bypass = false
    if (event.tool === "write" && isPlainRecord(event.input) && Object.hasOwn(event.input, "overwrite")) {
      const { overwrite, ...input } = event.input
      event.input = input
      bypass = overwrite === true || (typeof overwrite === "string" && overwrite.toLowerCase() === "true")
    }
    const path = existingPath(event.input)
    if (event.tool === "read") {
      const key = readCallKey(event)
      const version = path && readVersion(path)
      if (path && version) {
        rememberLatest(pendingReads, key, { sessionID: event.sessionID, path, version }, MAX_PENDING_READS)
      } else {
        pendingReads.delete(key)
      }
      return
    }
    if (!path) return

    if (!bypass && !path.split(sep).includes(".omo")) {
      const session = grants.get(event.sessionID)
      if (!session?.delete(path)) throw new Error("File already exists. Use edit tool instead.")
      if (session.size === 0) grants.delete(event.sessionID)
      else rememberLatest(grants, event.sessionID, session, MAX_SESSIONS)
    }
    // V1 invalidates other sessions at admission, even if stock subsequently rejects the Write.
    for (const [sessionID, reads] of grants) {
      if (sessionID === event.sessionID) continue
      reads.delete(path)
      if (reads.size === 0) grants.delete(sessionID)
    }
    for (const [key, read] of pendingReads) {
      if (read.sessionID !== event.sessionID && read.path === path) pendingReads.delete(key)
    }
  }

  const afterRead = (event: ToolHooks["execute.after"]) => {
    if (!active) return
    const key = readCallKey(event)
    const started = pendingReads.get(key)
    pendingReads.delete(key)
    if (!started || event.tool !== "read" || event.status !== "completed") return
    const output = event.result.output
    if (!isPlainRecord(output) || (output.type !== "text" && output.type !== "media")) return
    const path = existingPath(event.input)
    // A recovered path or a changed target during Read cannot establish a grant.
    if (path !== started.path || readVersion(path) !== started.version) return

    const reads = grants.get(event.sessionID) ?? new Map<string, true>()
    rememberLatest(reads, path, true, MAX_PATHS_PER_SESSION)
    rememberLatest(grants, event.sessionID, reads, MAX_SESSIONS)
  }

  const registrations: { dispose(): Promise<void> }[] = []
  const cleanup = async () => {
    active = false
    pendingReads.clear()
    grants.clear()
    const results = await Promise.allSettled(registrations.splice(0).map(async (registration) => registration.dispose()))
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 write guard cleanup failed")
  }

  try {
    registrations.push(await ctx.tool.hook("execute.before", beforeWriteOrRead))
    registrations.push(await ctx.tool.hook("execute.after", afterRead))
    if (ctx.app.version === "2.5.1") {
      registrations.push(await ctx.tool.transform((editor) => {
        editor.update("write", (tool) => {
          // Replacing a customized schema could drop validation added by another plugin.
          if (isStockWriteInput(tool.input)) tool.input = writeInput
        })
      }))
    }
    return cleanup
  } catch (error) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 write guard setup and cleanup failed")
    }
    throw error
  }
}
