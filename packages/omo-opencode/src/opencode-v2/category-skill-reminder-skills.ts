import type { Plugin } from "@opencode/plugin"
import type { AvailableSkill } from "../agents/dynamic-agent-prompt-builder"
import { errorMessage } from "../shared/error-type"
import { log } from "../shared/logger"

type SkillInfo = {
  readonly name?: unknown
  readonly description?: unknown
  readonly path?: unknown
}

// shortcut: public Skill.Info has no source field; stock built-in skills use `skill://` paths, while
// project, user, and plugin skills use filesystem paths, so all non-`skill://` skills are treated as custom.
function isBuiltinSkillPath(path: unknown): boolean {
  return typeof path === "string" && path.startsWith("skill://")
}

function toAvailableSkills(skills: readonly SkillInfo[]): AvailableSkill[] {
  return skills.flatMap((skill) => {
    if (typeof skill.name !== "string" || skill.name.length === 0) return []
    return [
      {
        name: skill.name,
        description: typeof skill.description === "string" ? skill.description : "",
        location: isBuiltinSkillPath(skill.path) ? "plugin" : "user",
      } satisfies AvailableSkill,
    ]
  })
}

export async function loadAvailableSkills(
  ctx: Pick<Plugin.Context, "skill">,
  directory: string,
): Promise<AvailableSkill[]> {
  try {
    const result = await ctx.skill.list({ location: { directory } })
    return Array.isArray(result?.data) ? toAvailableSkills(result.data) : []
  } catch (error) {
    log("[opencode-v2] category-skill-reminder could not list skills; using (none)", {
      directory,
      error: errorMessage(error),
    })
    return []
  }
}
