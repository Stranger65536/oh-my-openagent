import type { Context, KeymapCommand } from "@opencode/plugin/tui/context"

const SIDE_PARENT_KEY = "omoV2SideParentID"
type Session = NonNullable<ReturnType<Context["data"]["session"]["get"]>>

export function isSessionID(id: unknown): id is string {
  return typeof id === "string" && id.startsWith("ses")
}

export function sameLocation(left: Session, right: Session): boolean {
  return left.projectID === right.projectID && left.location.directory === right.location.directory
}

function sameAgentAndModel(left: Session, right: Session): boolean {
  return left.agent === right.agent &&
    left.model?.id === right.model?.id &&
    left.model?.providerID === right.model?.providerID &&
    left.model?.variant === right.model?.variant
}

export function sideParentID(session: Session | undefined): string | undefined {
  const id: unknown = session?.metadata?.[SIDE_PARENT_KEY]
  if (!session || session.parentID || !isSessionID(id) || id === session.id) {
    return undefined
  }
  return id
}

function isFreshSideSession(side: Session, parent: Session): boolean {
  return isSessionID(side.id) && sideParentID(side) === parent.id && sameLocation(side, parent)
}

export function isUsableSideParent(parent: Session, sessionID: string): boolean {
  return parent.id === sessionID && parent.metadata?.[SIDE_PARENT_KEY] === undefined
}

export function createSideSessionCommands(
  { client, ui }: Context,
  isActive: () => boolean,
  routeGeneration: () => number,
): KeymapCommand[] {
  const session = client.session
  let starting = false
  const currentSession = () => {
    const route = ui.router.current()
    return isActive() && route.type === "session" && isSessionID(route.sessionID) ? route.sessionID : undefined
  }
  const captureRoute = (sessionID: string) => {
    const generation = routeGeneration()
    return () => currentSession() === sessionID && routeGeneration() === generation
  }
  const getParent = (sessionID: string) => session.get({ sessionID })
  const showWarning = (message: string) => ui.toast.show({ title: "OmO BTW preview", message, variant: "warning" })

  return [
    {
      id: "omo.side",
      title: "Open a standalone OmO side session",
      description: "Start a text-only side session without copying parent context.",
      palette: true,
      slash: { name: "omo-side", arguments: true },
      enabled: () => currentSession() !== undefined,
      run: async (input) => {
        const parentID = currentSession()
        if (!parentID || starting) return
        const isCurrent = captureRoute(parentID)
        starting = true
        try {
          const originalParent = await getParent(parentID)
          if (!isCurrent()) return
          if (!isUsableSideParent(originalParent, parentID)) {
            showWarning("Return to the original session before opening another side session.")
            return
          }
          const hasQuery = Boolean(input?.trim())
          const question = hasQuery ? input : await ui.dialog.prompt({
            title: "OmO side session",
            description: "Start a separate conversation without the original session's context.",
            placeholder: "Ask a question",
          })
          if (!question?.trim() || !isCurrent()) return
          const parent = hasQuery ? originalParent : await getParent(parentID)
          if (!isCurrent()) return
          if (!isUsableSideParent(parent, parentID) || !sameLocation(parent, originalParent)) {
            showWarning("The original session is unavailable in this location.")
            return
          }

          const side = await session.create({
            title: "OmO side session",
            location: { directory: parent.location.directory },
            agent: parent.agent,
            model: parent.model,
            permissions: [...(parent.permissions ?? []), { action: "subagent", resource: "*", effect: "deny" }],
            metadata: { [SIDE_PARENT_KEY]: parentID },
          })
          if (!isCurrent()) return
          const latestParent = await getParent(parentID)
          if (!isCurrent()) return
          if (!isUsableSideParent(latestParent, parentID) || !sameLocation(latestParent, parent) ||
            !sameAgentAndModel(latestParent, parent) ||
            JSON.stringify(latestParent.permissions) !== JSON.stringify(parent.permissions)) {
            showWarning("The original session changed while opening the side session.")
            return
          }
          if (!isFreshSideSession(side, parent)) {
            showWarning("The server did not create an unlinked side session.")
            return
          }
          // The user's first message goes only to the newly created unlinked session.
          await session.prompt({ sessionID: side.id, text: question, delivery: "queue" })
          if (isCurrent()) ui.router.navigate({ type: "session", sessionID: side.id })
        } catch {
          if (isCurrent()) showWarning("Could not open the side session. Check the session list before retrying.")
        } finally {
          starting = false
        }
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
