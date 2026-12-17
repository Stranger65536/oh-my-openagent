import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { Result, ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { drainSkipsAfter, type FsyncSkipEntry } from "../shared/fsync-skip-tracker"
import { formatFsyncSkipWarning } from "../shared/fsync-skip-warning-formatter"
import { rememberLatest } from "../shared/remember-latest"

const HOOK_NAME = "fsync-skip-warning"
export const FSYNC_SKIP_MAX_PENDING_STARTS = 1024

type BeforeEvent = ToolHooks["execute.before"]
type AfterEvent = ToolHooks["execute.after"]

export interface FsyncSkipWarningDeps {
  readonly drainSkipsAfter?: (timestampMs: number) => FsyncSkipEntry[]
  readonly formatWarning?: (entries: FsyncSkipEntry[]) => string
  readonly now?: () => number
}

function callKey(event: BeforeEvent | AfterEvent): string {
  return JSON.stringify([event.sessionID, event.messageID, event.id])
}

function appendWarning(text: string, warning: string): string {
  return `${text}\n\n${warning}`
}

function appendWarningToResult(result: Result, warning: string): Result {
  const { content } = result
  if (typeof content === "string") return { ...result, content: appendWarning(content, warning) }
  if (Array.isArray(content)) {
    let lastText = -1
    for (let index = content.length - 1; index >= 0; index -= 1) {
      if (content[index]?.type === "text") {
        lastText = index
        break
      }
    }
    if (lastText === -1) return { ...result, content: [...content, { type: "text", text: warning }] }
    return {
      ...result,
      content: content.map((part, index) =>
        index === lastText && part.type === "text" ? { ...part, text: appendWarning(part.text, warning) } : part,
      ),
    }
  }
  if (typeof result.output === "string") return { ...result, output: appendWarning(result.output, warning) }
  if (isPlainRecord(result.output) && typeof result.output.output === "string") {
    return { ...result, output: { ...result.output, output: appendWarning(result.output.output, warning) } }
  }
  return { ...result, content: warning }
}

export async function registerFsyncSkipWarning(
  ctx: Pick<Plugin.Context, "location" | "tool">,
  config: OhMyOpenCodeConfig | undefined,
  deps: FsyncSkipWarningDeps = {},
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME) || ctx.location.workspaceID) return undefined

  const now = deps.now ?? (() => Date.now())
  const drain = deps.drainSkipsAfter ?? drainSkipsAfter
  const format = deps.formatWarning ?? formatFsyncSkipWarning
  // shortcut: pending call starts are a bounded 1024-entry LRU without a TTL sweeper; no V2 write path records
  // tolerant-fsync skips yet, so the hook stays inert until a V2 writer calls recordFsyncSkip. Upgrade when one lands.
  const pendingStarts = new Map<string, number>()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let active = true
  let disposed = false

  const before = (event: BeforeEvent) => {
    if (!active) return
    rememberLatest(pendingStarts, callKey(event), now(), FSYNC_SKIP_MAX_PENDING_STARTS)
  }

  const after = (event: AfterEvent) => {
    if (!active) return
    const key = callKey(event)
    const startTimestamp = pendingStarts.get(key) ?? 0
    pendingStarts.delete(key)
    const warning = format(drain(startTimestamp))
    if (warning.length === 0) return
    if (event.status === "completed") {
      event.result = appendWarningToResult(event.result, warning)
      return
    }
    const target = event.error as { message: string }
    target.message = appendWarning(target.message, warning)
  }

  const cleanup = async () => {
    if (disposed) return
    disposed = true
    active = false
    pendingStarts.clear()
    const results = await Promise.allSettled(
      registrations.splice(0).map(async (registration) => registration.dispose()),
    )
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 fsync skip warning cleanup failed")
  }

  try {
    registrations.push(await ctx.tool.hook("execute.before", before))
    registrations.push(await ctx.tool.hook("execute.after", after))
    return cleanup
  } catch (error) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 fsync skip warning setup and cleanup failed")
    }
    throw error
  }
}
