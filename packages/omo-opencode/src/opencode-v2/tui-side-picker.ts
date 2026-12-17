import type { Context, KeymapCommand } from "@opencode/plugin/tui/context"

import type { BeginPicker } from "./tui-picker-invocation"
import { isSessionID, isUsableSideParent, sameLocation, sideParentID } from "./tui-side-session"

type Sessions = Context["client"]["session"]
type Session = Awaited<ReturnType<Sessions["get"]>>
const STATUS_TIMEOUT_MS = 1_000
const outcomes = { succeeded: "Succeeded", failed: "Failed", interrupted: "Interrupted" }

function isRetainedSide(side: Session, parent: Session): boolean {
  return isSessionID(side.id) && side.parentID === undefined && !side.fork &&
    side.time.archived === undefined && sideParentID(side) === parent.id && sameLocation(side, parent)
}

async function loadActiveStatus(session: Sessions, activation: AbortSignal) {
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

export function createSidePickerCommand(
  { client: { session }, keymap, ui }: Context,
  signal: AbortSignal,
  beginPicker: BeginPicker,
  onPickerOpen?: () => void,
): KeymapCommand {
  const currentSession = () => {
    const route = ui.router.current()
    return !signal.aborted && route.type === "session" && isSessionID(route.sessionID) ? route.sessionID : undefined
  }
  const warning = (message: string) => ui.toast.show({ message, variant: "warning" })

  return {
    id: "omo.sides",
    title: "Open a retained OmO side session",
    palette: true,
    // xterm encodes Ctrl+/ as 0x1f, which OpenTUI reports as ctrl+_; keep all three aliases.
    bind: "ctrl+/,ctrl+_,ctrl+7",
    slash: { name: "omo-sides" },
    enabled: () => currentSession() !== undefined,
    run: (_input, event) => {
      if (event && keymap.mode.current() !== "base") return false
      onPickerOpen?.()
      return pick()
    },
  }

  async function pick(): Promise<void> {
    const parentID = currentSession()
    if (!parentID) return
    const invocation = beginPicker()
    if (!invocation) return
    const isCurrent = () => currentSession() === parentID && invocation.isCurrent()
    const canPresent = () => isCurrent() && keymap.mode.current() !== "modal"
    const request = { signal }
    try {
      const parent = await session.get({ sessionID: parentID }, request)
      if (!canPresent()) return
      if (!isUsableSideParent(parent, parentID) || parent.time.archived !== undefined) {
        warning("Open the original session to choose a retained side session.")
        return
      }

      const retained = new Map<string, Session>()
      const seenCursors = new Set<string>()
      let cursor: string | undefined
      do {
        const page = await session.list({ parentID: null, archived: false, directory: parent.location.directory, cursor }, request)
        if (!canPresent()) return
        for (const side of page.data) {
          if (isRetainedSide(side, parent)) retained.set(side.id, side)
        }
        cursor = page.cursor.next ?? undefined
        if (cursor && seenCursors.has(cursor)) throw new Error("Repeated retained side session cursor")
        if (cursor) seenCursors.add(cursor)
      } while (cursor)

      if (!retained.size) {
        ui.toast.show({ message: "No retained OmO side sessions for this session.", variant: "info" })
        return
      }

      const active = await loadActiveStatus(session, signal)
      if (!canPresent()) return
      const sorted = [...retained.values()].sort((left, right) =>
        left.time.created - right.time.created || left.id.localeCompare(right.id))
      const selected = await ui.dialog.select({
        title: "Retained OmO side sessions",
        options: sorted.map((side) => {
          const status = active?.[side.id]?.type === "running"
            ? "Running"
            : active ? (side.outcome ? outcomes[side.outcome] : "Idle") : "Status unavailable"
          return {
            value: side.id,
            title: side.title?.replace(/\s+/g, " ").trim() || "OmO side session",
            description: `${status} · ${side.id}`,
          }
        }),
      })
      if (!selected || !isCurrent()) return
      if (!retained.has(selected)) {
        if (canPresent()) warning("That side session is no longer available here.")
        return
      }

      const [latestParent, side] = await Promise.all([
        session.get({ sessionID: parentID }, request),
        session.get({ sessionID: selected }, request),
      ])
      if (!canPresent()) return
      if (!isUsableSideParent(latestParent, parentID) || latestParent.time.archived !== undefined ||
        !sameLocation(latestParent, parent) || side.id !== selected || !isRetainedSide(side, latestParent)) {
        warning("That side session is no longer available here.")
        return
      }
      ui.router.navigate({ type: "session", sessionID: side.id })
    } catch {
      if (canPresent()) warning("Could not load retained OmO side sessions.")
    } finally {
      invocation.release()
    }
  }
}
