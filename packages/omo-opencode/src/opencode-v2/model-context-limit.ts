import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"

export function resolveModelContextLimit(
  models: readonly unknown[],
  model: { readonly providerID: unknown; readonly id: unknown },
): number | undefined {
  if (!Array.isArray(models)) return undefined
  for (const entry of models) {
    if (!isPlainRecord(entry) || entry.providerID !== model.providerID || entry.id !== model.id) continue
    const limit = isPlainRecord(entry.limit) ? entry.limit.context : undefined
    if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) return limit
  }
  return undefined
}
