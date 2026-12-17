import type { Context, Toast } from "@opencode/plugin/tui/context"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { existsSync } from "node:fs"
import { join } from "node:path"

import { decideNativeEditionNudge } from "../hooks/native-edition-nudge/decide"
import {
  isInteractiveLaunch,
  NATIVE_NUDGE_TOAST_MESSAGE,
  NATIVE_NUDGE_TOAST_TITLE,
  nativeEditionStateDir,
} from "../hooks/native-edition-nudge/hook"
import { createNudgeStateStore, type NudgeStateStore } from "../hooks/native-edition-nudge/state"
import type { NudgeState } from "../hooks/native-edition-nudge/types"
import { log } from "../shared/logger"

export type TuiStartupNativeNudgeOptions = {
  readonly store?: NudgeStateStore
  readonly detectNativeEdition?: () => boolean
  readonly now?: () => number
  readonly interactive?: () => boolean
  readonly version?: string
  readonly toast?: Toast
  readonly log?: typeof log
}

export function createTuiStartupNativeNudge(
  context: Pick<Context, "app" | "ui">,
  options: TuiStartupNativeNudgeOptions = {},
): { onMainSession: () => void } {
  let shownThisProcess = false
  const store = options.store ?? createNudgeStateStore(nativeEditionStateDir())
  const detect = options.detectNativeEdition ?? (() => existsSync(join(userHomeDir(), ".omo", "agent")))
  const now = options.now ?? Date.now
  const interactive = options.interactive ?? (() => isInteractiveLaunch(process.env, process.stdout.isTTY))
  const version = options.version ?? context.app?.version ?? "unknown"
  const logFn = options.log ?? log
  const toast = options.toast ?? context.ui?.toast
  const persist = (next: NudgeState | null): boolean => (next === null ? true : store.write(next))

  return {
    onMainSession: () => {
      const decision = decideNativeEditionNudge({
        now: now(),
        state: store.read(),
        nativeEditionInstalled: detect(),
        hookDisabled: false,
        interactive: interactive(),
        childSession: false,
        shownThisProcess,
        stateWritable: store.probeWritable(),
        toastAvailable: typeof toast?.show === "function",
        version,
      })

      if (!decision.show) {
        persist(decision.nextState)
        return
      }

      // Record the show before the toast: a nudge that cannot record itself would reappear on every launch.
      if (!persist(decision.nextState)) {
        logFn("[native-edition-nudge] state write failed; suppressing the toast")
        return
      }
      shownThisProcess = true

      try {
        toast?.show({
          title: NATIVE_NUDGE_TOAST_TITLE,
          message: NATIVE_NUDGE_TOAST_MESSAGE,
          variant: "info",
          duration: 8000,
        })
      } catch {
        logFn("[native-edition-nudge] toast call threw synchronously")
      }
    },
  }
}
