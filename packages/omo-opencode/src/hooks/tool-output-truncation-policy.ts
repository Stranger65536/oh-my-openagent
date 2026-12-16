const TRUNCATABLE_TOOLS = new Set([
  "grep",
  "Grep",
  "safe_grep",
  "glob",
  "Glob",
  "safe_glob",
  "lsp_diagnostics",
  "interactive_bash",
  "Interactive_bash",
  "skill_mcp",
  "webfetch",
  "WebFetch",
])

export function toolOutputTokenLimit(tool: string, truncateAll: boolean): number | undefined {
  if (!truncateAll && !TRUNCATABLE_TOOLS.has(tool)) return
  return tool === "webfetch" || tool === "WebFetch" ? 10_000 : 50_000
}
