import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { clearBoulderState } from "../features/boulder-state"
import { createGoalController } from "../hooks/goal/controller"
import { log } from "../shared/logger"
import { isLiteralStopContinuation } from "./continuation-guards"
import type { ContinuationStopState } from "./continuation-stop-state"

const LOG_PREFIX = "[opencode-v2] stop-continuation"

export type StopContinuationOptions = {
  readonly continuationStopState: ContinuationStopState
}

export async function registerStopContinuation(
  ctx: Pick<Plugin.Context, "location" | "session">,
  config: OhMyOpenCodeConfig | undefined,
  options: StopContinuationOptions,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || ctx.location.workspaceID) return undefined

  const directory = ctx.location.directory
  const goalEnabled = config.goal?.enabled === true && !config.disabled_hooks?.includes("goal")
  const goalController = goalEnabled ? createGoalController({ projectDir: directory }) : undefined
  let active = true
  let disposed = false

  const registration = await ctx.session.hook("prompt", (event) => {
    if (!active) return
    const text = event.prompt?.text
    if (typeof text !== "string" || !isLiteralStopContinuation(text)) return
    const sessionID = String(event.sessionID)
    options.continuationStopState.stop(sessionID)
    try {
      goalController?.clearGoal(sessionID)
    } catch (error) {
      log(`${LOG_PREFIX} could not clear goal`, { sessionID, error: String(error) })
    }
    if (!clearBoulderState(directory)) {
      log(`${LOG_PREFIX} could not clear boulder state`, { sessionID })
    }
    log(`${LOG_PREFIX} all continuation mechanisms stopped`, { sessionID })
  })

  return async () => {
    if (disposed) return
    disposed = true
    active = false
    await registration.dispose()
  }
}
