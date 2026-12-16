import { isRecord } from "@oh-my-opencode/utils"
import { setTimeout as delay } from "node:timers/promises"
import { responseData, type V2RunClient } from "./v2-http"
import { readV2TodoSnapshot, readV2TranscriptHead } from "./v2-transcript"

export const V2_POLL_INTERVAL_MS = 500

async function readActiveSessions(client: V2RunClient, signal: AbortSignal) {
  const active = responseData(await client.read("session/active", signal))
  if (!isRecord(active)) throw new Error("Invalid OpenCode active session response")
  return new Set(Object.keys(active))
}

export async function isV2SessionActive(client: V2RunClient, sessionId: string, signal: AbortSignal): Promise<boolean> {
  return (await readActiveSessions(client, signal)).has(sessionId)
}

async function scanDescendants(
  client: V2RunClient, sessionId: string, active: Set<string>, signal: AbortSignal,
): Promise<{ sessionIds: Set<string>; hasActiveDescendant: boolean }> {
  const parents = new Set([sessionId])
  for (const parentID of parents) {
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const query = new URLSearchParams({ parentID, limit: "50", ...(cursor && { cursor }) })
      const page = await client.read(`session?${query}`, signal)
      if (!isRecord(page) || !Array.isArray(page.data) || !isRecord(page.cursor)) {
        throw new Error("Invalid OpenCode child session page")
      }
      for (const child of page.data) {
        if (!isRecord(child) || child.parentID !== parentID || typeof child.id !== "string" || !child.id) {
          throw new Error("Invalid OpenCode child session")
        }
        parents.add(child.id)
        if (active.has(child.id)) return { sessionIds: parents, hasActiveDescendant: true }
      }
      cursor = typeof page.cursor.next === "string" ? page.cursor.next : undefined
      if (cursor && cursors.has(cursor)) throw new Error("OpenCode child session listing repeated its pagination cursor")
      if (cursor) cursors.add(cursor)
    } while (cursor)
  }
  return { sessionIds: parents, hasActiveDescendant: false }
}

function relatedActivity(sessionId: string, active: Set<string>, relatedIds: Set<string>): string | undefined {
  if (active.has(sessionId)) return "session activity"
  if ([...active].some((id) => relatedIds.has(id))) return "linked child activity"
}

async function completionBlocker(
  client: V2RunClient,
  sessionPath: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  // Keep unconsumed jobs in scope: their result can still wake the parent after they stop running.
  const query = new URLSearchParams({ sessionID: sessionId, descendants: "true" })
  const jobs = responseData(await client.read(`experimental/job?${query}`, signal))
  if (!Array.isArray(jobs)) throw new Error("Invalid OpenCode background job response")
  if (jobs.length > 0) return "background jobs"

  const inbox = await client.readInbox(sessionPath, signal)
  if (inbox.some((item) => item.type !== "user")) return "queued continuation"
  const active = await readActiveSessions(client, signal)
  if (active.has(sessionId)) return "session activity"
  if (active.size === 0) return
  const firstScan = await scanDescendants(client, sessionId, active, signal)
  if (firstScan.hasActiveDescendant) return "linked child activity"

  const latestActive = await readActiveSessions(client, signal)
  const blocker = relatedActivity(sessionId, latestActive, firstScan.sessionIds)
  if (blocker || ![...latestActive].some((id) => !active.has(id))) return blocker

  const secondScan = await scanDescendants(client, sessionId, latestActive, signal)
  if (secondScan.hasActiveDescendant) return "linked child activity"
  for (const id of secondScan.sessionIds) firstScan.sessionIds.add(id)
  // A known descendant may start during either scan. Check the last sample without walking again.
  return relatedActivity(sessionId, await readActiveSessions(client, signal), firstScan.sessionIds)
}

export async function waitForV2Completion(
  client: V2RunClient,
  sessionPath: string,
  sessionId: string,
  signal: AbortSignal,
  reportWaiting?: (reason: string) => void,
): Promise<void> {
  let quiet = false
  let previousReason: string | undefined
  for (;;) {
    const todos = quiet ? await readV2TodoSnapshot(client, sessionPath, signal) : undefined
    const reason = await completionBlocker(client, sessionPath, sessionId, signal)
    signal.throwIfAborted()
    if (reason && reason !== previousReason) reportWaiting?.(reason)
    if (todos && !reason) {
      const watermark = await readV2TranscriptHead(client, sessionPath, signal)
      signal.throwIfAborted()
      // A continuation may have ended while activity was being checked.
      if (watermark === todos.watermark) {
        if (todos.unfinished > 0) throw new Error(`Run ended with ${todos.unfinished} unfinished OpenCode todo(s)`)
        return
      }
    }
    // A job may settle just before OpenCode queues or starts its parent continuation.
    quiet = reason === undefined
    previousReason = reason
    await delay(V2_POLL_INTERVAL_MS, undefined, { signal })
  }
}
