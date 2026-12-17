import type { Context, KeymapCommand } from "@opencode/plugin/tui/context"

import {
  applyNativeEditionNudgeAction,
  NATIVE_NUDGE_OPTIONS,
  type NativeEditionNudgeAction,
} from "../features/native-edition-nudge/tui"
import { createNudgeStateStore, nativeEditionStateDir, type NudgeStateStore } from "../hooks/native-edition-nudge"

const NATIVE_DIALOG_TITLE = "OmO Native"
const NATIVE_DIALOG_PLACEHOLDER = "The same omo as one command, with no host app"

export type CreateNativeCommandOptions = {
  readonly store?: NudgeStateStore
  readonly now?: () => number
  readonly isActive?: () => boolean
  readonly routeGeneration?: () => number
}

function isNativeAction(value: unknown): value is NativeEditionNudgeAction {
  return NATIVE_NUDGE_OPTIONS.some((option) => option.value === value)
}

export function createNativeCommand(
  { keymap, ui }: Pick<Context, "keymap" | "ui">,
  options: CreateNativeCommandOptions = {},
): KeymapCommand {
  const store = options.store ?? createNudgeStateStore(nativeEditionStateDir())
  const now = options.now ?? Date.now
  const isActive = options.isActive ?? (() => true)
  const routeGeneration = options.routeGeneration ?? (() => 0)
  let opening = false

  const open = async (): Promise<void> => {
    const generation = routeGeneration()
    let selected: NativeEditionNudgeAction | undefined
    try {
      selected = await ui.dialog.select<NativeEditionNudgeAction>({
        title: NATIVE_DIALOG_TITLE,
        placeholder: NATIVE_DIALOG_PLACEHOLDER,
        options: NATIVE_NUDGE_OPTIONS.map((option) => ({ title: option.title, value: option.value })),
      })
    } catch {
      if (isActive() && routeGeneration() === generation) {
        ui.toast.show({ message: "Could not open the OmO Native dialog.", variant: "warning" })
      }
      return
    }
    if (!selected || !isNativeAction(selected) || !isActive() || routeGeneration() !== generation) return
    const result = applyNativeEditionNudgeAction(selected, { store, now: now(), bunAvailable: true })
    ui.dialog.clear?.()
    ui.toast.show({ message: result.toast })
  }

  return {
    id: "omo.native.nudge",
    title: "OmO Native",
    description: "Install the standalone OmO Native edition, or stop being reminded about it",
    group: "Session",
    palette: true,
    bind: false,
    slash: { name: "native", aliases: ["omo-native"] },
    enabled: () => isActive(),
    run: (_input, event) => {
      if (!isActive()) return event ? false : undefined
      if (event && (keymap.mode.current() !== "base" || keymap.pending().length > 0)) return false
      if (keymap.mode.current() === "modal" || keymap.pending().length > 0) return
      if (opening) return
      opening = true
      return open().finally(() => {
        opening = false
      })
    },
  }
}
