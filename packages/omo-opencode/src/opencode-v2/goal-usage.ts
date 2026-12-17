import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { createGoalController } from "../hooks/goal/controller"
import type { Goal } from "../hooks/goal/types"
import { log } from "../shared/logger"
import { rememberLatest } from "../shared/remember-latest"
import { rememberBounded } from "./continuation-guards"
import { diffGoalUsage, elapsedSecondsSinceGoal, parseSessionUsage, type GoalUsageTotals } from "./goal-usage-policy"

export { diffGoalUsage, elapsedSecondsSinceGoal, parseSessionUsage }

const MAX_TRACKED_SESSIONS = 256
const HOOK_NAME = "goal-usage"

type UsageEvent = {
  readonly type: string
  readonly location?: { readonly directory?: string; readonly workspaceID?: string }
  readonly data?: unknown
}

export async function registerGoalUsage(
  ctx: Pick<Plugin.Context, "location" | "event">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config?.goal?.enabled || config.disabled_hooks?.includes("goal") || ctx.location.workspaceID) return

  const controller = createGoalController({ projectDir: ctx.location.directory })
  const totalsBySession = new Map<string, GoalUsageTotals>()
  const seedOnlySessions = new Set<string>()
  const deletedSessions = new Set<string>()
  let active = true
  const stop = new AbortController()
  let watching: Promise<void> | undefined

  const matchesLocation = (event: UsageEvent): boolean => {
    if (!event.location) return true
    return (
      event.location.directory === ctx.location.directory && event.location.workspaceID === ctx.location.workspaceID
    )
  }

  const handleEvent = (event: UsageEvent): void => {
    if (!matchesLocation(event)) return
    if (event.type === "session.deleted") {
      const sessionID =
        isPlainRecord(event.data) && typeof event.data.sessionID === "string" ? event.data.sessionID : ""
      if (sessionID.length === 0) return
      rememberBounded(deletedSessions, sessionID, MAX_TRACKED_SESSIONS)
      totalsBySession.delete(sessionID)
      seedOnlySessions.delete(sessionID)
      return
    }
    if (event.type !== "session.usage.updated") return
    const parsed = parseSessionUsage(event.data)
    if (parsed === undefined || deletedSessions.has(parsed.sessionID)) return
    const previous = totalsBySession.get(parsed.sessionID)
    const seedOnly = seedOnlySessions.delete(parsed.sessionID)
    const delta = diffGoalUsage(previous, parsed.totals)
    const nextTotals = delta?.totals ?? previous ?? parsed.totals
    const evicted = rememberLatest(totalsBySession, parsed.sessionID, nextTotals, MAX_TRACKED_SESSIONS)
    if (evicted !== undefined) rememberBounded(seedOnlySessions, evicted, MAX_TRACKED_SESSIONS)
    if (seedOnly || delta === undefined) return
    let goal: Goal | null
    try {
      goal = controller.getGoal(parsed.sessionID)
    } catch (error) {
      log(`[opencode-v2] ${HOOK_NAME} could not read goal`, { sessionID: parsed.sessionID, error: String(error) })
      return
    }
    if (goal === null || goal.status !== "active") return
    const elapsedSeconds = elapsedSecondsSinceGoal(goal, Math.trunc(Date.now() / 1000))
    if (delta.usage.input === 0 && delta.usage.output === 0 && elapsedSeconds === 0) return
    controller.accountUsage(parsed.sessionID, delta.usage, elapsedSeconds)
  }

  async function observe(): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({
        types: ["session.usage.updated", "session.deleted"],
        signal: stop.signal,
      })) {
        if (!active || stop.signal.aborted) return
        try {
          handleEvent(event)
        } catch (error) {
          if (active) {
            const sessionID =
              isPlainRecord(event.data) && typeof event.data.sessionID === "string" ? event.data.sessionID : undefined
            log(`[opencode-v2] ${HOOK_NAME} usage accounting failed`, { sessionID, error: String(error) })
          }
        }
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        log(`[opencode-v2] ${HOOK_NAME} could not observe usage`, { error: String(error) })
      }
    }
  }

  async function dispose(): Promise<void> {
    active = false
    totalsBySession.clear()
    seedOnlySessions.clear()
    deletedSessions.clear()
    stop.abort()
    const results = await Promise.allSettled([watching])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 goal usage cleanup failed")
  }

  watching = observe()
  return dispose
}
