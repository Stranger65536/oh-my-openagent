import type { Plugin } from "@opencode/plugin"
import type { MonitorRecord, OutputBatch } from "../features/monitor"
import { formatMonitorBatch } from "../features/monitor/envelope"
import type { MonitorInjector } from "../features/monitor/manager-internals"
import { log } from "../shared/logger"

const MONITOR_OUTPUT_RETRY_MS = 1_000

export type ClosableMonitorInjector = MonitorInjector & { close(): void }

// V2's public synthetic inbox has no V1 noReply/internal marker; queue delivery defers around active work instead.
export function createMonitorOutputInjector(
  ctx: Pick<Plugin.Context, "session">,
  record: MonitorRecord,
  scheduleFlush: (monitorId: string, delayMs: number, operation: () => Promise<void>) => void,
  onRelease: () => void,
): ClosableMonitorInjector {
  let closed = false
  let flushing = false
  let flushRequested = false
  const pending = new Map<string, { record: MonitorRecord; batch: OutputBatch }>()
  const delivered = new Set<string>()
  const source = (monitor: MonitorRecord, batch: OutputBatch) => `${monitor.id}:batch-${batch.batchSeq}`
  const isTerminal = () => record.status === "stopped" || record.status === "exited" || record.status === "failed"
  const ordered = () => [...pending.entries()].sort((left, right) => {
    const difference = left[1].batch.batchSeq - right[1].batch.batchSeq
    return difference !== 0 ? difference : left[0].localeCompare(right[0])
  })

  const injector: ClosableMonitorInjector = {
    queueBatch(nextRecord, batch) {
      if (closed) return
      const key = source(nextRecord, batch)
      if (delivered.has(key) || pending.has(key)) return
      pending.set(key, { record: nextRecord, batch })
      scheduleFlush(nextRecord.id, 0, () => injector.flushMonitor(nextRecord.id))
    },
    async flushMonitor(monitorId) {
      if (closed) return
      if (flushing) {
        flushRequested = true
        return
      }
      flushing = true
      try {
        do {
          flushRequested = false
          for (const [key, item] of ordered()) {
            if (closed) return
            if (item.record.id !== monitorId) continue
            pending.delete(key)
            if (delivered.has(key)) continue

            const content = formatMonitorBatch(item.record, item.batch, item.record.counters)
            try {
              await ctx.session.synthetic({
                sessionID: item.record.parentSessionId,
                text: content,
                description: `Monitor output: ${item.record.label}`,
                metadata: {
                  source: "omo-monitor",
                  monitorId: item.record.id,
                  batchSeq: item.batch.batchSeq,
                },
                delivery: "queue",
                resume: true,
              })
              delivered.add(key)
            } catch (error) {
              if (closed) return
              pending.set(key, item)
              const sorted = ordered()
              pending.clear()
              for (const [entryKey, entry] of sorted) pending.set(entryKey, entry)
              log("[opencode-v2] monitor output delivery failed; retrying", {
                monitorId: item.record.id,
                batchSeq: item.batch.batchSeq,
                error: String(error),
              })
              scheduleFlush(monitorId, MONITOR_OUTPUT_RETRY_MS, () => injector.flushMonitor(monitorId))
              return
            }
          }
        } while (!closed && flushRequested)
        if (!closed && pending.size === 0 && isTerminal()) onRelease()
      } finally {
        flushing = false
      }
    },
    close() {
      closed = true
      pending.clear()
    },
  }

  return injector
}
