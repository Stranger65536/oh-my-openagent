import type { Context, KeymapCommand } from "@opencode/plugin/tui/context"

import type { BeginPicker } from "./tui-picker-invocation"
import { createSideCreator } from "./tui-side-create"
import { listRetainedSides, loadActiveStatus, resolvePickerParent, statusDescription } from "./tui-side-picker-data"
import { buildSidePickerOptions, parseSidePickerValue } from "./tui-side-picker-options"
import { isRetainedSideForParent, isSessionID, isUsableSideParent, sameLocation } from "./tui-side-session"

export function createSidePickerCommand(
  context: Context,
  signal: AbortSignal,
  beginPicker: BeginPicker,
  onPickerOpen?: () => void,
  sideCreator = createSideCreator(context),
): KeymapCommand {
  const {
    client: { session },
    keymap,
    ui,
  } = context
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
    const currentID = currentSession()
    if (!currentID) return
    const invocation = beginPicker()
    if (!invocation) return
    const isCurrent = () => currentSession() === currentID && invocation.isCurrent()
    const canPresent = () => isCurrent() && keymap.mode.current() !== "modal"
    const request = { signal }
    try {
      const current = await session.get({ sessionID: currentID }, request)
      if (!canPresent()) return
      const parent = await resolvePickerParent(session, current, currentID, request)
      if (!canPresent()) return
      if (!parent) {
        warning("Open the original session to choose a retained side session.")
        return
      }

      const retained = await listRetainedSides(session, parent, request, canPresent)
      if (!retained) return

      const active = await loadActiveStatus(session, signal)
      if (!canPresent()) return
      const sorted = [...retained.values()].sort(
        (left, right) => left.time.created - right.time.created || left.id.localeCompare(right.id),
      )
      const picker = buildSidePickerOptions({
        parent: { id: parent.id, title: parent.title },
        currentSessionID: currentID,
        sides: sorted.map((side) => ({
          id: side.id,
          title: side.title,
          description: statusDescription(side, active),
        })),
      })
      const selected = await ui.dialog.select({
        title: "OmO side sessions",
        placeholder: "Choose Main, a retained side, or New side",
        options: picker.options,
        current: picker.current,
      })
      if (!selected || !isCurrent()) return
      const selection = parseSidePickerValue(selected)
      if (!selection) return
      if (selection.type === "new") {
        if (selection.parentSessionID !== parent.id) {
          if (canPresent()) warning("That side session is no longer available here.")
          return
        }
        await sideCreator.start({
          parentID: parent.id,
          isCurrent,
          warn: (message) => {
            if (isCurrent()) warning(message)
          },
        })
        return
      }

      const selectedID = selection.sessionID
      if (selectedID === parent.id) {
        const latestParent = await session.get({ sessionID: parent.id }, request)
        if (!canPresent()) return
        if (
          !isUsableSideParent(latestParent, parent.id) ||
          latestParent.time.archived !== undefined ||
          !sameLocation(latestParent, parent)
        ) {
          warning("That session is no longer available here.")
          return
        }
        ui.router.navigate({ type: "session", sessionID: parent.id })
        return
      }
      if (!retained.has(selectedID)) {
        if (canPresent()) warning("That side session is no longer available here.")
        return
      }

      const [latestParent, side] = await Promise.all([
        session.get({ sessionID: parent.id }, request),
        session.get({ sessionID: selectedID }, request),
      ])
      if (!canPresent()) return
      if (
        !isUsableSideParent(latestParent, parent.id) ||
        latestParent.time.archived !== undefined ||
        !sameLocation(latestParent, parent) ||
        side.id !== selectedID ||
        !isRetainedSideForParent(side, latestParent)
      ) {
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
