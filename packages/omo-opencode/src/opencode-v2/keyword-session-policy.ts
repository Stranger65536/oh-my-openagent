import type { Plugin } from "@opencode/plugin"
import { log } from "../shared/logger"
import { sideParentID } from "./tui-side-session"

const MAX_TRACKED_SESSIONS = 256

export type KeywordSessionKind = "main" | "side" | "child" | "unknown"
type KnownKeywordSessionKind = Exclude<KeywordSessionKind, "unknown">
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>

export function classifyKeywordSession(session: SessionInfo, sessionID: string): KnownKeywordSessionKind | undefined {
  if (!session || session.id !== sessionID) return undefined
  if (typeof session.parentID === "string" && session.parentID.length > 0) return "child"
  if (sideParentID(session) !== undefined) return "side"
  return "main"
}

export function createKeywordSessionPolicy(session: Pick<Plugin.Context["session"], "get">, isActive: () => boolean) {
  const kinds = new Map<string, KnownKeywordSessionKind>()
  let disposed = false

  async function kind(sessionID: string): Promise<KeywordSessionKind> {
    if (disposed || !isActive()) return "unknown"
    const cached = kinds.get(sessionID)
    if (cached) return cached
    if (typeof session.get !== "function") return "unknown"
    let info: SessionInfo
    try {
      info = await session.get({ sessionID })
    } catch (error) {
      if (!disposed && isActive()) {
        log("[opencode-v2] keyword hooks could not read the session", { sessionID, error: String(error) })
      }
      return "unknown"
    }
    if (disposed || !isActive()) return "unknown"
    const resolved = classifyKeywordSession(info, sessionID)
    if (!resolved) return "unknown"
    if (kinds.size >= MAX_TRACKED_SESSIONS) {
      const oldest = kinds.keys().next().value
      if (oldest !== undefined) kinds.delete(oldest)
    }
    kinds.set(sessionID, resolved)
    return resolved
  }

  function forget(sessionID: string): void {
    kinds.delete(sessionID)
  }

  function clear(): void {
    disposed = true
    kinds.clear()
  }

  return { kind, forget, clear }
}
