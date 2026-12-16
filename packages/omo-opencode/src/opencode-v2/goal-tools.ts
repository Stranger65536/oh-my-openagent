import type { Plugin } from "@opencode/plugin"
import type { Info } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { OhMyOpenCodeConfig } from "../config"
import { createGoalController, type GoalController } from "../hooks/goal/controller"
import { GoalToolResponseSchema } from "../hooks/goal/types"

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/
const sessionID = z.string().regex(SAFE_SESSION_ID, "Invalid session_id").optional()
  .describe("Session ID to target (default: current session)")

const createGoalInput = z.object({
  objective: z.string().describe("Concise outcome the session should achieve"),
  session_id: sessionID,
})

const updateGoalInput = z.object({
  status: z.enum(["active", "paused", "complete"]).optional().describe("New goal status"),
  objective: z.string().optional().describe("New objective text"),
  session_id: sessionID,
})

const getGoalInput = z.object({
  session_id: sessionID,
})

function resolveSessionID(
  explicitSessionID: string | undefined,
  context: { readonly sessionID?: string } | undefined,
): { sessionID?: string; error?: string } {
  const resolved = explicitSessionID ?? context?.sessionID
  if (resolved === undefined) return { error: "Error: no session_id available" }
  if (!SAFE_SESSION_ID.test(resolved)) return { error: "Error: invalid session_id" }
  return { sessionID: resolved }
}

function formatResponse(goal: ReturnType<GoalController["getGoal"]>): string {
  return JSON.stringify(GoalToolResponseSchema.parse({ goal }), null, 2)
}

function buildGoalTools(controller: GoalController): Info[] {
  return [
    {
      name: "create_goal",
      description: `Create or replace the active goal for the current session.

Use this when the user asks you to set a goal, or when you decide a new high-level objective is needed. The goal persists across turns and is shown in the TUI.

The objective should be concise (under 2000 characters) and describe the desired outcome, not a single action.`,
      input: createGoalInput,
      options: { codemode: false },
      execute: async (args: z.infer<typeof createGoalInput>, context) => {
        const resolved = resolveSessionID(args.session_id, context)
        if (!resolved.sessionID) {
          return { content: resolved.error ?? "Error: no session_id available" }
        }
        return { content: formatResponse(controller.setGoal(resolved.sessionID, args.objective)) }
      },
    },
    {
      name: "update_goal",
      description: `Update the active goal for the current session.

Use this to pause, resume, complete, or change the objective of the current goal. When you believe the goal has been achieved, call update_goal with status: "complete".`,
      input: updateGoalInput,
      options: { codemode: false },
      execute: async (args: z.infer<typeof updateGoalInput>, context) => {
        const resolved = resolveSessionID(args.session_id, context)
        if (!resolved.sessionID) {
          return { content: resolved.error ?? "Error: no session_id available" }
        }
        if (args.objective !== undefined) {
          controller.setGoal(resolved.sessionID, args.objective)
        }
        if (args.status === "paused") {
          controller.pauseGoal(resolved.sessionID)
        } else if (args.status === "active") {
          controller.resumeGoal(resolved.sessionID)
        } else if (args.status === "complete") {
          controller.markComplete(resolved.sessionID)
        }
        return { content: formatResponse(controller.getGoal(resolved.sessionID)) }
      },
    },
    {
      name: "get_goal",
      description: `Read the active goal for the current session.

Returns the current objective, status, and usage accounting. Returns null if no goal is active.`,
      input: getGoalInput,
      options: { codemode: false },
      execute: async (args: z.infer<typeof getGoalInput>, context) => {
        const resolved = resolveSessionID(args.session_id, context)
        if (!resolved.sessionID) {
          return { content: resolved.error ?? "Error: no session_id available" }
        }
        return { content: formatResponse(controller.getGoal(resolved.sessionID)) }
      },
    },
  ]
}

export async function registerGoalTools(
  ctx: Pick<Plugin.Context, "location" | "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config?.goal?.enabled || ctx.location.workspaceID) return

  const controller = createGoalController({ projectDir: ctx.location.directory })
  const disabledTools = new Set(config.disabled_tools ?? [])
  const tools = buildGoalTools(controller).filter(({ name }) => !disabledTools.has(name))
  if (tools.length === 0) return

  const registration = await ctx.tool.transform((editor) => {
    for (const tool of tools) editor.add(tool)
  })
  return () => registration.dispose()
}
