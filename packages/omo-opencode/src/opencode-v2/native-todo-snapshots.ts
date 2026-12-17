import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { rememberLatest } from "../shared/remember-latest"
import { normalizeTodos, parseStoredNativeTodoSnapshot, type NativeTodoSnapshot } from "./native-todo-parse"

const MAX_SNAPSHOT_SESSIONS = 256
const STORAGE_PREFIX = "native-todo-snapshot:"
const HOOK_NAME = "native-todo-snapshots"

type SnapshotStorage = Pick<Plugin.Context["storage"], "get" | "set" | "remove">
type NativeTodoSnapshotStore = {
  record(event: ToolHooks["execute.after"]): Promise<void>
  get(sessionID: string): Promise<NativeTodoSnapshot | undefined>
  remove(sessionID: string): Promise<void>
  dispose(): void
}

function storageKey(sessionID: string): string {
  return `${STORAGE_PREFIX}${sessionID}`
}

function serializeSnapshot(snapshot: NativeTodoSnapshot): Parameters<Plugin.Context["storage"]["set"]>[1] {
  return {
    todos: snapshot.todos.map((todo) => ({
      content: todo.content,
      status: todo.status,
      ...(todo.priority === undefined ? {} : { priority: todo.priority }),
    })),
    ...(snapshot.messageID === undefined ? {} : { messageID: snapshot.messageID }),
  }
}

function parseTodoWriteEvent(
  event: ToolHooks["execute.after"],
): { sessionID: string; snapshot: NativeTodoSnapshot } | undefined {
  if (event.tool.trim().toLowerCase() !== "todowrite") return
  if (event.status !== "completed" || !isPlainRecord(event.result)) return
  if (typeof event.sessionID !== "string" || event.sessionID.length === 0) return
  if (!isPlainRecord(event.input) || !Array.isArray(event.input.todos)) return
  const todos = normalizeTodos(event.input.todos)
  if (!todos) return
  const messageID = typeof event.messageID === "string" && event.messageID.length > 0 ? event.messageID : undefined
  return {
    sessionID: event.sessionID,
    snapshot: { todos, ...(messageID === undefined ? {} : { messageID }) },
  }
}

function createNativeTodoSnapshotStore(storage?: SnapshotStorage): NativeTodoSnapshotStore {
  const snapshots = new Map<string, NativeTodoSnapshot>()
  let active = true
  const logFailure = (message: string, extra: Record<string, unknown>) =>
    active ? log(`[opencode-v2] ${HOOK_NAME} ${message}`, extra) : undefined

  return {
    async record(event) {
      if (!active) return
      const parsed = parseTodoWriteEvent(event)
      if (!parsed) return
      rememberLatest(snapshots, parsed.sessionID, parsed.snapshot, MAX_SNAPSHOT_SESSIONS)
      if (!storage) return
      try {
        await storage.set(storageKey(parsed.sessionID), serializeSnapshot(parsed.snapshot))
      } catch (error) {
        logFailure("snapshot save failed", { sessionID: parsed.sessionID, errorType: errorType(error) })
      }
    },
    async get(sessionID) {
      if (!active) return
      const cached = snapshots.get(sessionID)
      if (cached) {
        rememberLatest(snapshots, sessionID, cached, MAX_SNAPSHOT_SESSIONS)
        return cached
      }
      if (!storage) return
      let stored: unknown
      try {
        stored = await storage.get(storageKey(sessionID))
      } catch (error) {
        logFailure("snapshot load failed", { sessionID, errorType: errorType(error) })
        return
      }
      if (!active) return
      const parsed = parseStoredNativeTodoSnapshot(stored)
      if (!parsed) return
      rememberLatest(snapshots, sessionID, parsed, MAX_SNAPSHOT_SESSIONS)
      return parsed
    },
    async remove(sessionID) {
      snapshots.delete(sessionID)
      if (!storage) return
      try {
        await storage.remove(storageKey(sessionID))
      } catch (error) {
        logFailure("snapshot delete failed", { sessionID, errorType: errorType(error) })
      }
    },
    dispose() {
      if (!active) return
      active = false
      snapshots.clear()
    },
  }
}

const snapshotStores = new WeakMap<object, NativeTodoSnapshotStore>()

export async function readStoredNativeTodoSnapshot(
  session: object,
  sessionID: string,
): Promise<NativeTodoSnapshot | undefined> {
  return snapshotStores.get(session)?.get(sessionID)
}

export async function visibleNativeTodoSnapshot(
  session: object,
  sessionID: string,
  visibleMessages: readonly unknown[],
  revertBoundary: string | undefined,
): Promise<NativeTodoSnapshot | undefined> {
  const snapshot = await readStoredNativeTodoSnapshot(session, sessionID)
  if (snapshot === undefined || revertBoundary === undefined) return snapshot
  if (snapshot.messageID === undefined) return
  return visibleMessages.some((message) => isPlainRecord(message) && message.id === snapshot.messageID)
    ? snapshot
    : undefined
}

export async function registerNativeTodoSnapshots(
  ctx: Pick<Plugin.Context, "location" | "tool" | "session" | "event" | "storage">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return
  const store = createNativeTodoSnapshotStore(ctx.storage)
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let active = true
  let watching: Promise<void> | undefined

  async function observeDeletion(): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: stop.signal })) {
        if (!active || stop.signal.aborted) return
        if (
          event.location &&
          (event.location.directory !== ctx.location.directory ||
            event.location.workspaceID !== ctx.location.workspaceID)
        ) {
          continue
        }
        const sessionID = event.data.sessionID
        if (typeof sessionID !== "string" || sessionID.length === 0) continue
        await store.remove(sessionID)
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log(`[opencode-v2] ${HOOK_NAME} could not observe session deletion`, { errorType: errorType(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (!active) return
    active = false
    store.dispose()
    if (snapshotStores.get(ctx.session) === store) snapshotStores.delete(ctx.session)
    stop.abort()
    const results = await Promise.allSettled([
      ...registrations.splice(0).map(async (registration) => registration.dispose()),
      watching,
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 native todo snapshot cleanup failed")
  }

  try {
    snapshotStores.set(ctx.session, store)
    registrations.push(
      await ctx.tool.hook("execute.after", async (event) => {
        if (active) await store.record(event)
      }),
    )
    watching = observeDeletion()
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 native todo snapshot setup and cleanup failed")
    }
    throw error
  }
}
