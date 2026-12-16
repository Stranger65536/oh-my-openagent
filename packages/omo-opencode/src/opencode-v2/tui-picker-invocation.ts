type PickerKind = "child" | "side"

export type BeginPicker = () => {
  isCurrent: () => boolean
  release: () => void
} | undefined

export function createPickerInvocations(routeGeneration: () => number) {
  let pending: { kind: PickerKind; generation: number } | undefined

  return (kind: PickerKind): ReturnType<BeginPicker> => {
    const generation = routeGeneration()
    if (pending?.kind === kind && pending.generation === generation) return

    const invocation = { kind, generation }
    pending = invocation
    return {
      isCurrent: () => pending === invocation && routeGeneration() === generation,
      release: () => {
        if (pending === invocation) pending = undefined
      },
    }
  }
}
