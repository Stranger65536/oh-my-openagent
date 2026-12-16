import { isRecord } from "@oh-my-opencode/utils"
import type { V2RunClient } from "./v2-http"

type Progress =
  | { type: "delivered" }
  | { type: "text.delta"; messageId: string; ordinal: number; delta: string }
  | { type: "tool"; name: string }
  | { type: "retry" }
  | { type: "waiting"; reason: string }
  | { type: "stream.unavailable" }

async function consumeEvents(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  receive: (event: unknown) => void,
): Promise<void> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    const maxFrameLength = 256 * 1024
    let buffer = ""
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done || signal.aborted) return
      buffer += decoder.decode(value, { stream: true })
      let boundary: RegExpExecArray | null
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        if (boundary.index > maxFrameLength) throw new Error("OpenCode event frame is too large")
        const frame = buffer.slice(0, boundary.index)
        buffer = buffer.slice(boundary.index + boundary[0].length)
        const data = frame.split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n")
        if (data) receive(JSON.parse(data))
      }
      if (buffer.length > maxFrameLength) throw new Error("OpenCode event frame is too large")
    }
  } finally {
    signal.removeEventListener("abort", cancel)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export function startV2Progress(
  client: V2RunClient,
  sessionId: string,
  admissionId: string,
  json: boolean,
  runSignal: AbortSignal,
) {
  const streamController = new AbortController()
  const signal = AbortSignal.any([streamController.signal, runSignal])
  const ready = Promise.withResolvers<void>()
  let stopping = false

  function emit(progress: Progress): void {
    if (runSignal.aborted) return
    if (json) {
      console.error(JSON.stringify({ ...progress, sessionId }))
      return
    }
    switch (progress.type) {
      case "delivered": console.log("Prompt delivered"); break
      case "tool": console.log(`Tool: ${progress.name}`); break
      case "retry": console.log("OpenCode is retrying"); break
      case "waiting": console.log(`Waiting: ${progress.reason}`); break
      case "stream.unavailable": console.log("OpenCode event stream unavailable; checking the transcript"); break
    }
  }

  let inTurn = false
  let sawDelivery = false
  function unavailable(): void {
    if (!stopping && !signal.aborted) emit({ type: "stream.unavailable" })
    streamController.abort()
    ready.resolve()
  }
  const readinessDeadline = setTimeout(unavailable, 1_000)
  const stream = (async () => {
    try {
      await consumeEvents(await client.openEvents(signal), signal, (event) => {
        if (!isRecord(event) || !isRecord(event.data)) return
        if (event.type === "server.connected") {
          clearTimeout(readinessDeadline)
          ready.resolve()
          return
        }
        const { data } = event
        if (data.sessionID !== sessionId) return
        if (event.type === "session.inbox.delivered") {
          inTurn = !sawDelivery && data.inboxID === admissionId
          sawDelivery ||= inTurn
          if (inTurn) emit({ type: "delivered" })
        } else if (inTurn) {
          switch (event.type) {
            case "session.execution.started":
            case "session.execution.succeeded":
            case "session.execution.failed":
            case "session.execution.interrupted":
              inTurn = false
              break
            case "session.text.delta":
              if (typeof data.assistantMessageID === "string" && typeof data.ordinal === "number" &&
                  typeof data.delta === "string") {
                emit({ type: "text.delta", messageId: data.assistantMessageID, ordinal: data.ordinal, delta: data.delta })
              }
              break
            case "session.tool.input.started":
              if (typeof data.name === "string") emit({ type: "tool", name: data.name })
              break
            case "session.retry.scheduled":
              emit({ type: "retry" })
              break
          }
        }
      })
    } catch {
      unavailable()
    } finally {
      clearTimeout(readinessDeadline)
      unavailable()
    }
  })()

  return {
    ready: ready.promise,
    waiting(reason: string) { emit({ type: "waiting", reason }) },
    stop() {
      stopping = true
      streamController.abort()
      return stream
    },
  }
}
