import type { Plugin } from "@opencode/plugin"
import type { MonitorRecord, OutputBatch } from "../features/monitor"
import { formatMonitorBatch } from "../features/monitor/envelope"
import type { MonitorInjector } from "../features/monitor/manager-internals"
import {
  MONITOR_OUTPUT_MAX_ACTIVE_DEFER_MS,
  MONITOR_OUTPUT_PENDING_RETRY_MS,
} from "../features/monitor/manager-internals"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"

// shortcut: dedupe keeps the newest 1024 delivered batch sources; upgrade if old batches can replay.
const MAX_DELIVERED_SOURCES = 1024

export type MonitorInjectorFlushOptions = { readonly allowActive?: boolean }

export type MonitorOutputInjectorOptions = {
  readonly maxActiveDeferMs?: number
  readonly pendingRetryMs?: number
  readonly now?: () => number
  readonly isSessionActive?: (sessionID: string) => Promise<boolean>
}

export type ClosableMonitorInjector = Omit<MonitorInjector, "flushMonitor"> & {
  flushMonitor(monitorId: string, options?: MonitorInjectorFlushOptions): Promise<void>
  close(): void
}

type PendingItem = { readonly record: MonitorRecord; readonly batch: OutputBatch; readonly queuedAt: number }
type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>

function isSessionBusy(info: SessionInfo): boolean {
  const time = info?.time
  return time?.busy !== undefined && (time.idle === undefined || time.busy > time.idle)
}

// Stock 2.5.1 public SessionDomain: active work is time.busy > time.idle; outcome is the last
// completed execution. Queue delivery defers around active execution; resume: true wakes idle sessions.
export function createMonitorOutputInjector(
  ctx: Pick<Plugin.Context, "session">,
  record: MonitorRecord,
  scheduleFlush: (monitorId: string, delayMs: number, operation: () => Promise<void>) => void,
  onRelease: () => void,
  options: MonitorOutputInjectorOptions = {},
): ClosableMonitorInjector {
  let closed = false
  let flushing = false
  let flushRequested: boolean | "active" = false
  let released = false
  const pending = new Map<string, PendingItem>()
  const delivered = new Set<string>()
  const maxActiveDeferMs = options.maxActiveDeferMs ?? MONITOR_OUTPUT_MAX_ACTIVE_DEFER_MS
  const pendingRetryMs = options.pendingRetryMs ?? MONITOR_OUTPUT_PENDING_RETRY_MS
  const now = options.now ?? Date.now
  const sessionGet = typeof ctx.session.get === "function" ? ctx.session.get.bind(ctx.session) : undefined
  const isActive =
    options.isSessionActive ??
    (async (sessionID: string) => (sessionGet ? isSessionBusy(await sessionGet({ sessionID })) : false))
  const activeFlushRequested = () => flushRequested === "active"
  const source = (monitor: MonitorRecord, batch: OutputBatch) => `${monitor.id}:batch-${batch.batchSeq}`
  const isTerminal = () => record.status === "stopped" || record.status === "exited" || record.status === "failed"
  const orderedFor = (monitorId: string) =>
    [...pending.entries()]
      .filter(([, item]) => item.record.id === monitorId)
      .sort((left, right) => {
        const difference = left[1].batch.batchSeq - right[1].batch.batchSeq
        return difference !== 0 ? difference : left[0].localeCompare(right[0])
      })

  const rememberDelivered = (key: string) => {
    if (delivered.size >= MAX_DELIVERED_SOURCES) {
      const oldest = delivered.values().next().value
      if (oldest !== undefined) delivered.delete(oldest)
    }
    delivered.add(key)
  }

  const shouldForce = (item: PendingItem) =>
    maxActiveDeferMs > 0 && !item.batch.stillRunning && now() - item.queuedAt >= maxActiveDeferMs

  const scheduleDeferred = (monitorId: string, items: Array<[string, PendingItem]>) => {
    const current = now()
    let delay = pendingRetryMs
    for (const [, item] of items) {
      if (maxActiveDeferMs <= 0 || item.batch.stillRunning) continue
      const remaining = item.queuedAt + maxActiveDeferMs - current
      delay = Math.min(delay, remaining > 0 ? remaining : 1)
    }
    scheduleFlush(monitorId, Math.max(1, delay), () => injector.flushMonitor(monitorId))
  }

  const checkActive = async (sessionID: string) => {
    try {
      return await isActive(sessionID)
    } catch (error) {
      log("[opencode-v2] monitor session activity lookup failed; deferring output", {
        sessionID,
        error: errorMessage(error),
      })
      return true
    }
  }

  const releaseIfDrained = () => {
    if (closed || released || pending.size !== 0 || !isTerminal()) return
    released = true
    onRelease()
  }

  const deliver = async (monitorId: string, key: string, item: PendingItem): Promise<boolean> => {
    pending.delete(key)
    if (delivered.has(key)) return true
    const content = formatMonitorBatch(item.record, item.batch, item.record.counters)
    try {
      await ctx.session.synthetic({
        sessionID: item.record.parentSessionId,
        text: content,
        description: `Monitor output: ${item.record.label}`,
        metadata: { source: "omo-monitor", monitorId: item.record.id, batchSeq: item.batch.batchSeq },
        delivery: "queue",
        resume: true,
      })
      rememberDelivered(key)
      return true
    } catch (error) {
      if (closed) return false
      pending.set(key, item)
      log("[opencode-v2] monitor output delivery failed; retrying", {
        monitorId: item.record.id,
        batchSeq: item.batch.batchSeq,
        error: errorMessage(error),
      })
      scheduleFlush(monitorId, pendingRetryMs, () => injector.flushMonitor(monitorId))
      return false
    }
  }

  const runFlush = async (monitorId: string, allowActive: boolean) => {
    do {
      const activeAllowed = allowActive || activeFlushRequested()
      flushRequested = false
      const items = orderedFor(monitorId)
      if (items.length === 0) {
        releaseIfDrained()
        continue
      }
      const sessionActive = activeAllowed ? false : await checkActive(items[0][1].record.parentSessionId)
      if (closed) return
      if (sessionActive) {
        if (activeFlushRequested()) continue
        const forced = items.filter(([, item]) => shouldForce(item))
        if (forced.length === 0) {
          scheduleDeferred(monitorId, items)
          return
        }
        for (const [key, item] of forced) {
          if (!(await deliver(monitorId, key, item))) return
        }
        const remaining = orderedFor(monitorId)
        if (remaining.length > 0) scheduleDeferred(monitorId, remaining)
        else releaseIfDrained()
        continue
      }
      for (const [key, item] of items) {
        if (closed) return
        if (!(await deliver(monitorId, key, item))) return
      }
      releaseIfDrained()
    } while (!closed && flushRequested)
  }

  const injector: ClosableMonitorInjector = {
    queueBatch(nextRecord, batch) {
      if (closed) return
      const key = source(nextRecord, batch)
      if (delivered.has(key) || pending.has(key)) return
      pending.set(key, { record: nextRecord, batch, queuedAt: now() })
      scheduleFlush(nextRecord.id, 0, () => injector.flushMonitor(nextRecord.id))
    },
    async flushMonitor(monitorId, flushOptions = {}) {
      if (closed) return
      if (flushing) {
        flushRequested = activeFlushRequested() || flushOptions.allowActive === true ? "active" : true
        return
      }
      flushing = true
      try {
        await runFlush(monitorId, flushOptions.allowActive === true)
      } finally {
        flushing = false
      }
    },
    close() {
      closed = true
      pending.clear()
      delivered.clear()
    },
  }
  return injector
}
