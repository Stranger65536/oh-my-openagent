import * as Plugin from "@opencode/plugin/tui/plugin"

import { OPENCODE_V2_NOTICE_DURATION_MS, OPENCODE_V2_NOTICE_MESSAGE, OPENCODE_V2_NOTICE_TITLE } from "./startup-notice"
import { createChildPickerCommand } from "./tui-child-picker"
import { createNativeCommand } from "./tui-native-command"
import { subscribeToSessionToasts } from "./tui-notifications"
import { createPickerInvocations } from "./tui-picker-invocation"
import { createSideCloseCommand } from "./tui-side-close"
import { createSideCreator } from "./tui-side-create"
import { createSideEscapeCommand } from "./tui-side-escape"
import { createSidePickerCommand } from "./tui-side-picker"
import { createSideSessionCommands } from "./tui-side-session"
import { registerTuiStartupHooks } from "./tui-startup"
import { createTuiStartupToastGate } from "./tui-startup-toast-queue"
import { createPanelCommand, registerTuiSlots, OMO_PANEL } from "./tui-view"

type NoticeToast = {
  readonly ui: {
    readonly toast: {
      readonly show: (options: {
        readonly title: string
        readonly message: string
        readonly variant: "warning"
        readonly duration: number
      }) => void
    }
  }
}

export function showOpenCodeV2Notice(context: NoticeToast): void {
  context.ui.toast.show({
    title: OPENCODE_V2_NOTICE_TITLE,
    message: OPENCODE_V2_NOTICE_MESSAGE,
    variant: "warning",
    duration: OPENCODE_V2_NOTICE_DURATION_MS,
  })
}

export const opencodeV2Tui = Plugin.define({
  id: "oh-my-openagent:tui",
  setup: async (context) => {
    showOpenCodeV2Notice(context)
    if (context.options?.experimentalV2 !== true) return
    const solid = await import("@opentui/solid")
    const directory = context.location?.directory ?? context.data.location.default().directory
    const { validatePluginConfig } = await import("../config/validate")
    const config = validatePluginConfig(directory).config
    const sidebarEnabled = config.tui?.sidebar?.enabled !== false
    const activation = new AbortController()
    const isActive = () => !activation.signal.aborted
    let routeGeneration = 0
    let observedSessionID: string | undefined
    const stopRouteObserver = context.ui.slot({
      append: "app",
      // Read the public route in the host's reactive app slot, including while the prompt is hidden.
      render: () => () => {
        const route = context.ui.router.current()
        const sessionID = route.type === "session" ? route.sessionID : undefined
        if (sessionID !== observedSessionID) {
          observedSessionID = sessionID
          routeGeneration++
        }
        return undefined
      },
    })
    const beginPicker = createPickerInvocations(() => routeGeneration)
    const sideCreator = createSideCreator(context)
    const sideEscape = createSideEscapeCommand(context, {
      isActive,
      routeGeneration: () => routeGeneration,
    })
    const commands = [
      createPanelCommand(context, isActive),
      createChildPickerCommand(context, activation.signal, () => beginPicker("child")),
      createSidePickerCommand(context, activation.signal, () => beginPicker("side"), sideEscape.reset, sideCreator),
      ...createSideSessionCommands(context, isActive, () => routeGeneration, sideCreator),
      createSideCloseCommand(context, { isActive, routeGeneration: () => routeGeneration }),
      createNativeCommand(context, { isActive, routeGeneration: () => routeGeneration }),
      sideEscape.command,
    ]
    const startupToast = createTuiStartupToastGate(context.ui.toast, {
      delayMs: OPENCODE_V2_NOTICE_DURATION_MS + 250,
    })
    // Slash autocomplete has its own input mode and only lists reachable commands.
    context.keymap.layer(() => ({ mode: "global", commands }))
    const disposers = [
      stopRouteObserver,
      registerTuiStartupHooks(context, config, { directory, toast: startupToast }),
      ...registerTuiSlots(context, solid, sidebarEnabled, directory, !context.location?.workspaceID),
      ...subscribeToSessionToasts(context, isActive),
      startupToast.dispose,
    ]

    return () => {
      if (!isActive()) return
      activation.abort()
      for (const dispose of disposers) dispose()
      if (context.ui.panel.current()?.name === OMO_PANEL) context.ui.panel.close()
    }
  },
})
