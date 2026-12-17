import type { AgentConfig } from "@opencode-ai/sdk"
import { Agent, Model } from "@opencode/plugin"
import type { Contribution } from "./native-agent-roster"
import { applyAgentPermissions } from "./roster-permissions"

export function contribution(
  id: string,
  config: AgentConfig,
  model: Model.Ref,
  disabledTools: string[],
  prometheusMdOnlyGuardActive: boolean,
  displayName: string = id,
): Contribution {
  return (editor) => {
    const existed = editor.get(id) !== undefined
    const hostRules = editor.get("build")?.permissions
    editor.update(id, (agent) => {
      agent.name = Agent.Name.make(displayName)
      if (!existed) agent.mode = config.mode ?? "subagent"
      agent.model = model
      agent.description = config.description
      agent.system = config.prompt
      agent.color = config.color
      agent.steps = config.maxSteps
      if (config.temperature !== undefined) agent.request.body.temperature = config.temperature
      if (config.top_p !== undefined) agent.request.body.top_p = config.top_p
      applyAgentPermissions(
        agent.permissions,
        id,
        config,
        disabledTools,
        existed ? undefined : hostRules,
        prometheusMdOnlyGuardActive,
      )
    })
  }
}
