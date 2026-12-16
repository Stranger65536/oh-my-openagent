import type { Plugin } from "@opencode/plugin"
import type { MCPEditor } from "@opencode/plugin/promise/mcp"

type ServerConfig = Parameters<MCPEditor["set"]>[1]
type MutableServerConfig = NonNullable<ReturnType<MCPEditor["get"]>>

function copy(config: ServerConfig): MutableServerConfig {
  const cloned = structuredClone(config)
  return cloned.type === "local" ? { ...cloned, command: [...cloned.command] } : cloned
}

export function createMcpTestHost(native: Record<string, ServerConfig> = {}) {
  const transforms = new Set<(editor: MCPEditor) => void>()
  const mcp = {
    async transform(callback) {
      transforms.add(callback)
      return {
        async dispose() {
          transforms.delete(callback)
        },
      }
    },
  } satisfies Pick<Plugin.Context["mcp"], "transform">

  return {
    mcp,
    snapshot() {
      const rows = new Map(Object.entries(native).map(([name, config]) => [name, copy(config)]))
      const editor: MCPEditor = {
        list: () => [...rows],
        get: (name) => rows.get(name),
        set: (name, config) => { rows.set(name, copy(config)) },
        update(name, update) {
          const row = rows.get(name)
          if (row) update(row)
        },
        remove: (name) => { rows.delete(name) },
      }
      for (const transform of transforms) transform(editor)
      return Object.fromEntries(rows)
    },
  }
}
