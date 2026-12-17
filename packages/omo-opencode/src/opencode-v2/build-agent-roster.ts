import type { AgentConfig } from "@opencode-ai/sdk"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import { createBuiltinAgents } from "../agents/builtin-agents"
import { createSisyphusJuniorAgentWithOverrides } from "../agents/sisyphus-junior"
import type { OhMyOpenCodeConfig } from "../config"
import { buildPlanDemoteConfig } from "../plugin-handlers/plan-model-inheritance"
import { buildPrometheusAgentConfig } from "../plugin-handlers/prometheus-agent-config-builder"
import { migrateDisabledAgents } from "../shared/disabled-agents"
import { isProviderDisabled } from "../shared/disabled-providers"
import { log } from "../shared/logger"
import {
  hiddenBuildContribution,
  nativePlanConfig,
  openCodeBuilderConfig,
  planDemotionContribution,
  readNativeAgent,
  resolvePlanModel,
  type Contribution,
} from "./native-agent-roster"
import { applyAgentPermissions } from "./roster-permissions"

export async function buildAgentRoster(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig,
  prometheusMdOnlyGuardActive = false,
): Promise<Contribution[]> {
  const directory = ctx.location.directory
  const [{ data: models }, { data: hostDefault }, nativePlan, nativeBuild] = await Promise.all([
    ctx.model.list(),
    ctx.model.default(),
    readNativeAgent(ctx, "plan", directory),
    readNativeAgent(ctx, "build", directory),
  ])
  const disabledProviders = config.disabled_providers ?? []
  const enabled = models.filter(
    (model) => model.enabled && !isProviderDisabled(`${model.providerID}/${model.id}`, disabledProviders),
  )
  const catalog = new Set(enabled.map((model) => `${model.providerID}/${model.id}`))
  const defaultRef = hostDefault && `${hostDefault.providerID}/${hostDefault.id}`
  const defaultModel = defaultRef && catalog.has(defaultRef) ? defaultRef : undefined
  const disabled = migrateDisabledAgents(config.disabled_agents)
  const agents = await createBuiltinAgents(
    disabled,
    config.agents,
    directory,
    defaultModel,
    config.categories,
    config.git_master,
    [],
    undefined,
    config.browser_automation_engine?.provider,
    undefined,
    new Set(config.disabled_skills),
    false,
    config.experimental?.disable_omo_env,
    false,
    catalog,
  )

  let planContribution: Contribution | undefined
  let buildContribution: Contribution | undefined
  if (agents.sisyphus && !agents.sisyphus.disable && !config.sisyphus_agent?.disabled) {
    const plannerEnabled = config.sisyphus_agent?.planner_enabled !== false
    if (!disabled.includes("prometheus") && plannerEnabled) {
      agents.prometheus = await buildPrometheusAgentConfig({
        configAgentPlan: nativePlanConfig(nativePlan),
        pluginPrometheusOverride: config.agents?.prometheus,
        userCategories: config.categories,
        currentModel: defaultModel,
        disabledTools: config.disabled_tools,
        availableModels: catalog,
      })
    }
    if (!disabled.includes("sisyphus-junior")) {
      agents["sisyphus-junior"] = createSisyphusJuniorAgentWithOverrides(
        config.agents?.["sisyphus-junior"],
        agents.atlas?.model,
      )
    }
    if (config.sisyphus_agent?.default_builder_enabled ?? false) {
      agents["OpenCode-Builder"] = openCodeBuilderConfig(
        nativeBuild,
        config.agents?.["OpenCode-Builder"] as Record<string, unknown> | undefined,
      )
    }
    if (!disabled.includes("prometheus") && plannerEnabled && (config.sisyphus_agent?.replace_plan ?? true)) {
      const demoteConfig = buildPlanDemoteConfig(
        agents.prometheus as Record<string, unknown> | undefined,
        config.agents?.plan as Record<string, unknown> | undefined,
      )
      const rawModel = typeof demoteConfig.model === "string" ? demoteConfig.model : undefined
      if (rawModel === undefined) {
        planContribution = planDemotionContribution(nativePlan, demoteConfig, undefined)
      } else {
        const variant =
          typeof demoteConfig.reasoning === "string"
            ? demoteConfig.reasoning
            : typeof demoteConfig.variant === "string"
              ? demoteConfig.variant
              : undefined
        const model = resolvePlanModel(rawModel, variant, enabled)
        if (model) planContribution = planDemotionContribution(nativePlan, demoteConfig, model)
        else log("[opencode-v2] plan model is unavailable; skipping plan demotion", { model: rawModel })
      }
    }
    buildContribution = hiddenBuildContribution(nativeBuild)
  }

  let sisyphusRegistered = false
  let prometheusRegistered = false
  const contributions = Object.entries(agents).flatMap(([id, agent]) => {
    if (agent.disable) return []
    const selection = agent.model ?? defaultModel
    // V2 would substitute a different model if the selected one disappears.
    const model = enabled.find((candidate) => `${candidate.providerID}/${candidate.id}` === selection)
    if (!model) {
      log("[opencode-v2] agent model is unavailable; skipping registration", {
        agent: id,
        model: selection,
        providerDisabled: isProviderDisabled(selection, disabledProviders),
      })
      return []
    }
    if (id === "sisyphus") sisyphusRegistered = true
    if (id === "prometheus") prometheusRegistered = true
    const variant =
      typeof agent.variant === "string" && model.variants?.some((entry) => entry.id === agent.variant)
        ? Model.VariantID.make(agent.variant)
        : undefined
    return [
      contribution(
        id,
        agent,
        {
          providerID: Provider.ID.make(model.providerID),
          id: Model.ID.make(model.id),
          variant,
        },
        config.disabled_tools ?? [],
        prometheusMdOnlyGuardActive,
      ),
    ]
  })
  if (sisyphusRegistered) {
    if (planContribution && prometheusRegistered) contributions.push(planContribution)
    if (buildContribution) contributions.push(buildContribution)
  }
  return contributions
}

function contribution(
  id: string,
  config: AgentConfig,
  model: Model.Ref,
  disabledTools: string[],
  prometheusMdOnlyGuardActive: boolean,
): Contribution {
  return (editor) => {
    const existed = editor.get(id) !== undefined
    const hostRules = editor.get("build")?.permissions
    editor.update(id, (agent) => {
      agent.name = Agent.Name.make(id)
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
