import type { Context } from "@opencode/plugin/tui/context"

import { isRetainedSideForParent, isUsableSideParent, sameLocation, sideParentID } from "./tui-side-session"

export type PickerSessions = Context["client"]["session"]
export type PickerSession = Awaited<ReturnType<PickerSessions["get"]>>
export type PickerRequest = { signal: AbortSignal }

const STATUS_TIMEOUT_MS = 1_000
const outcomes = { succeeded: "Succeeded", failed: "Failed", interrupted: "Interrupted" }

export async function loadActiveStatus(session: PickerSessions, activation: AbortSignal) {
  const signal = AbortSignal.any([activation, AbortSignal.timeout(STATUS_TIMEOUT_MS)])
  if (signal.aborted) return

  const unavailable = Promise.withResolvers<undefined>()
  const onAbort = () => unavailable.resolve(undefined)
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    return await Promise.race([session.active({ signal }), unavailable.promise])
  } catch {
    return undefined
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

export async function resolvePickerParent(
  session: PickerSessions,
  current: PickerSession,
  currentID: string,
  request: PickerRequest,
): Promise<PickerSession | undefined> {
  if (current.id !== currentID) return undefined
  if (isUsableSideParent(current, currentID) && current.time.archived === undefined) return current
  if (current.parentID !== undefined || current.fork || current.time.archived !== undefined) return undefined
  const parentID = sideParentID(current)
  if (!parentID) return undefined
  const parent = await session.get({ sessionID: parentID }, request)
  if (!isUsableSideParent(parent, parentID) || parent.time.archived !== undefined || !sameLocation(parent, current))
    return undefined
  return parent
}

export function statusDescription(
  side: PickerSession,
  active: Awaited<ReturnType<PickerSessions["active"]>> | undefined,
): string {
  const status =
    active?.[side.id]?.type === "running"
      ? "Running"
      : active
        ? side.outcome
          ? outcomes[side.outcome]
          : "Idle"
        : "Status unavailable"
  return `${status} · ${side.id}`
}

export async function listRetainedSides(
  session: PickerSessions,
  parent: PickerSession,
  request: PickerRequest,
  canPresent: () => boolean,
): Promise<Map<string, PickerSession> | undefined> {
  const retained = new Map<string, PickerSession>()
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await session.list(
      { parentID: null, archived: false, directory: parent.location.directory, cursor },
      request,
    )
    if (!canPresent()) return undefined
    for (const side of page.data) {
      if (isRetainedSideForParent(side, parent)) retained.set(side.id, side)
    }
    cursor = page.cursor.next ?? undefined
    if (cursor && seenCursors.has(cursor)) throw new Error("Repeated retained side session cursor")
    if (cursor) seenCursors.add(cursor)
  } while (cursor)
  return retained
}
