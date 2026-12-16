import type { Context, KeymapCommand } from "@opencode/plugin/tui/context"
import type { MouseEvent } from "@opentui/core"
import { createSignal } from "solid-js"

import { OMO_CHILD_PICKER } from "./tui-child-picker"
import { buildOverviewLines, readSessionGoals } from "./tui-overview"
import { sideParentID } from "./tui-side-session"

export const OMO_PANEL = "omo-session"

const OVERVIEW_REFRESH_MS = 1_000

export function registerTuiSlots(
  { data, keymap, ui }: Context,
  { createElement, insert, setProp }: typeof import("@opentui/solid"),
  sidebarEnabled: boolean,
  directory: string,
  localWorkspace = true,
): Array<() => void> {
  const text = (content: string | (() => string)) => {
    const node = createElement("text")
    insert(node, content)
    return node
  }
  const [overviewTick, setOverviewTick] = createSignal(0)
  const renderSummary = (sessionID: () => string, panel: boolean) => {
    const box = createElement("box")
    setProp(box, "flexDirection", "column")
    insert(box, text(panel ? "OmO session overview" : "OmO"))
    insert(box, () => {
      overviewTick()
      return buildOverviewLines(data, directory, sessionID(), localWorkspace).map((line) => text(line))
    })
    if (panel) {
      const children = text("/omo-children")
      setProp(children, "onMouseUp", (event: MouseEvent) => {
        if (event.button !== 0) return
        const currentPanel = ui.panel.current()
        const route = ui.router.current()
        if (route.type === "session" && route.sessionID === sessionID() &&
          currentPanel?.name === OMO_PANEL && currentPanel.sessionID === route.sessionID) {
          keymap.dispatch(OMO_CHILD_PICKER)
        }
      })
      insert(box, children)
      insert(box, text(() => sideParentID(data.session.get(sessionID()))
        ? "/omo-side-back: return to parent"
        : "/omo-side: open a standalone side session"))
    }
    return box
  }

  const disposers = [
    ui.slot({ append: "home.footer.status", render: () => text("OmO preview") }),
    ui.slot({
      append: "prompt.footer.status",
      render: (props) => () => props.sessionID && props.mode === "normal"
        ? text(() => {
          const id = props.sessionID
          if (!id) return ""
          const session = data.session.get(id)
          if (!session) return "OmO · status unavailable"
          const label = sideParentID(session) ? "OmO side" : "OmO"
          return `${label} · ${data.session.status(id)}`
        })
        : undefined,
    }),
    ui.slot({
      append: "session.panel",
      render: (props) => () => props.name === OMO_PANEL ? renderSummary(() => props.sessionID, true) : undefined,
    }),
  ]
  if (sidebarEnabled) {
    disposers.push(ui.slot({ append: "sidebar.content", render: (props) => renderSummary(() => props.sessionID, false) }))
  }
  const currentGoalKey = () => {
    const route = ui.router.current()
    return route.type === "session"
      ? JSON.stringify(readSessionGoals(directory, route.sessionID, localWorkspace))
      : "none"
  }
  let lastGoalKey = currentGoalKey()
  const refreshTimer = setInterval(() => {
    const nextKey = currentGoalKey()
    if (nextKey === lastGoalKey) return
    lastGoalKey = nextKey
    setOverviewTick((value) => value + 1)
  }, OVERVIEW_REFRESH_MS)
  disposers.unshift(() => clearInterval(refreshTimer))
  return disposers
}

export function createPanelCommand({ keymap, ui }: Context, isActive: () => boolean): KeymapCommand {
  return {
    id: "omo.panel",
    title: "Toggle OmO session overview",
    palette: true,
    bind: "f7",
    slash: { name: "omo-panel" },
    enabled: () => isActive() && ui.router.current().type === "session",
    run: (_input, event) => {
      if (event && keymap.mode.current() !== "base") return false
      const route = ui.router.current()
      if (!isActive() || route.type !== "session") return
      const panel = ui.panel.current()
      if (panel?.name === OMO_PANEL && panel.sessionID === route.sessionID) {
        ui.panel.close()
      } else if (!ui.panel.open(OMO_PANEL)) {
        ui.toast.show({ message: "The OmO session panel is unavailable here.", variant: "warning" })
      }
    },
  }
}
