import type { Context, KeymapCommand } from "@opencode/plugin/tui/context"

import { isSessionID, isUsableSideParent, sameLocation, sideParentID } from "./tui-side-session"

// shortcut: public V2 keymap has no global key interceptor, so intervening non-Escape keys cannot reset the pair; upgrade if one is exposed.
const DOUBLE_ESCAPE_MAX_INTERVAL_MS = 1_000

export function createSideEscapeCommand(
  { client, data, keymap, ui }: Context,
  options: {
    isActive: () => boolean
    routeGeneration: () => number
    now?: () => number
  },
): { command: KeymapCommand; reset: () => void } {
  const session = client.session
  const now = options.now ?? Date.now
  let firstEscapeAt: number | undefined
  let firstSessionID: string | undefined
  let firstGeneration: number | undefined

  const reset = (): void => {
    firstEscapeAt = undefined
    firstSessionID = undefined
    firstGeneration = undefined
  }

  const currentSessionID = (): string | undefined => {
    if (!options.isActive()) return undefined
    const route = ui.router.current()
    return route.type === "session" && isSessionID(route.sessionID) ? route.sessionID : undefined
  }

  const isIdleSide = (sessionID: string): boolean => {
    const local = data.session.get(sessionID)
    if (!local || sideParentID(local) === undefined) return false
    if (data.session.status(sessionID) !== "idle") return false
    if (data.session.pending.list(sessionID).length > 0) return false
    if ((data.session.permission.list(sessionID) ?? []).length > 0) return false
    if ((data.session.form.list(sessionID) ?? []).length > 0) return false
    return true
  }

  const returnToParent = async (sessionID: string, generation: number): Promise<void> => {
    const isCurrent = () => currentSessionID() === sessionID && options.routeGeneration() === generation
    try {
      const side = await session.get({ sessionID })
      if (!isCurrent()) return
      const parentID = sideParentID(side)
      if (!parentID) return
      const parent = await session.get({ sessionID: parentID })
      if (!isCurrent()) return
      if (!isUsableSideParent(parent, parentID) || !sameLocation(parent, side)) {
        ui.toast.show({ message: "The original session is unavailable in this location.", variant: "warning" })
        return
      }
      if (keymap.mode.current() !== "base" || keymap.pending().length > 0 || !isIdleSide(sessionID)) return
      ui.router.navigate({ type: "session", sessionID: parentID })
    } catch {
      if (isCurrent()) ui.toast.show({ message: "Could not load the original session.", variant: "warning" })
    }
  }

  const command: KeymapCommand = {
    id: "omo.side.escape",
    title: "Return from an OmO side session",
    bind: "escape",
    enabled: () => currentSessionID() !== undefined,
    run: (_input, event) => {
      if (event && (event.eventType !== "press" || event.name !== "escape")) {
        reset()
        return false
      }
      if (keymap.mode.current() !== "base" || keymap.pending().length > 0) {
        reset()
        return false
      }
      const sessionID = currentSessionID()
      if (!sessionID || !isIdleSide(sessionID)) {
        reset()
        return false
      }
      const generation = options.routeGeneration()
      const pressedAt = now()
      if (
        firstEscapeAt === undefined ||
        firstSessionID !== sessionID ||
        firstGeneration !== generation ||
        pressedAt - firstEscapeAt > DOUBLE_ESCAPE_MAX_INTERVAL_MS
      ) {
        firstEscapeAt = pressedAt
        firstSessionID = sessionID
        firstGeneration = generation
        return false
      }
      reset()
      return returnToParent(sessionID, generation)
    },
  }

  return { command, reset }
}
