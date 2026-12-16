import type { Context, ToastOptions } from "@opencode/plugin/tui/context"

const MAX_SEEN_EVENTS = 128

export function subscribeToSessionToasts({ data, storage, ui }: Context, isActive: () => boolean): Array<() => void> {
  const [seen, updateSeen] = storage.memory("recent-execution-toasts", { initial: { ids: [] as string[] } })
  const notify = (id: string, sessionID: string, message: string, variant: ToastOptions["variant"]) => {
    const route = ui.router.current()
    if (!isActive() || route.type !== "session" || route.sessionID !== sessionID || seen.ids.includes(id)) return

    updateSeen((draft) => {
      draft.ids.push(id)
      if (draft.ids.length > MAX_SEEN_EVENTS) draft.ids.shift()
    })
    ui.toast.show({ title: "OmO session", message, variant, sessionID })
  }

  return [
    data.on("session.execution.succeeded", (event) =>
      notify(event.id, event.data.sessionID, "Execution completed.", "success")),
    data.on("session.execution.failed", (event) =>
      notify(event.id, event.data.sessionID, "Execution failed. See the session for details.", "error")),
    data.on("session.execution.interrupted", (event) =>
      notify(event.id, event.data.sessionID, "Execution interrupted.", "info")),
  ]
}
