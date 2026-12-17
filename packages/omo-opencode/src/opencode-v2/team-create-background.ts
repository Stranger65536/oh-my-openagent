import type { Plugin } from "@opencode/plugin"
import type { BackgroundManager } from "../features/background-agent/manager"
import type { BackgroundTask, LaunchInput } from "../features/background-agent/types"
import { normalizeAgentForPromptKey } from "../shared/agent-display-names"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"
import { teamMemberPromptMetadata } from "./team-member-system"

type TeamCreateSessionContext = Pick<Plugin.Context, "location"> & Partial<Pick<Plugin.Context, "session">>
type SessionPermissionRule = NonNullable<LaunchInput["sessionPermission"]>[number]

function toSessionPermissions(rules: LaunchInput["sessionPermission"]) {
  if (rules === undefined || rules.length === 0) return undefined
  return rules.map((rule: SessionPermissionRule) => ({
    action: rule.permission,
    resource: rule.pattern,
    effect: rule.action,
  }))
}

export function createTeamBackgroundManager(ctx: TeamCreateSessionContext, directory: string): BackgroundManager {
  const session = ctx.session
  const tasks = new Map<string, BackgroundTask>()
  let sequence = 0

  const releaseSession = async (sessionID: string): Promise<void> => {
    if (typeof session?.interrupt === "function") {
      try {
        await session.interrupt({ sessionID })
      } catch (error) {
        log("[opencode-v2] team_create session interrupt failed", { sessionID, error: errorMessage(error) })
      }
    }
    if (typeof session?.remove === "function") {
      try {
        await session.remove({ sessionID })
      } catch (error) {
        log("[opencode-v2] team_create session remove failed", { sessionID, error: errorMessage(error) })
      }
    }
  }

  const manager = {
    async launch(input: LaunchInput): Promise<BackgroundTask> {
      if (typeof session?.create !== "function" || typeof session?.prompt !== "function") {
        throw new Error("team_create requires the public session create and prompt APIs")
      }
      const agent = normalizeAgentForPromptKey(input.agent)
      if (!agent) throw new Error("Agent parameter is required")
      const id = `team-member:${input.teamRunId ?? "team"}:${++sequence}`
      const task: BackgroundTask = {
        id,
        status: "running",
        description: input.description,
        prompt: input.prompt,
        agent,
        parentSessionId: input.parentSessionId,
        parentMessageId: input.parentMessageId,
        ...(input.teamRunId === undefined ? {} : { teamRunId: input.teamRunId }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.category === undefined ? {} : { category: input.category }),
        ...(input.sessionPermission === undefined ? {} : { sessionPermission: input.sessionPermission }),
      }
      tasks.set(id, task)
      let sessionID: string | undefined
      try {
        const permissions = toSessionPermissions(input.sessionPermission)
        const created = await session.create({
          parentID: input.parentSessionId,
          title: input.description,
          agent,
          ...(input.model === undefined
            ? {}
            : {
                model: {
                  id: input.model.modelID,
                  providerID: input.model.providerID,
                  ...(input.model.variant === undefined ? {} : { variant: input.model.variant }),
                },
              }),
          location: { directory: input.cwd ?? directory },
          ...(permissions === undefined ? {} : { permissions }),
        })
        sessionID = String(created.id)
        task.sessionId = sessionID
        task.startedAt = new Date()
        await input.onSessionCreated?.(sessionID)
        const metadata = teamMemberPromptMetadata(input.skillContent)
        await session.prompt({
          sessionID,
          text: input.prompt,
          ...(metadata === undefined ? {} : { metadata }),
        })
        return task
      } catch (error) {
        tasks.delete(id)
        if (sessionID !== undefined) await releaseSession(sessionID)
        throw error
      }
    },
    getTask(id: string): BackgroundTask | undefined {
      return tasks.get(id)
    },
    async cancelTask(
      taskId: string,
      options?: { source?: string; reason?: string; abortSession?: boolean; skipNotification?: boolean },
    ): Promise<boolean> {
      const task = tasks.get(taskId)
      if (!task || (task.status !== "running" && task.status !== "pending")) return false
      if (options?.abortSession !== false && task.sessionId !== undefined) {
        await releaseSession(task.sessionId)
      }
      task.status = "cancelled"
      task.completedAt = new Date()
      if (options?.reason !== undefined) task.error = options.reason
      return true
    },
  }

  // shortcut: this shim has no V1 BackgroundManager notifications, concurrency queue, fallback loop, tool-loop circuit breaker or tmux layout, and public session.prompt has no per-turn tools field; rollback interrupts and removes member sessions. Upgrade if public background task/event APIs land.
  return manager as unknown as BackgroundManager
}
