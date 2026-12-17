import { getAgentDisplayName } from "../shared/agent-display-names"
import { validateAgentOrder } from "../shared/agent-ordering"

type AgentOverridesMap = NonNullable<Parameters<typeof getAgentDisplayName>[1]>

export function resolveRosterDisplayName(id: string, overrides?: AgentOverridesMap): string {
  return getAgentDisplayName(id, overrides)
}

export function nativeDisplayNameOverride(id: string, overrides?: AgentOverridesMap): string | undefined {
  const resolved = getAgentDisplayName(id, overrides)
  return resolved === id ? undefined : resolved
}

// shortcut: V2 Agent.Info has no order field and AgentEditor has no reorder API, so contribution order is the only host-supported ordering lever; native agents keep host order.
export function orderRosterEntries<T>(
  entries: ReadonlyArray<readonly [string, T]>,
  agentOrder: readonly string[] | undefined,
  overrides?: AgentOverridesMap,
): Array<readonly [string, T]> {
  const { order } = validateAgentOrder(agentOrder)
  const ordered: Array<readonly [string, T]> = []
  const seen = new Set<string>()

  for (const id of order) {
    const entry = entries.find(([candidate]) => candidate === id)
    if (!entry || seen.has(id)) continue
    ordered.push(entry)
    seen.add(id)
  }

  const remaining = entries
    .filter(([id]) => !seen.has(id))
    .sort(([leftId], [rightId]) => {
      const left = resolveRosterDisplayName(leftId, overrides)
      const right = resolveRosterDisplayName(rightId, overrides)
      return left.localeCompare(right) || leftId.localeCompare(rightId)
    })

  ordered.push(...remaining)
  return ordered
}
