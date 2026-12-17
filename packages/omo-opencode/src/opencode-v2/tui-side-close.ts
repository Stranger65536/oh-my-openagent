import type { Context, KeymapCommand } from "@opencode/plugin/tui/context"

import { isSessionID, isUsableSideParent, sameLocation, sideParentID } from "./tui-side-session"

type Session = Awaited<ReturnType<Context["client"]["session"]["get"]>>
type CloseCheck = { ok: true } | { ok: false; message: string }

function isRetainedSideSession(session: Session | undefined, sessionID: string): session is Session {
  return (
    session !== undefined &&
    session.id === sessionID &&
    session.parentID === undefined &&
    !session.fork &&
    session.time.archived === undefined &&
    sideParentID(session) !== undefined
  )
}

export function createSideCloseCommand(
  { client: { session }, data, keymap, ui }: Context,
  options: { isActive: () => boolean; routeGeneration: () => number },
): KeymapCommand {
  const warning = (message: string) => ui.toast.show({ message, variant: "warning" })
  let closing: string | undefined
  const currentSessionID = () => {
    if (!options.isActive()) return undefined
    const route = ui.router.current()
    return route.type === "session" && isSessionID(route.sessionID) ? route.sessionID : undefined
  }

  const closeCheck = (sessionID: string): CloseCheck => {
    if (keymap.mode.current() !== "base") {
      return { ok: false, message: "Close is unavailable while a dialog is open." }
    }
    if (keymap.pending().length > 0) {
      return { ok: false, message: "Close is unavailable while a key sequence is pending." }
    }
    const local = data.session.get(sessionID)
    if (!isRetainedSideSession(local, sessionID)) {
      return { ok: false, message: "This is not an OmO side session." }
    }
    if (data.session.pending.list(sessionID).length > 0) {
      return { ok: false, message: "The side session has pending input. Clear it before closing." }
    }
    if ((data.session.permission.list(sessionID) ?? []).length > 0) {
      return { ok: false, message: "The side session is waiting for permission. Resolve it before closing." }
    }
    if ((data.session.form.list(sessionID) ?? []).length > 0) {
      return { ok: false, message: "The side session is waiting for a form. Resolve it before closing." }
    }
    return { ok: true }
  }

  async function close(sessionID: string, generation: number): Promise<void> {
    const isCurrent = () => currentSessionID() === sessionID && options.routeGeneration() === generation
    let side: Session
    try {
      side = await session.get({ sessionID })
    } catch {
      if (isCurrent()) warning("Could not load the side session.")
      return
    }
    if (!isCurrent()) return
    if (!isRetainedSideSession(side, sessionID)) {
      warning("This is not an OmO side session.")
      return
    }
    const parentID = sideParentID(side)
    if (!parentID) {
      warning("This is not an OmO side session.")
      return
    }
    let parent: Session
    try {
      parent = await session.get({ sessionID: parentID })
    } catch {
      if (isCurrent()) warning("Could not load the original session.")
      return
    }
    if (!isCurrent()) return
    if (!isUsableSideParent(parent, parentID) || !sameLocation(parent, side)) {
      warning("The original session is unavailable in this location.")
      return
    }
    const blocked = closeCheck(sessionID)
    if (!isCurrent()) return
    if (!blocked.ok) {
      warning(blocked.message)
      return
    }
    try {
      await session.interrupt({ sessionID })
    } catch {
      if (options.isActive()) warning("The side session could not be stopped. Closing it anyway.")
    }
    if (isCurrent() || (options.isActive() && currentSessionID() === sessionID)) {
      ui.router.navigate({ type: "session", sessionID: parentID })
    }
    try {
      await session.remove({ sessionID })
    } catch {
      if (options.isActive()) {
        warning("Unable to delete the side session. Delete the abandoned side session manually.")
      }
    }
  }

  return {
    id: "omo.side.close",
    title: "Close and delete an OmO side session",
    description: "Return to the original session and delete this retained side session.",
    palette: true,
    bind: "ctrl+c",
    slash: { name: "omo-side-close" },
    enabled: () => currentSessionID() !== undefined,
    run: (_input, event) => {
      if (event && keymap.mode.current() !== "base") return false
      const sessionID = currentSessionID()
      if (!sessionID) return event ? false : undefined
      const blocked = closeCheck(sessionID)
      if (!blocked.ok) {
        if (event) return false
        warning(blocked.message)
        return
      }
      if (closing === sessionID) {
        if (event) return
        warning("The side session is already closing.")
        return
      }
      closing = sessionID
      return close(sessionID, options.routeGeneration()).finally(() => {
        if (closing === sessionID) closing = undefined
      })
    },
  }
}
