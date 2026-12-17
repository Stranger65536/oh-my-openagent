import type { Context } from "@opencode/plugin/tui/context"

import { log } from "../shared/logger"

type SessionMessage = Awaited<ReturnType<Context["client"]["session"]["context"]>>[number]
const MAX_BOUNDARY_MESSAGE_ID_CHARS = 256

function isBoundaryMessageID(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_BOUNDARY_MESSAGE_ID_CHARS
}

export function findSideBoundaryMessageID(messages: readonly SessionMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message) continue
    if (message.type === "user" && isBoundaryMessageID(message.id)) return message.id
    if (message.type === "assistant" && message.time.completed !== undefined && isBoundaryMessageID(message.id)) {
      return message.id
    }
  }
  return undefined
}

export async function readSideBoundaryMessageID(
  session: Pick<Context["client"]["session"], "context"> | undefined,
  sessionID: string,
): Promise<string | undefined> {
  if (!session || typeof session.context !== "function") return undefined
  try {
    return findSideBoundaryMessageID(await session.context({ sessionID }))
  } catch (error) {
    log("[opencode-v2] side session could not read parent boundary context", {
      sessionID,
      error,
    })
    return undefined
  }
}
