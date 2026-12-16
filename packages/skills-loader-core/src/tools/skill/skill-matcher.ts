import { sortByScopePriority } from "./scope-priority"
import type { CommandInfoLike } from "../../types"
import type { LoadedSkill } from "../../features/opencode-skill-loader"
import { resolveSkillAlias } from "../../features/opencode-skill-loader/skill-name-aliases"

type SkillName = { readonly name: string }

export function classifySkillMatch<T extends SkillName>(
  skills: readonly T[],
  requestedName: string,
): { kind: "selected"; skill: T } | { kind: "ambiguous" | "miss" } {
  const normalizedName = requestedName.toLowerCase()

  const exactMatch = skills.find((skill) => skill.name.toLowerCase() === normalizedName)
  if (exactMatch) {
    return { kind: "selected", skill: exactMatch }
  }

  const canonicalName = resolveSkillAlias(normalizedName)
  const aliasMatch =
    canonicalName === normalizedName ? undefined : skills.find((skill) => skill.name.toLowerCase() === canonicalName)
  if (aliasMatch) {
    return { kind: "selected", skill: aliasMatch }
  }

  const shortNameMatches = skills.filter((skill) => {
    const parts = skill.name.split("/")
    const shortName = parts[parts.length - 1]
    return parts.length > 1 && shortName?.toLowerCase() === normalizedName
  })

  if (shortNameMatches.length === 1) {
    return { kind: "selected", skill: shortNameMatches[0] }
  }

  return { kind: shortNameMatches.length > 0 ? "ambiguous" : "miss" }
}

export function matchSkillByName(skills: LoadedSkill[], requestedName: string): LoadedSkill | undefined {
  const match = classifySkillMatch(skills, requestedName)
  return match.kind === "selected" ? match.skill : undefined
}

export function matchCommandByName<TCommand extends CommandInfoLike>(
  commands: TCommand[],
  requestedName: string,
): TCommand | undefined {
  const normalizedName = requestedName.toLowerCase()
  return sortByScopePriority(commands).find((command) => command.name.toLowerCase() === normalizedName)
}

export function findPartialMatches(
  skills: LoadedSkill[],
  commands: CommandInfoLike[],
  requestedName: string,
): string[] {
  const normalizedName = requestedName.toLowerCase()
  return [...skills.map((skill) => skill.name), ...commands.map((command) => `/${command.name}`)].filter((name) =>
    name.toLowerCase().includes(normalizedName),
  )
}
