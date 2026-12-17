import type { Plugin } from "@opencode/plugin"

export const TEAM_MEMBER_SYSTEM_KEY = "oh-my-openagent.team-member-system"

export function teamMemberPromptMetadata(skillContent: string | undefined): Record<string, string> | undefined {
  return skillContent ? { [TEAM_MEMBER_SYSTEM_KEY]: skillContent } : undefined
}

// shortcut: public session.prompt has no system field, so team member system content rides on prompt metadata and is appended to the request system parts for that turn.
export async function registerTeamMemberSystemHook(
  ctx: Pick<Plugin.Context, "session">,
): Promise<Plugin.Cleanup | undefined> {
  if (typeof ctx.session?.hook !== "function") return undefined
  let active = true
  const registration = await ctx.session.hook("context", (event) => {
    if (!active) return
    const lastUser = event.messages.findLast((message) => message.role === "user")
    const text = lastUser?.metadata?.[TEAM_MEMBER_SYSTEM_KEY]
    if (typeof text !== "string" || text.length === 0) return
    if (event.system.some((part) => part.text === text)) return
    event.system.push({ type: "text", text })
  })
  return async () => {
    active = false
    await registration.dispose()
  }
}

export async function cleanupWithTeamMemberSystemHook(
  ctx: Pick<Plugin.Context, "session"> | undefined,
  dispose: () => Promise<void>,
): Promise<Plugin.Cleanup> {
  let systemHook: Plugin.Cleanup | undefined
  try {
    systemHook = ctx === undefined ? undefined : await registerTeamMemberSystemHook(ctx)
  } catch (error) {
    const results = await Promise.allSettled([Promise.resolve().then(dispose)])
    const cleanupErrors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], "OpenCode 2 team setup failed")
    throw error
  }
  let cleaned = false
  return async () => {
    if (cleaned) return
    cleaned = true
    const results = await Promise.allSettled([
      Promise.resolve().then(dispose),
      Promise.resolve().then(() => systemHook?.()),
    ])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 team cleanup failed")
  }
}
