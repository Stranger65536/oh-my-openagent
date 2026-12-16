import type { Plugin } from "@opencode/plugin"
import type { Info, ToolEditor, ToolHooks } from "@opencode/plugin/promise/tool"

type Handler<Name extends keyof ToolHooks> = (event: ToolHooks[Name]) => void | Promise<void>

export function createToolHookTestHost(native: Info[] = []) {
  const transforms = new Set<(editor: ToolEditor) => void>()
  const handlers: { [Name in keyof ToolHooks]: Set<Handler<Name>> } = {
    "execute.before": new Set(),
    "execute.after": new Set(),
  }
  const tool = {
    async transform(callback) {
      transforms.add(callback)
      return {
        async dispose() {
          transforms.delete(callback)
        },
      }
    },
    async hook<Name extends keyof ToolHooks>(name: Name, handler: Handler<Name>) {
      const callbacks = handlers[name]
      callbacks.add(handler)
      return {
        async dispose() {
          callbacks.delete(handler)
        },
      }
    },
  } satisfies Pick<Plugin.Context["tool"], "hook" | "transform">
  return {
    tool,
    snapshot() {
      const tools = new Map(native.map((definition) => [definition.name, { ...definition, id: definition.name }]))
      for (const transform of transforms) {
        transform({
          list: () => [...tools.values()],
          get: (id) => tools.get(id),
          namespace: () => {
            throw new Error("Unexpected test namespace registration")
          },
          add: (definition) => tools.set(definition.name, { ...definition, id: definition.name }),
          update: (id, update) => {
            const current = tools.get(id)
            if (!current) return
            const draft = { ...current }
            update(draft)
            tools.set(id, draft)
          },
          remove: (id) => tools.delete(id),
        })
      }
      return tools
    },
    async dispatch<Name extends keyof ToolHooks>(name: Name, event: ToolHooks[Name]) {
      for (const callback of handlers[name]) await callback(event)
    },
    registered(name: keyof ToolHooks) {
      return handlers[name].size
    },
    registeredTransforms() {
      return transforms.size
    },
  }
}
