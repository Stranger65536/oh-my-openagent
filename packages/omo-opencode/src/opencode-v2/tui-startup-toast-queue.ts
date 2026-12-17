import type { Toast, ToastOptions } from "@opencode/plugin/tui/context"

import { log } from "../shared/logger"

const QUEUE_GAP_MS = 150
type TimerHandle = ReturnType<typeof setTimeout>

export type TuiStartupToastGate = Toast & {
  readonly dispose: () => void
}

export type TuiStartupToastGateOptions = {
  readonly delayMs: number
  readonly now?: () => number
  readonly schedule?: (callback: () => void, waitMs: number) => TimerHandle
  readonly cancel?: (handle: TimerHandle) => void
  readonly onError?: (error: unknown) => void
}

// shortcut: the public V2 TUI toast API has one visible toast slot and no queue/dismiss hook, so startup
// hooks wait out the warning notice window and then show their own toasts sequentially; upgrade if the
// host exposes stacking or per-toast lifecycle.
export function createTuiStartupToastGate(uiToast: Toast, options: TuiStartupToastGateOptions): TuiStartupToastGate {
  const now = options.now ?? Date.now
  const schedule = options.schedule ?? ((callback: () => void, waitMs: number) => setTimeout(callback, waitMs))
  const cancel = options.cancel ?? ((handle: TimerHandle) => clearTimeout(handle))
  const onError =
    options.onError ??
    ((error: unknown) => {
      log("[opencode-v2] startup toast failed", { error: String(error) })
    })
  let disposed = false
  let timer: TimerHandle | undefined
  let nextAllowedAt = now() + Math.max(0, options.delayMs)
  const queue: ToastOptions[] = []
  const durationOf = (toast: ToastOptions): number =>
    typeof toast.duration === "number" && toast.duration > 0 ? toast.duration : 0
  const display = (toast: ToastOptions): void => {
    try {
      uiToast.show(toast)
    } catch (error) {
      onError(error)
    }
  }
  const scheduleDrain = (when: number): void => {
    timer = schedule(
      () => {
        timer = undefined
        if (disposed) return
        const next = queue.shift()
        if (!next) return
        display(next)
        nextAllowedAt = now() + durationOf(next) + QUEUE_GAP_MS
        if (queue.length > 0) scheduleDrain(nextAllowedAt)
      },
      Math.max(0, when - now()),
    )
  }

  return {
    show: (toast) => {
      if (disposed) return
      if (queue.length === 0 && timer === undefined && now() >= nextAllowedAt) {
        display(toast)
        nextAllowedAt = now() + durationOf(toast) + QUEUE_GAP_MS
        return
      }
      queue.push(toast)
      if (timer === undefined) scheduleDrain(Math.max(nextAllowedAt, now()))
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      if (timer !== undefined) cancel(timer)
      timer = undefined
      queue.length = 0
    },
  }
}
