import type { Context, Toast } from "@opencode/plugin/tui/context"

import { getBundledVersion, getCachedVersion, getLocalDevVersion } from "../hooks/auto-update-checker/checker"
import { log } from "../shared/logger"

export const TUI_STARTUP_VERSION_TOAST_DURATION_MS = 5_000

export type TuiStartupVersionBannerOptions = {
  readonly directory?: string
  readonly isSisyphusEnabled?: boolean
  readonly getBundledVersion?: () => string | null
  readonly getCachedVersion?: () => string | null
  readonly getLocalDevVersion?: (directory: string) => string | null
  readonly toast?: Toast
  readonly log?: typeof log
}

// shortcut: the public V2 TUI toast API has no update/close handle, so the V1 five-second spinner loop
// is replaced with one static toast; upgrade if the host exposes toast updates.
export function createTuiStartupVersionToast(
  context: Pick<Context, "ui">,
  options: TuiStartupVersionBannerOptions & { readonly directory: string },
): { onMainSession: () => void } {
  let fired = false
  const logFn = options.log ?? log
  const toast = options.toast ?? context.ui.toast
  const readLocalDevVersion = options.getLocalDevVersion ?? getLocalDevVersion
  const readBundledVersion = options.getBundledVersion ?? (() => getBundledVersion())
  const readCachedVersion = options.getCachedVersion ?? getCachedVersion

  return {
    onMainSession: () => {
      if (fired) return
      fired = true

      const localDevVersion = readLocalDevVersion(options.directory)
      const isLocalDev = Boolean(localDevVersion)
      const displayVersion = localDevVersion ?? readBundledVersion() ?? readCachedVersion() ?? "unknown"
      const isSisyphusEnabled = options.isSisyphusEnabled ?? false
      const message = isLocalDev
        ? isSisyphusEnabled
          ? "Sisyphus running in local development mode."
          : "Running in local development mode. oMoMoMo..."
        : isSisyphusEnabled
          ? "Sisyphus on steroids is steering OpenCode."
          : "OpenCode is now on Steroids. oMoMoMoMo..."
      const title = isLocalDev ? `OhMyOpenCode ${displayVersion} (dev)` : `OhMyOpenCode ${displayVersion}`

      try {
        toast.show({
          title,
          message,
          variant: "info",
          duration: TUI_STARTUP_VERSION_TOAST_DURATION_MS,
        })
      } catch (error) {
        logFn("[auto-update-checker] Toast failed", { error: String(error) })
        return
      }
      logFn(`[auto-update-checker] Startup toast shown: v${displayVersion}`)
    },
  }
}
