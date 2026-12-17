import type { Context, Toast } from "@opencode/plugin/tui/context"

import type { OhMyOpenCodeConfig } from "../config"
import { log } from "../shared/logger"
import { createTuiStartupVersionToast, type TuiStartupVersionBannerOptions } from "./tui-startup-auto-update"
import { createTuiStartupLegacyPlugin, type TuiStartupLegacyPluginOptions } from "./tui-startup-legacy-plugin"
import { createTuiStartupNativeNudge, type TuiStartupNativeNudgeOptions } from "./tui-startup-native-nudge"

export type TuiStartupDeps = {
  readonly directory: string
  readonly nativeNudge?: TuiStartupNativeNudgeOptions
  readonly legacyPlugin?: TuiStartupLegacyPluginOptions
  readonly startupVersion?: Omit<TuiStartupVersionBannerOptions, "directory" | "isSisyphusEnabled" | "toast">
  readonly toast?: Toast
  readonly log?: typeof log
}

export function registerTuiStartupHooks(
  context: Context,
  config: OhMyOpenCodeConfig | undefined,
  options: TuiStartupDeps,
): () => void {
  const disabled = (name: string): boolean => config?.disabled_hooks?.includes(name) === true
  const enableNudge = !disabled("native-edition-nudge")
  const enableLegacy = !disabled("legacy-plugin-toast")
  const enableVersion = !disabled("auto-update-checker") && !disabled("startup-toast")
  if (!enableNudge && !enableLegacy && !enableVersion) return () => undefined

  const logFn = options.log ?? log
  const handlers: Array<() => void> = []
  const add = (name: string, create: () => { onMainSession: () => void }): void => {
    try {
      const handler = create()
      handlers.push(handler.onMainSession)
    } catch (error) {
      logFn("[opencode-v2] startup hook setup failed", { hook: name, error: String(error) })
    }
  }

  if (enableNudge) {
    add("native-edition-nudge", () =>
      createTuiStartupNativeNudge(context, {
        ...options.nativeNudge,
        toast: options.nativeNudge?.toast ?? options.toast,
      }),
    )
  }
  if (enableLegacy) {
    add("legacy-plugin-toast", () =>
      createTuiStartupLegacyPlugin(context, {
        ...options.legacyPlugin,
        toast: options.legacyPlugin?.toast ?? options.toast,
      }),
    )
  }
  if (enableVersion) {
    add("auto-update-checker", () =>
      createTuiStartupVersionToast(context, {
        ...options.startupVersion,
        directory: options.directory,
        isSisyphusEnabled: config?.sisyphus_agent?.disabled !== true,
        toast: options.toast,
      }),
    )
  }

  let disposed = false
  const runMainSession = (): void => {
    if (disposed) return
    for (const handler of handlers) {
      try {
        handler()
      } catch (error) {
        logFn("[opencode-v2] startup hook failed", { error: String(error) })
      }
    }
  }

  const stopSessionEvents = context.data.on("session.created", (event) => {
    if (event.data?.parentID !== undefined) return
    runMainSession()
  })

  let evaluatedStartupRoute = false
  const evaluateStartupRoute = (): void => {
    if (disposed || evaluatedStartupRoute) return
    const route = context.ui.router.current()
    if (route.type !== "session") return
    evaluatedStartupRoute = true
    const sessionID = route.sessionID

    let cached: ReturnType<Context["data"]["session"]["get"]>
    try {
      cached = context.data.session.get(sessionID)
    } catch (error) {
      logFn("[opencode-v2] startup session cache read failed", { error: String(error) })
      cached = undefined
    }
    if (cached) {
      if (cached.parentID === undefined) runMainSession()
      return
    }

    void context.client.session
      .get({ sessionID })
      .then((session) => {
        if (disposed) return
        const current = context.ui.router.current()
        if (current.type !== "session" || current.sessionID !== sessionID) return
        if (session.parentID === undefined) runMainSession()
      })
      .catch((error: unknown) => {
        if (!disposed) logFn("[opencode-v2] startup session lookup failed", { error: String(error) })
      })
  }
  evaluateStartupRoute()

  return () => {
    if (disposed) return
    disposed = true
    stopSessionEvents()
  }
}
