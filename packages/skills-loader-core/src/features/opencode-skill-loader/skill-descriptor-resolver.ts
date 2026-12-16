import { classifySkillMatch } from "../../tools/skill/skill-matcher"
import { SCOPE_PRIORITY } from "./merger/scope-priority"
import { isDisabledSkillName } from "./skill-disable-config"
import type { SkillScope } from "./types"

export type SkillDescriptor = Readonly<{
  kind: "builtin" | "config-entry" | "omo-path" | "host-path" | "discovered" | "native"
  name: string
  scope: SkillScope
  owner?: string
  sourceId: string
  revision: string
}>

export type SkillDescriptorRow =
  | SkillDescriptor
  | { readonly kind: "unresolved"; readonly name?: string }
  | { readonly kind: "ineligible"; readonly name: string }

export type SkillDescriptorInventory = Readonly<{
  complete: boolean
  rows: readonly SkillDescriptorRow[]
}>

export type SkillDescriptorSnapshot = Readonly<{
  location: string
  generation: string
  base: SkillDescriptorInventory
  native: SkillDescriptorInventory
  disabled?: ReadonlySet<string>
  enable?: readonly string[]
  ownerOverrides?: ReadonlyMap<string, string>
  browserProvider?: string
}>

type SkillBinding = Readonly<{
  descriptor: SkillDescriptor
  location: string
  generation: string
  agent?: string
}>

export type SkillDescriptorResolution =
  | { kind: "selected"; descriptor: SkillDescriptor }
  | { kind: "suppressed" | "ambiguous" | "indeterminate" | "proven-miss" }

type SkillLoadResult =
  | Exclude<SkillDescriptorResolution, { kind: "selected" }>
  | { kind: "denied" | "stale" }
  | { kind: "loaded"; descriptor: SkillDescriptor; body: string }

function isNonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function hasExpectedOrigin(row: SkillDescriptor, native: boolean): boolean {
  if (native) return row.kind === "native" && row.scope === "config"
  switch (row.kind) {
    case "builtin":
      return row.scope === "builtin"
    case "config-entry":
    case "omo-path":
    case "host-path":
      return row.scope === "config"
    case "discovered":
      return Object.hasOwn(SCOPE_PRIORITY, row.scope) && row.scope !== "config" && row.scope !== "builtin"
    default:
      return false
  }
}

function readInventory(
  inventory: SkillDescriptorInventory,
  name: string,
  native?: {
    activeBase: readonly SkillDescriptor[]
    isNameSuppressed: (name: string) => boolean
  },
): { eligible: SkillDescriptor[]; suppressed: { name: string }[] } | undefined {
  if (!inventory.complete) return undefined

  const eligible: SkillDescriptor[] = []
  const suppressed: { name: string }[] = []
  const seen = native && new Set(native.activeBase.map((row) => row.name.toLowerCase()))
  for (const row of inventory.rows) {
    if (row.kind === "ineligible") continue
    const knownName = typeof row.name === "string" ? row.name : undefined
    if (knownName !== undefined) {
      if (seen?.has(knownName.toLowerCase())) continue
      if (native?.isNameSuppressed(knownName)) {
        suppressed.push({ name: knownName })
        continue
      }
    }
    if (
      row.kind !== "unresolved" &&
      hasExpectedOrigin(row, native !== undefined) &&
      knownName !== undefined &&
      isNonemptyString(row.sourceId) &&
      isNonemptyString(row.revision) &&
      (row.owner === undefined || typeof row.owner === "string")
    ) {
      eligible.push(row)
      seen?.add(knownName.toLowerCase())
    } else if (knownName === undefined || classifySkillMatch([{ name: knownName }], name).kind === "selected") {
      return undefined
    }
  }
  return { eligible, suppressed }
}

function mergeBaseDescriptors(
  rows: readonly SkillDescriptor[],
  isSuppressed: (row: SkillDescriptor) => boolean,
  ownerOverrides: SkillDescriptorSnapshot["ownerOverrides"],
): SkillDescriptor[] {
  const byName = new Map<string, SkillDescriptor>()
  for (const row of rows) if (row.kind === "builtin") byName.set(row.name, row)
  for (const row of rows) if (row.kind === "config-entry") byName.set(row.name, row)

  const paths = new Map<string, SkillDescriptor>()
  const hostPaths = new Map<string, SkillDescriptor>()
  for (const row of rows) {
    if (row.kind === "omo-path" && !paths.has(row.name)) paths.set(row.name, row)
    if (row.kind === "host-path" && !hostPaths.has(row.name)) hostPaths.set(row.name, row)
  }
  for (const [name, row] of hostPaths) paths.set(name, row)
  const filesystem = [...paths.values(), ...rows.filter((row) => row.kind === "discovered")]
  for (const row of filesystem) {
    if (isSuppressed(row)) continue
    const previous = byName.get(row.name)
    if (!previous || SCOPE_PRIORITY[row.scope] > SCOPE_PRIORITY[previous.scope]) byName.set(row.name, row)
  }

  const active: SkillDescriptor[] = []
  for (const row of byName.values()) {
    if (isSuppressed(row)) continue
    const owner = ownerOverrides?.get(row.name)
    active.push(owner ? { ...row, owner } : row)
  }
  return active
}

export function resolveSkillDescriptor(
  snapshot: SkillDescriptorSnapshot,
  requestedName: string,
): SkillDescriptorResolution {
  if (!isNonemptyString(snapshot.generation)) return { kind: "indeterminate" }
  const name = requestedName.replace(/^\//, "")
  const base = readInventory(snapshot.base, name)
  if (!base) return { kind: "indeterminate" }

  const disabled = snapshot.disabled ?? new Set<string>()
  const enable = new Set(snapshot.enable)
  const policySuppresses = (name: string) =>
    isDisabledSkillName(name, disabled) || (enable.size > 0 && !enable.has(name))
  const baseSuppresses = (row: SkillDescriptor) =>
    policySuppresses(row.name) ||
    (row.kind !== "config-entry" &&
      row.kind !== "builtin" &&
      (row.name === "dev-browser" || row.name === "playwright") &&
      row.name !== (snapshot.browserProvider ?? "playwright"))

  const activeBase = mergeBaseDescriptors(base.eligible, baseSuppresses, snapshot.ownerOverrides)
  const baseMatch = classifySkillMatch(activeBase, name)
  if (baseMatch.kind === "selected") return { kind: "selected", descriptor: baseMatch.skill }

  const native = readInventory(snapshot.native, name, { activeBase, isNameSuppressed: policySuppresses })
  if (!native) return { kind: "indeterminate" }

  const match = classifySkillMatch([...activeBase, ...native.eligible], name)
  if (match.kind === "selected") return { kind: "selected", descriptor: match.skill }
  if (match.kind === "ambiguous") return { kind: "ambiguous" }
  const suppressed = [...base.eligible.filter(baseSuppresses), ...native.suppressed]
  if (isDisabledSkillName(name, disabled) || classifySkillMatch(suppressed, name).kind !== "miss") {
    return { kind: "suppressed" }
  }
  return { kind: "proven-miss" }
}

function sameDescriptor(left: SkillDescriptor, right: SkillDescriptor): boolean {
  return (
    left.name === right.name &&
    left.kind === right.kind &&
    left.scope === right.scope &&
    left.sourceId === right.sourceId &&
    left.revision === right.revision &&
    left.owner === right.owner
  )
}

export async function loadAuthorizedSkill(
  { name, location, agent }: Readonly<{ name: string; location: string; agent?: string }>,
  source: {
    readSnapshot: (location: string) => SkillDescriptorSnapshot | undefined
    loadBody: (binding: SkillBinding) => string | Promise<string>
  },
  authorize: (binding: SkillBinding) => "allow" | "deny" | Promise<"allow" | "deny">,
): Promise<SkillLoadResult> {
  const snapshot = source.readSnapshot(location)
  if (!snapshot || snapshot.location !== location) return { kind: "indeterminate" }
  const resolution = resolveSkillDescriptor(snapshot, name)
  if (resolution.kind !== "selected") return resolution

  const descriptor = Object.freeze({ ...resolution.descriptor })
  const binding = Object.freeze({ descriptor, location, generation: snapshot.generation, agent })
  const decision = await authorize(binding)
  if (decision !== "allow" || (descriptor.owner && descriptor.owner !== agent)) return { kind: "denied" }

  const fresh = source.readSnapshot(location)
  if (!fresh || fresh.location !== location || fresh.generation !== binding.generation) return { kind: "stale" }
  const latest = resolveSkillDescriptor(fresh, name)
  if (latest.kind !== "selected" || !sameDescriptor(descriptor, latest.descriptor)) return { kind: "stale" }
  return { kind: "loaded", descriptor, body: await source.loadBody(binding) }
}
