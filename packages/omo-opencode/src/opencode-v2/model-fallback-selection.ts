import { modelKey } from "./model-fallback-policy"

export type ResolvedModelSelection = {
  readonly providerID: string
  readonly id: string
}

export function createResolvedSelectionTracker(maxTrackedSessions: number) {
  const models = new Map<string, ResolvedModelSelection>()

  return {
    remember(sessionID: string, model: ResolvedModelSelection): void {
      models.delete(sessionID)
      models.set(sessionID, { providerID: model.providerID, id: model.id })
      while (models.size > maxTrackedSessions) {
        const oldest = models.keys().next().value
        if (oldest === undefined) break
        models.delete(oldest)
      }
    },
    matches(sessionID: string, model: ResolvedModelSelection): boolean {
      const resolved = models.get(sessionID)
      return (
        resolved !== undefined && modelKey(resolved.providerID, resolved.id) === modelKey(model.providerID, model.id)
      )
    },
    delete(sessionID: string): void {
      models.delete(sessionID)
    },
    clear(): void {
      models.clear()
    },
  }
}
