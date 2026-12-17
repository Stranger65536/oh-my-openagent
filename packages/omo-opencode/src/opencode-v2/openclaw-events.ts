export const OPENCLAW_EVENT_TYPES = [
  "session.created",
  "session.deleted",
  "session.idle",
  "session.execution.started",
  "session.execution.succeeded",
] as const

export type IdleSignal = "event" | "execution"

function eventField(event: { data?: unknown }, field: string): unknown {
  if (!event.data || typeof event.data !== "object") return undefined
  return (event.data as Record<string, unknown>)[field]
}

export function eventSessionID(event: { data?: unknown }): string | undefined {
  const value = eventField(event, "sessionID")
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function eventParentID(event: { data?: unknown }): string | undefined {
  const value = eventField(event, "parentID")
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function rememberIdleSignal(map: Map<string, IdleSignal>, sessionID: string, signal: IdleSignal): void {
  map.delete(sessionID)
  map.set(sessionID, signal)
  if (map.size <= 256) return
  const oldest = map.keys().next().value
  if (oldest !== undefined) map.delete(oldest)
}
