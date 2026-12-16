import { isRecord } from "@oh-my-opencode/utils"
import { responseData, V2HttpError, type V2RunClient } from "./v2-http"

export interface V2Admission {
  id: string
  created?: number
}

interface V2Turn {
  outcome?: "succeeded" | "failed" | "interrupted"
  overlappingInput: boolean
  messageCount: number
  text: string
}

export async function readV2Turn(
  client: V2RunClient,
  sessionPath: string,
  admission: V2Admission,
  signal: AbortSignal,
): Promise<V2Turn | undefined> {
  if (admission.created === undefined) {
    let message: unknown
    try {
      message = responseData(await client.read(`${sessionPath}/message/${encodeURIComponent(admission.id)}`, signal))
    } catch (error) {
      if (error instanceof V2HttpError && error.status === 404) return undefined
      throw error
    }
    if (!isRecord(message) || message.id !== admission.id || message.type !== "user" ||
        !isRecord(message.time) || typeof message.time.created !== "number") {
      throw new Error("Invalid OpenCode admitted message")
    }
    admission.created = message.time.created
  }
  const created = admission.created
  let turn: V2Turn = { overlappingInput: false, messageCount: 0, text: "" }
  for await (const message of readV2Messages(client, sessionPath, signal)) {
    if (message.type === "user" && message.id === admission.id) return turn
    if (isRecord(message.time) && typeof message.time.created === "number" && message.time.created < created) {
      return undefined
    }
    if (message.type === "idle") {
      const outcome = message.outcome
      if (outcome !== "succeeded" && outcome !== "failed" && outcome !== "interrupted") {
        throw new Error("Invalid OpenCode transcript outcome")
      }
      // In reverse order, the nearest idle after our user message closes its execution.
      turn = { outcome, overlappingInput: false, messageCount: 0, text: "" }
    } else if (message.type === "user" || message.type === "synthetic") {
      turn.overlappingInput = true
    } else if (message.type === "assistant") {
      turn.messageCount++
      if (!turn.text && Array.isArray(message.content)) {
        turn.text = message.content
          .filter((part) => isRecord(part) && part.type === "text" && typeof part.text === "string")
          .map((part) => part.text)
          .join("")
      }
    }
  }
}

async function* readV2Messages(client: V2RunClient, sessionPath: string, signal: AbortSignal, limit = "50") {
  let cursor: string | undefined
  const seenCursors = new Set<string>()
  do {
    const query = new URLSearchParams({ limit, ...(cursor ? { cursor } : { order: "desc" }) })
    const page = await client.read(`${sessionPath}/message?${query}`, signal)
    if (!isRecord(page) || !Array.isArray(page.data)) throw new Error("Invalid OpenCode transcript page")
    for (const message of page.data) {
      if (!isRecord(message)) throw new Error("Invalid OpenCode transcript message")
      yield message
    }
    cursor = page.data.length > 0 && isRecord(page.cursor) && typeof page.cursor.next === "string"
      ? page.cursor.next
      : undefined
    if (cursor && seenCursors.has(cursor)) throw new Error("OpenCode transcript repeated its pagination cursor")
    if (cursor) seenCursors.add(cursor)
  } while (cursor)
}

function messageId(message: Record<string, unknown>): string {
  if (typeof message.id !== "string" || !message.id) throw new Error("Invalid OpenCode transcript message ID")
  return message.id
}

export async function readV2TranscriptHead(client: V2RunClient, sessionPath: string, signal: AbortSignal) {
  for await (const message of readV2Messages(client, sessionPath, signal, "1")) return messageId(message)
}

export async function readV2TodoSnapshot(client: V2RunClient, sessionPath: string, signal: AbortSignal) {
  const session = responseData(await client.read(sessionPath, signal))
  if (!isRecord(session)) throw new Error("Invalid OpenCode session response")
  let revertBoundary = isRecord(session.revert) && typeof session.revert.messageID === "string"
    ? session.revert.messageID
    : undefined
  let watermark: string | undefined
  for await (const message of readV2Messages(client, sessionPath, signal)) {
    watermark ??= messageId(message)
    if (revertBoundary) {
      if (message.id === revertBoundary) revertBoundary = undefined
      continue
    }
    if (message.type !== "assistant" || !Array.isArray(message.content)) continue
    const update: unknown = message.content.findLast((part) =>
      isRecord(part) && part.type === "tool" && part.name === "todowrite" &&
      isRecord(part.state) && part.state.status === "completed",
    )
    if (!isRecord(update) || !isRecord(update.state)) continue
    const todos = isRecord(update.state.input) ? update.state.input.todos : undefined
    if (!Array.isArray(todos)) throw new Error("Invalid OpenCode todo list")
    const unfinished = todos.filter((todo) => !isRecord(todo) || (todo.status !== "completed" && todo.status !== "cancelled")).length
    return { watermark, unfinished }
  }
  if (revertBoundary) throw new Error("OpenCode todo state could not be read before the staged revert")
  if (watermark === undefined) throw new Error("OpenCode transcript is empty after a completed turn")
  return { watermark, unfinished: 0 }
}
