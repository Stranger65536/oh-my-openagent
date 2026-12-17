import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import type { MonitorManager } from "../features/monitor/types"
import {
  buildStatusLine,
  isActiveMonitor,
  MONITOR_STATUS_PREFIX,
} from "../hooks/monitor-status-injector/hook"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"

const MONITOR_STATUS_SOURCE = "omo-monitor-status"

type StatusSystemPart = SessionContext["system"][number]

function isStatusPart(part: StatusSystemPart): boolean {
  return (
    part.type === "text" &&
    part.metadata?.source === MONITOR_STATUS_SOURCE &&
    part.text.startsWith(MONITOR_STATUS_PREFIX)
  )
}

function syncMonitorStatus(event: SessionContext, manager: Pick<MonitorManager, "list">): void {
  const activeMonitors = manager.list(event.sessionID).filter(isActiveMonitor)
  if (activeMonitors.length === 0) {
    if (event.system.some(isStatusPart)) {
      event.system = event.system.filter((part) => !isStatusPart(part))
    }
    return
  }

  const statusLine = buildStatusLine(activeMonitors)
  let updated = false
  const next = event.system.flatMap((part): SessionContext["system"] => {
    if (!isStatusPart(part)) return [part]
    if (updated) return []
    updated = true
    return part.text === statusLine ? [part] : [{ ...part, text: statusLine }]
  })
  if (!updated) {
    event.system.push({
      type: "text",
      text: statusLine,
      metadata: { source: MONITOR_STATUS_SOURCE },
    })
    return
  }
  event.system = next
}

export async function registerMonitorStatusInjector(
  ctx: Pick<Plugin.Context, "session" | "location">,
  config: OhMyOpenCodeConfig | undefined,
  manager: Pick<MonitorManager, "list">,
): Promise<Plugin.Cleanup | undefined> {
  if (!config?.monitor?.enabled || ctx.location.workspaceID) return undefined
  if (config.disabled_hooks?.includes("monitor-status-injector")) return undefined

  let active = true
  const registration = await ctx.session.hook("context", (event) => {
    if (!active) return
    try {
      syncMonitorStatus(event, manager)
    } catch (error) {
      log("[opencode-v2] monitor status injection failed", {
        sessionID: event.sessionID,
        errorType: errorType(error),
      })
    }
  })

  return async () => {
    if (!active) return
    active = false
    await registration.dispose()
  }
}
