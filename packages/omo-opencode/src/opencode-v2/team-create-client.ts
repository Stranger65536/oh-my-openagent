import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { isProviderDisabled } from "../shared/disabled-providers"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"
import type { OpencodeClient } from "../tools/delegate-task/types"

type TeamCreateClientContext = Pick<Plugin.Context, "location"> & Partial<Pick<Plugin.Context, "agent" | "model">>
type HostAgent = Awaited<ReturnType<Plugin.Context["agent"]["list"]>>["data"][number]
type HostModel = Awaited<ReturnType<Plugin.Context["model"]["list"]>>["data"][number]

function toDelegateAgent(agent: HostAgent) {
  return {
    name: String(agent.id),
    mode: agent.mode,
    hidden: agent.hidden,
    ...(agent.model === undefined
      ? {}
      : { model: { providerID: String(agent.model.providerID), modelID: String(agent.model.id) } }),
  }
}

function toDelegateModel(model: HostModel) {
  return { provider: String(model.providerID), id: String(model.id) }
}

async function listHostModels(
  ctx: TeamCreateClientContext,
  config: OhMyOpenCodeConfig,
  directory: string,
): Promise<HostModel[] | undefined> {
  if (typeof ctx.model?.list !== "function") return undefined
  const { data } = await ctx.model.list({ location: { directory }, types: ["chat"] })
  const disabledProviders = config.disabled_providers ?? []
  return data.filter(
    (model) => model.enabled && !isProviderDisabled(`${model.providerID}/${model.id}`, disabledProviders),
  )
}

export async function readTeamCreateAvailableModels(
  ctx: TeamCreateClientContext,
  config: OhMyOpenCodeConfig,
): Promise<Set<string> | undefined> {
  try {
    const models = await listHostModels(ctx, config, ctx.location.directory)
    return models === undefined ? undefined : new Set(models.map((model) => `${model.providerID}/${model.id}`))
  } catch (error) {
    log("[opencode-v2] team_create host model catalog read failed", { error: errorMessage(error) })
    return undefined
  }
}

export function createTeamCreateClient(
  ctx: TeamCreateClientContext,
  config: OhMyOpenCodeConfig,
  directory: string,
): OpencodeClient {
  const client = {
    app: {
      async agents() {
        if (typeof ctx.agent?.list !== "function") return { data: [] }
        const { data } = await ctx.agent.list({ location: { directory } })
        return { data: data.map(toDelegateAgent) }
      },
    },
    model: {
      async list() {
        const models = await listHostModels(ctx, config, directory)
        return { data: (models ?? []).map(toDelegateModel) }
      },
    },
  }
  // shortcut: createTeamRun member resolution reads only app.agents and model.list from the V1 client; V1 session/config methods stay unused on the V2 create path.
  return client as unknown as OpencodeClient
}
