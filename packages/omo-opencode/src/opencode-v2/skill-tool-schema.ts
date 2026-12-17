import type { SessionContext } from "@opencode/plugin/promise/session"
import { getAgentConfigKey } from "../shared/agent-display-names"

type SkillJsonSchema = SessionContext["tools"][string]["input"]

export const SKILL_TOOL_NAME = "skill" as const

export const SKILL_TOOL_MODEL_INPUT_SCHEMA: SkillJsonSchema = {
  type: "object",
  properties: {
    name: {
      type: "string",
      description:
        "The skill or command name (e.g., 'review-work' or 'publish'). Use without leading slash for commands.",
    },
    user_message: {
      description:
        "Optional arguments or context for command invocation. Example: name='publish', user_message='patch'",
      type: "string",
    },
  },
  required: ["name"],
  additionalProperties: false,
}

// The native tool's Effect Schema validates { id } before execute. Replacing the editor schema with a permissive
// shape lets the wrapped execute receive V1-shaped { name, user_message } means; session.context still presents the
// exact per-agent model-facing schema.
export const SKILL_TOOL_EDITOR_INPUT_SCHEMA: SkillJsonSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    user_message: { type: "string" },
    id: { type: "string" },
  },
}

// shortcut: stock 2.5.1 native skill tool input schema; restore it in session.context for non-OmO agents because
// the shared editor schema is necessarily permissive. Upgrade if the host exposes a per-agent editor or public
// native schema projection.
export const NATIVE_SKILL_INPUT_SCHEMA: SkillJsonSchema = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description: "The ID of an available skill or a skill explicitly referenced by the user",
    },
  },
  required: ["id"],
  additionalProperties: false,
}

const OMO_AGENT_KEYS: ReadonlySet<string> = new Set([
  "sisyphus",
  "hephaestus",
  "prometheus",
  "atlas",
  "sisyphus-junior",
  "oracle",
  "librarian",
  "explore",
  "multimodal-looker",
  "metis",
  "momus",
])

export function isOmoSkillAgent(agent: string): boolean {
  return OMO_AGENT_KEYS.has(getAgentConfigKey(agent))
}
