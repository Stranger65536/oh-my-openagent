import type { SessionContext } from "@opencode/plugin/promise/session"
import type { OhMyOpenCodeConfig } from "../config"
import type { MonitorManager, MonitorMode, MonitorRecord, MonitorStatus } from "../features/monitor/types"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"

function createCounters(matchedLines: number): MonitorRecord["counters"] {
  return {
    totalLines: matchedLines,
    matchedLines,
    unmatchedLines: 0,
    droppedMatched: 0,
    droppedUnmatched: 0,
    bytesDropped: 0,
    lastSequence: matchedLines,
  }
}

export function createMonitorRecord(args: {
  id: string
  command: string
  label: string
  status: MonitorStatus
  matchedLines: number
  parentSessionId?: string
  mode?: MonitorMode
}): MonitorRecord {
  return {
    id: args.id,
    command: args.command,
    label: args.label,
    mode: args.mode ?? "idle",
    parentSessionId: args.parentSessionId ?? "ses_primary",
    startedAt: new Date(0),
    status: args.status,
    counters: createCounters(args.matchedLines),
  }
}

export function createMonitorManager(records: MonitorRecord[]): Pick<MonitorManager, "list"> {
  return {
    list: (sessionId) => records.filter((record) => record.parentSessionId === sessionId),
  }
}

export function createMonitorTestConfig(overrides: {
  monitor?: Partial<NonNullable<OhMyOpenCodeConfig["monitor"]>>
  disabled_tools?: string[]
  disabled_hooks?: string[]
} = {}): OhMyOpenCodeConfig {
  return unsafeTestValue<OhMyOpenCodeConfig>({
    monitor: {
      enabled: true,
      live_mode_enabled: false,
      max_monitors_per_session: 3,
      max_runtime_ms: 60_000,
      batch_max_lines: 50,
      batch_max_bytes: 16_384,
      flush_interval_ms: 1000,
      ring_max_lines: 20,
      line_max_bytes: 1024,
      pattern_max_length: 512,
      ...overrides.monitor,
    },
    ...(overrides.disabled_tools ? { disabled_tools: overrides.disabled_tools } : {}),
    ...(overrides.disabled_hooks ? { disabled_hooks: overrides.disabled_hooks } : {}),
  })
}

export function createMonitorTestContext(sessionID = "ses_primary"): SessionContext {
  return unsafeTestValue<SessionContext>({
    sessionID,
    agent: "build",
    model: { providerID: "openai", id: "gpt-5.4" },
    system: [],
    messages: [
      {
        role: "user",
        id: "msg_human",
        content: [{ type: "text", text: "continue the fixture" }],
      },
    ],
    options: {},
    tools: {},
  })
}

export function monitorStatusLines(event: SessionContext): string[] {
  return event.system.flatMap((part) =>
    part.type === "text" && part.text.startsWith("Active monitors:") ? [part.text] : [],
  )
}
