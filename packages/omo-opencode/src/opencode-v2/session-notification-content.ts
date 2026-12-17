import type { Plugin } from "@opencode/plugin"
import { buildReadyNotificationContent } from "../hooks/session-notification-content"

export type NotificationSessionApi = Pick<Plugin.Context["session"], "get" | "context">
type SessionInfo = Awaited<ReturnType<NotificationSessionApi["get"]>>
type StoredMessage = Awaited<ReturnType<NotificationSessionApi["context"]>>[number]
type V1Message = {
  info: { role?: string; error?: unknown }
  parts: Array<{ type?: string; text?: string }>
}

export type ReadyNotificationInput = {
  readonly sessionID: string
  readonly baseTitle: string
  readonly baseMessage: string
}

function toV1Message(message: StoredMessage): V1Message {
  if (message.type === "user") {
    return { info: { role: "user" }, parts: [{ type: "text", text: message.text }] }
  }
  if (message.type === "assistant") {
    return {
      info: { role: "assistant", error: message.error },
      parts: message.content.flatMap((part) => (part.type === "text" ? [{ type: "text", text: part.text }] : [])),
    }
  }
  return { info: {}, parts: [] }
}

export async function buildSessionReadyNotificationContent(
  session: NotificationSessionApi,
  directory: string,
  input: ReadyNotificationInput,
  sessionInfo?: SessionInfo,
): Promise<{ title: string; message: string }> {
  const adapter: Parameters<typeof buildReadyNotificationContent>[0] = {
    directory,
    client: {
      session: {
        get: async ({ path }) => ({
          data: sessionInfo ?? (await session.get({ sessionID: path.id })),
        }),
        messages: async ({ path }) => {
          const messages = await session.context({ sessionID: path.id })
          return { data: Array.isArray(messages) ? messages.map(toV1Message) : [] }
        },
      },
    },
  }
  return buildReadyNotificationContent(adapter, input)
}
