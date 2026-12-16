import type { Plugin } from "@opencode/plugin"
import type { ToolHooks } from "@opencode/plugin/promise/tool"

type Handler<Name extends keyof ToolHooks> = (event: ToolHooks[Name]) => void | Promise<void>

export function createToolHookTestHost() {
  const handlers: { [Name in keyof ToolHooks]: Set<Handler<Name>> } = {
    "execute.before": new Set(),
    "execute.after": new Set(),
  }
  const tool = {
    async hook<Name extends keyof ToolHooks>(name: Name, handler: Handler<Name>) {
      const callbacks = handlers[name]
      callbacks.add(handler)
      return {
        async dispose() {
          callbacks.delete(handler)
        },
      }
    },
  } satisfies Pick<Plugin.Context["tool"], "hook">
  return {
    tool,
    async dispatch<Name extends keyof ToolHooks>(name: Name, event: ToolHooks[Name]) {
      for (const callback of handlers[name]) await callback(event)
    },
    registered(name: keyof ToolHooks) {
      return handlers[name].size
    },
  }
}
