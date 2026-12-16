import type { Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"

type Handler<Name extends keyof SessionHooks> = (event: SessionHooks[Name]) => void | Promise<void>

export function createSessionHookTestHost(
  context: Plugin.Context["session"]["context"] = async () => [],
) {
  const handlers: { [Name in keyof SessionHooks]?: Set<Handler<Name>> } = {
    prompt: new Set(),
    context: new Set(),
    compaction: new Set(),
    "experimental.idle": new Set(),
    "experimental.model.resolve": new Set(),
    "model.request": new Set(),
    retry: new Set(),
  }
  const session = {
    context,
    async hook<Name extends keyof SessionHooks>(name: Name, handler: Handler<Name>) {
      const callbacks = handlers[name]
      if (!callbacks) throw new Error(`Unexpected session hook: ${name}`)
      callbacks.add(handler)
      return {
        async dispose() {
          callbacks.delete(handler)
        },
      }
    },
  } satisfies Pick<Plugin.Context["session"], "hook" | "context">
  return {
    session,
    async dispatch<Name extends keyof SessionHooks>(name: Name, event: SessionHooks[Name]) {
      for (const callback of handlers[name] ?? []) await callback(event)
    },
  }
}
