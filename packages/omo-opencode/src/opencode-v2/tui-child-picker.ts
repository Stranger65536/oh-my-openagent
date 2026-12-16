import type { Context, KeymapCommand } from "@opencode/plugin/tui/context"

export const OMO_CHILD_PICKER = "omo.children"
type Sessions = Context["client"]["session"]
type Session = Awaited<ReturnType<Sessions["get"]>>

function sameLocation(left: Session, right: Session): boolean {
  return left.projectID === right.projectID && left.location.directory === right.location.directory
}

function isDirectChild(child: Session, parent: Session): boolean {
  return child.id.startsWith("ses") && child.id !== parent.id && child.parentID === parent.id &&
    child.time.archived === undefined && sameLocation(child, parent)
}

const outcomes = { succeeded: "Succeeded", failed: "Failed", interrupted: "Interrupted" }

export function createChildPickerCommand(
  { client: { session }, keymap, ui }: Context,
  signal: AbortSignal,
  routeGeneration: () => number,
): KeymapCommand {
  let pendingGeneration: number | undefined
  const currentSession = () => {
    const route = ui.router.current()
    return !signal.aborted && route.type === "session" && route.sessionID.startsWith("ses") ? route.sessionID : undefined
  }
  const warning = (message: string) => ui.toast.show({ message, variant: "warning" })

  return {
    id: OMO_CHILD_PICKER,
    title: "Open native child session",
    palette: true,
    bind: false,
    slash: { name: "omo-children" },
    enabled: () => currentSession() !== undefined,
    run: (_input, event) => {
      if (event && keymap.mode.current() !== "base") return false
      return pick()
    },
  }

  async function pick(): Promise<void> {
    const parentID = currentSession()
    const generation = routeGeneration()
    if (!parentID || pendingGeneration === generation) return
    const isCurrent = () => currentSession() === parentID && routeGeneration() === generation
    const request = { signal }
    pendingGeneration = generation
    try {
      const parent = await session.get({ sessionID: parentID }, request)
      if (!isCurrent()) return
      if (parent.id !== parentID) {
        warning("The current session is unavailable.")
        return
      }

      const children = new Map<string, Session>()
      const seenCursors = new Set<string>()
      let cursor: string | undefined
      do {
        const page = await session.list({ parentID, archived: false, cursor }, request)
        if (!isCurrent()) return
        for (const child of page.data) {
          if (isDirectChild(child, parent)) children.set(child.id, child)
        }
        cursor = page.cursor.next ?? undefined
        if (cursor && seenCursors.has(cursor)) throw new Error("Repeated child session cursor")
        if (cursor) seenCursors.add(cursor)
      } while (cursor)

      if (children.size === 0) {
        ui.toast.show({ message: "No native child sessions in this location.", variant: "info" })
        return
      }

      const active = await session.active(request).catch(() => undefined)
      if (!isCurrent() || keymap.mode.current() === "modal") return
      const selected = await ui.dialog.select({
        title: "Native child sessions",
        options: Array.from(children.values(), (child) => ({
          value: child.id,
          title: child.title?.replace(/\s+/g, " ").trim() || child.id,
          description: active?.[child.id]?.type === "running"
            ? "Running"
            : active ? (child.outcome ? outcomes[child.outcome] : "Idle") : "Status unavailable",
        })),
      })
      if (!selected || !isCurrent()) return
      if (!children.has(selected)) {
        warning("That child session is no longer available here.")
        return
      }

      const [latestParent, child] = await Promise.all([
        session.get({ sessionID: parentID }, request),
        session.get({ sessionID: selected }, request),
      ])
      if (!isCurrent() || keymap.mode.current() === "modal") return
      if (latestParent.id !== parentID || !sameLocation(latestParent, parent) ||
        child.id !== selected || !isDirectChild(child, latestParent)) {
        warning("That child session is no longer available here.")
        return
      }
      ui.router.navigate({ type: "session", sessionID: child.id })
    } catch {
      if (isCurrent()) warning("Could not load native child sessions.")
    } finally {
      if (pendingGeneration === generation) pendingGeneration = undefined
    }
  }
}
