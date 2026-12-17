import type { Plugin } from "@opencode/plugin"
import type { Info, ToolContext, ToolEditor } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { OhMyOpenCodeConfig } from "../config"
import { createMonitorManager, type MonitorManager } from "../features/monitor"
import type { MonitorManagerDeps } from "../features/monitor/manager"
import type { BashPermissionAskInput } from "../features/monitor/permission"
import { log } from "../shared/logger"
import { createMonitorList } from "../tools/monitor/monitor-list"
import { createMonitorOutput } from "../tools/monitor/monitor-output"
import { createMonitorStart, executeMonitorStart } from "../tools/monitor/monitor-start"
import { createMonitorStop } from "../tools/monitor/monitor-stop"
import { createMonitorOutputInjector, type MonitorInjectorFlushOptions } from "./monitor-output-injector"
import { registerMonitorStatusInjector } from "./monitor-status-injector"
import { createMonitorSessionActivity, registerMonitorIdleFlush } from "./monitor-session-activity"
import { createLegacyToolContext, toPreviewResult } from "./preview-tool"

const MONITOR_TOOL_NAMES = ["monitor_start", "monitor_stop", "monitor_list", "monitor_output"] as const

type MonitorToolName = (typeof MONITOR_TOOL_NAMES)[number]

export type MonitorToolsDeps = Omit<MonitorManagerDeps, "isBackgroundSession" | "createInjector">

const monitorStartInput = z.object({
  command: z.string().describe("Shell command to run in the background monitor"),
  label: z.string().optional().describe("Safe human-facing label for the monitor"),
  mode: z
    .union([z.literal("idle"), z.literal("live_safe")])
    .optional()
    .describe("Delivery mode. idle is safe default; live_safe requires monitor.live_mode_enabled."),
  match_pattern: z
    .string()
    .optional()
    .describe("Optional JavaScript regex. Matching lines are delivered automatically."),
})

const monitorStopInput = z.object({
  monitor_id: z.string().describe("Monitor ID to stop"),
})

const monitorListInput = z.object({
  include_exited: z.boolean().optional().describe("Include exited, stopped, and failed monitors. Defaults to false."),
})

const monitorOutputInput = z.object({
  monitor_id: z.string().describe("Monitor ID to read output from"),
  stream: z
    .enum(["matched", "unmatched", "all"])
    .optional()
    .describe("Which retained stream to return: matched, unmatched, or all. Defaults to all."),
  since_sequence: z.number().optional().describe("Return only lines with seq greater than this value"),
  limit: z.number().optional().describe("Maximum number of retained lines to return"),
})

function monitorLegacyContext(directory: string, context: ToolContext) {
  return createLegacyToolContext(directory, context, async () => {
    throw new Error("bash permission unavailable")
  })
}

function createPermissionAsk(
  ctx: Plugin.Context,
  context: ToolContext,
): ((input: BashPermissionAskInput) => Promise<void>) | undefined {
  const permission = ctx.permission
  if (typeof permission?.assert !== "function") return undefined
  return (input) =>
    permission.assert({
      sessionID: context.sessionID,
      agent: context.agent,
      // V2 names the bash-equivalent permission action "shell".
      action: "shell",
      resources: input.patterns,
      save: input.always,
      metadata: input.metadata,
      source: { type: "tool", messageID: context.messageID, id: context.id },
    })
}

export async function registerMonitorTools(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
  deps?: MonitorToolsDeps,
): Promise<Plugin.Cleanup | undefined> {
  if (!config?.monitor?.enabled || ctx.location.workspaceID) return undefined
  const disabledTools = new Set(config.disabled_tools ?? [])
  const enabledNames = MONITOR_TOOL_NAMES.filter((name) => !disabledTools.has(name))
  if (enabledNames.length === 0) return undefined

  const childSessions = new Set<string>()
  const unresolvedSessions = new Set<string>()
  const deletedSessions = new Set<string>()
  const activity = createMonitorSessionActivity(ctx)
  const activeInjectors = new Map<
    string,
    { sessionID: string; close(): void; flush(options?: MonitorInjectorFlushOptions): Promise<void> }
  >()
  const clockNow = () => deps?.scheduler?.now() ?? Date.now()
  let active = true

  const flushSessionInjectors = async (sessionID: string, options: MonitorInjectorFlushOptions = {}) => {
    for (const [monitorId, entry] of [...activeInjectors.entries()]) {
      if (entry.sessionID !== sessionID) continue
      try {
        await entry.flush(options)
      } catch (error) {
        log("[opencode-v2] monitor session flush failed", { sessionID, monitorId, error: String(error) })
      }
    }
  }

  const closeInjector = (monitorId: string) => {
    const entry = activeInjectors.get(monitorId)
    if (!entry) return
    entry.close()
    activeInjectors.delete(monitorId)
  }

  const closeSessionInjectors = (sessionID: string) => {
    for (const [monitorId, entry] of [...activeInjectors.entries()]) {
      if (entry.sessionID !== sessionID) continue
      entry.close()
      activeInjectors.delete(monitorId)
    }
  }

  const refreshSessionIdentity = async (sessionID: string) => {
    if (childSessions.has(sessionID)) return
    unresolvedSessions.delete(sessionID)
    try {
      const session = await ctx.session.get({ sessionID })
      if (session.parentID) childSessions.add(sessionID)
    } catch (error) {
      unresolvedSessions.add(sessionID)
      log("[opencode-v2] could not verify monitor parent session; failing closed", {
        sessionID,
        error: String(error),
      })
    }
  }

  const manager = createMonitorManager({
    config: config.monitor,
    deps: {
      ...deps,
      isBackgroundSession: (sessionId) =>
        !active || deletedSessions.has(sessionId) || childSessions.has(sessionId) || unresolvedSessions.has(sessionId),
      createInjector: (record, scheduleFlush) => {
        const injector = createMonitorOutputInjector(
          ctx,
          record,
          scheduleFlush,
          () => {
            activeInjectors.delete(record.id)
          },
          { now: clockNow, isSessionActive: (sessionID) => activity.isActive(sessionID) },
        )
        activeInjectors.set(record.id, {
          sessionID: record.parentSessionId,
          close: () => injector.close(),
          flush: (options) => injector.flushMonitor(record.id, options),
        })
        return injector
      },
    },
  })

  const stop = new AbortController()
  const observe = async () => {
    for await (const event of ctx.event.subscribe({
      types: [
        "session.created",
        "session.deleted",
        "session.idle",
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
      ],
      signal: stop.signal,
    })) {
      if (stop.signal.aborted) return
      if (
        event.location &&
        (event.location.directory !== ctx.location.directory || event.location.workspaceID !== ctx.location.workspaceID)
      ) {
        continue
      }
      if (event.type === "session.created") {
        if (event.data.parentID) childSessions.add(event.data.sessionID)
        continue
      }
      if (event.type === "session.deleted") {
        const sessionID = event.data.sessionID
        deletedSessions.add(sessionID)
        activity.markDeleted(sessionID)
        childSessions.delete(sessionID)
        unresolvedSessions.delete(sessionID)
        closeSessionInjectors(sessionID)
        await manager.stopSessionMonitors(sessionID).catch((error: unknown) => {
          log("[opencode-v2] failed to stop monitors for deleted session", { sessionID, error: String(error) })
        })
        continue
      }
      if (event.type === "session.execution.started") {
        activity.markStarted(event.data.sessionID)
        continue
      }
      if (
        event.type === "session.execution.succeeded" ||
        event.type === "session.execution.failed" ||
        event.type === "session.execution.interrupted"
      ) {
        const sessionID = event.data.sessionID
        activity.markEnded(sessionID)
        manager.handleEvent({ type: "session.idle", sessionId: sessionID })
        continue
      }
      if (event.type === "session.idle") {
        const sessionID = event.data.sessionID
        activity.markEnded(sessionID)
        manager.handleEvent({ type: "session.idle", sessionId: sessionID })
      }
    }
  }
  const watching = observe().catch((error: unknown) => {
    if (!stop.signal.aborted) {
      log("[opencode-v2] monitor event watcher stopped", { error: String(error) })
    }
  })

  const legacyStart = createMonitorStart(manager, { monitor: config.monitor })
  const legacyStop = createMonitorStop(manager)
  const legacyList = createMonitorList(manager, { sessionID: "" })
  const legacyOutput = createMonitorOutput(manager)

  const tools: Record<MonitorToolName, Info> = {
    monitor_start: {
      name: "monitor_start",
      description: legacyStart.description,
      input: monitorStartInput,
      options: { codemode: false },
      async execute(input, context) {
        const args = monitorStartInput.parse(input)
        const unavailable = () => ({
          content: `[ERROR] monitor_start failed for label: ${args.label ?? "(manager-assigned label)"}`,
        })
        const unavailableNow = () => !active || context.signal.aborted || deletedSessions.has(context.sessionID)
        if (unavailableNow()) return unavailable()
        await refreshSessionIdentity(context.sessionID)
        if (unavailableNow()) return unavailable()
        const ask = createPermissionAsk(ctx, context)
        const guardedAsk = ask
          ? async (request: BashPermissionAskInput) => {
              if (unavailableNow()) throw new Error("monitor_start cancelled")
              await ask(request)
              if (unavailableNow()) throw new Error("monitor_start cancelled")
            }
          : undefined
        try {
          const content = await executeMonitorStart(
            args,
            {
              sessionID: context.sessionID,
              messageID: context.messageID,
              ...(guardedAsk ? { ask: guardedAsk } : {}),
            },
            manager,
            { monitor: config.monitor },
          )
          return { content }
        } catch (error) {
          log("[opencode-v2] monitor_start cancelled or failed", { sessionID: context.sessionID, error: String(error) })
          return unavailable()
        }
      },
    },
    monitor_stop: {
      name: "monitor_stop",
      description: legacyStop.description,
      input: monitorStopInput,
      options: { codemode: false },
      async execute(input, context) {
        const args = monitorStopInput.parse(input)
        const result = toPreviewResult(
          await legacyStop.execute(args, monitorLegacyContext(ctx.location.directory, context)),
        )
        const existing = manager.get(args.monitor_id)
        const entry = activeInjectors.get(args.monitor_id)
        if (!existing || existing.parentSessionId === context.sessionID) {
          if (!entry || entry.sessionID === context.sessionID) closeInjector(args.monitor_id)
        }
        return result
      },
    },
    monitor_list: {
      name: "monitor_list",
      description: legacyList.description,
      input: monitorListInput,
      options: { codemode: false },
      async execute(input, context) {
        const args = monitorListInput.parse(input)
        return toPreviewResult(await legacyList.execute(args, monitorLegacyContext(ctx.location.directory, context)))
      },
    },
    monitor_output: {
      name: "monitor_output",
      description: legacyOutput.description,
      input: monitorOutputInput,
      options: { codemode: false },
      async execute(input, context) {
        const args = monitorOutputInput.parse(input)
        return toPreviewResult(await legacyOutput.execute(args, monitorLegacyContext(ctx.location.directory, context)))
      },
    },
  }

  let registration: { dispose(): Promise<void> } | undefined
  let statusCleanup: Plugin.Cleanup | undefined
  let idleHookCleanup: { dispose(): Promise<void> } | undefined
  const closeAllInjectors = () => {
    for (const entry of activeInjectors.values()) entry.close()
    activeInjectors.clear()
  }
  const teardown = async () => {
    stop.abort()
    closeAllInjectors()
    const results = await Promise.allSettled([
      watching,
      statusCleanup ? Promise.resolve().then(() => statusCleanup?.()) : undefined,
      idleHookCleanup ? Promise.resolve().then(() => idleHookCleanup?.dispose()) : undefined,
      Promise.resolve().then(() => registration?.dispose()),
      manager.shutdown(),
    ])
    return results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
  }
  const cleanup = async () => {
    if (!active) return
    active = false
    const errors = await teardown()
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 monitor tools cleanup failed")
  }

  try {
    statusCleanup = await registerMonitorStatusInjector(ctx, config, manager)
    idleHookCleanup = await registerMonitorIdleFlush(
      ctx,
      (sessionID) => flushSessionInjectors(sessionID, { allowActive: true }),
      (sessionID) => deletedSessions.has(sessionID) || activity.isDeleted(sessionID),
    )
    registration = await ctx.tool.transform((editor: ToolEditor) => {
      for (const name of enabledNames) {
        editor.add(tools[name])
      }
    })
  } catch (error) {
    active = false
    const rollbackErrors = await teardown()
    if (rollbackErrors.length > 0) {
      throw new AggregateError([error, ...rollbackErrors], "OpenCode 2 monitor tools setup and cleanup failed")
    }
    throw error
  }

  return cleanup
}
