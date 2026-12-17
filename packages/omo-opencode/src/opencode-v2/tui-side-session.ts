import type { Context, KeymapCommand } from "@opencode/plugin/tui/context"

import { createSideCreator } from "./tui-side-create"
import { isSessionID, isUsableSideParent, sameLocation, sideParentID } from "./tui-side-session-record"

export {
  SIDE_PARENT_KEY,
  isRetainedSideForParent,
  isSessionID,
  isUsableSideParent,
  sameLocation,
  sideParentID,
} from "./tui-side-session-record"

export function createSideSessionCommands(
  { client, ui }: Context,
  isActive: () => boolean,
  routeGeneration: () => number,
  sideCreator = createSideCreator({ client, ui }),
): KeymapCommand[] {
  const session = client.session
  const currentSession = () => {
    const route = ui.router.current()
    return isActive() && route.type === "session" && isSessionID(route.sessionID) ? route.sessionID : undefined
  }
  const captureRoute = (sessionID: string) => {
    const generation = routeGeneration()
    return () => currentSession() === sessionID && routeGeneration() === generation
  }
  const showWarning = (message: string) => ui.toast.show({ title: "OmO BTW preview", message, variant: "warning" })

  return [
    {
      id: "omo.side",
      title: "Open a standalone OmO side session",
      description: "Start a text-only side session without copying parent context.",
      palette: true,
      slash: { name: "omo-side", aliases: ["omo-btw"], arguments: true },
      enabled: () => currentSession() !== undefined,
      run: async (input) => {
        const parentID = currentSession()
        if (!parentID) return
        const isCurrent = captureRoute(parentID)
        await sideCreator.start({ parentID, isCurrent, warn: showWarning, input })
      },
    },
    {
      id: "omo.side.back",
      title: "Return from an OmO side session",
      palette: true,
      slash: { name: "omo-side-back" },
      enabled: () => currentSession() !== undefined,
      run: async () => {
        const sessionID = currentSession()
        if (!sessionID) return
        const isCurrent = captureRoute(sessionID)
        try {
          const side = await session.get({ sessionID })
          if (!isCurrent()) return
          const parentID = sideParentID(side)
          if (!parentID) {
            showWarning("This is not an OmO side session.")
            return
          }
          const parent = await session.get({ sessionID: parentID })
          if (!isCurrent()) return
          if (!isUsableSideParent(parent, parentID) || !sameLocation(parent, side)) {
            showWarning("The original session is unavailable in this location.")
            return
          }
          ui.router.navigate({ type: "session", sessionID: parentID })
        } catch {
          if (isCurrent()) showWarning("Could not load the original session.")
        }
      },
    },
  ]
}
