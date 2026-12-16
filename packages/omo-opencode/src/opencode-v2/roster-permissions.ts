import type { AgentConfig } from "@opencode-ai/sdk"
import type { AgentEditor } from "@opencode/plugin/promise/agent"
import { TASK_DENIED_SUBAGENT_KEYS } from "../shared/agent-tool-restrictions"

type Rules = ReturnType<AgentEditor["list"]>[number]["permissions"]

function actionFor(tool: string): string {
  if (tool === "bash") return "shell"
  if (tool === "write" || tool === "patch" || tool === "apply_patch") return "edit"
  if (tool === "task" || tool === "delegate_task") return "subagent"
  return tool
}

function readOnlyRules(rules: Rules): Rules {
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...rules.flatMap((rule) => {
      const pattern = rule.action
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replaceAll("*", ".*")
        .replaceAll("?", ".")
      const matchesRead = new RegExp(`^${pattern}$`, rule.effect === "allow" ? "" : "i").test("read")
      return matchesRead ? [{ ...rule, action: "read" }] : []
    }),
  ]
}

export function applyAgentPermissions(
  rules: Rules,
  id: string,
  config: AgentConfig,
  disabledTools: string[],
  hostBaseline: Rules | undefined,
  prometheusMdOnlyGuardActive = false,
): void {
  if (hostBaseline) rules.push(...hostBaseline.filter((rule) => rule.effect !== "allow"))
  const permissions: Record<string, string | Record<string, string> | undefined> = config.permission ?? {}
  const readOnly =
    id === "multimodal-looker" &&
    permissions["*"] === "deny" &&
    (permissions.read === "allow" || permissions.read === "ask")
  if (readOnly) rules.splice(0, rules.length, ...readOnlyRules(rules))

  const asks: Rules = []
  const denials: Rules = []
  for (const [tool, permission] of Object.entries(permissions)) {
    if (readOnly && tool !== "read") continue
    const entries = typeof permission === "string" ? [["*", permission]] : Object.entries(permission ?? {})
    for (const [resource, effect] of entries) {
      if (effect === "ask") asks.push({ action: actionFor(tool), resource, effect })
      if (effect === "deny") denials.push({ action: actionFor(tool), resource, effect })
    }
  }
  if (asks.length > 0) {
    // shortcut: keep host denies over OmO asks, including denies with allow exceptions, until policy intersection is available.
    rules.push(...asks, ...rules.filter((rule) => rule.effect === "deny" && (!readOnly || rule.action === "read")))
  }
  rules.push(...denials)

  for (const tool of [...disabledTools, ...Object.keys(config.tools ?? {}).filter((tool) => !config.tools?.[tool])]) {
    rules.push({ action: actionFor(tool), resource: "*", effect: "deny" })
  }
  if (TASK_DENIED_SUBAGENT_KEYS.some((key) => key === id)) {
    rules.push({ action: "subagent", resource: "*", effect: "deny" })
  }
  if (id === "prometheus") {
    // V1 denies bash for Prometheus; file edits are gated by the preview prometheus-md-only guard when active.
    rules.push({ action: "shell", resource: "*", effect: "deny" })
    if (!prometheusMdOnlyGuardActive) rules.push({ action: "edit", resource: "*", effect: "deny" })
  }
}
