import type { Plugin } from "@opencode/plugin"
import type { SessionPrompt } from "@opencode/plugin/promise/session"
import { log } from "../shared/logger"

type AgentName = "atlas" | "sisyphus"

async function agentRegistered(
  ctx: Pick<Plugin.Context, "agent">,
  directory: string,
  agentID: AgentName,
): Promise<boolean> {
  if (typeof ctx.agent?.get !== "function") return false
  try {
    const { data } = await ctx.agent.get({ agentID, location: { directory } })
    return data !== undefined && data !== null
  } catch {
    return false
  }
}

export async function resolveActiveAgent(
  ctx: Pick<Plugin.Context, "agent">,
  directory: string,
): Promise<{ readonly name: AgentName; readonly switchTo: AgentName | undefined }> {
  if (await agentRegistered(ctx, directory, "atlas")) return { name: "atlas", switchTo: "atlas" }
  if (await agentRegistered(ctx, directory, "sisyphus")) return { name: "sisyphus", switchTo: "sisyphus" }
  return { name: "sisyphus", switchTo: undefined }
}

export async function switchSessionAgent(
  ctx: Pick<Plugin.Context, "session">,
  sessionID: SessionPrompt["sessionID"],
  agent: AgentName | undefined,
): Promise<void> {
  if (!agent || typeof ctx.session.switchAgent !== "function") return
  if (typeof ctx.session.get === "function") {
    try {
      const session = await ctx.session.get({ sessionID })
      if (session?.agent === agent) return
    } catch {
      // Best effort: attempt the switch below.
    }
  }
  try {
    if (agent === "atlas") await ctx.session.switchAgent({ sessionID, agent: "atlas" })
    else await ctx.session.switchAgent({ sessionID, agent: "sisyphus" })
  } catch (error) {
    log("[opencode-v2] ulw-execute could not switch the session agent", {
      sessionID: String(sessionID),
      agent,
      error: String(error),
    })
  }
}
