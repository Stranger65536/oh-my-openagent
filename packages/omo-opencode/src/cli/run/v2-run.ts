import { setTimeout as delay } from "node:timers/promises"
import { randomBytes } from "node:crypto"
import { resolve } from "node:path"
import { isRecord } from "@oh-my-opencode/utils"
import { PUBLISHED_PACKAGE_NAME } from "../../shared"
import { serializeError } from "./events"
import { suppressRunInput } from "./stdin-suppression"
import type { RunOptions } from "./types"
import { responseData, V2HttpError, type V2RunClient } from "./v2-http"
import { readV2Turn, type V2Admission } from "./v2-transcript"

const DELIVERY_TIMEOUT_MS = 30_000
const MISSING_OUTCOME_TIMEOUT_MS = 60_000
const POLL_INTERVAL_MS = 500

const sessionPath = (id: string) => `session/${encodeURIComponent(id)}`

async function resolveV2Session(
  client: V2RunClient,
  options: RunOptions,
  agent: string,
  signal: AbortSignal,
  model?: { providerID: string; id: string },
): Promise<string> {
  if (options.sessionId) {
    const data = responseData(await client.request(sessionPath(options.sessionId), { signal }))
    if (!isRecord(data) || data.id !== options.sessionId) throw new Error("Invalid OpenCode session response")
    if (
      (options.agent && agent !== data.agent) ||
      (model && (!isRecord(data.model) || model.id !== data.model.id || model.providerID !== data.model.providerID))
    ) {
      throw new Error("OpenCode V2 run cannot override the agent or model on an existing session")
    }
    return options.sessionId
  }

  const data = responseData(await client.request("session", {
    method: "POST",
    body: {
      title: `${PUBLISHED_PACKAGE_NAME} run`,
      agent,
      ...(model && { model }),
      location: { directory: resolve(options.directory ?? process.cwd()) },
      permissions: [{ action: "question", resource: "*", effect: "deny" }],
    },
    signal,
  }))
  if (!isRecord(data) || typeof data.id !== "string" || !data.id) throw new Error("Invalid OpenCode session response")
  return data.id
}

async function admitPrompt(client: V2RunClient, sessionId: string, id: string, text: string): Promise<number> {
  const data = responseData(await client.request(`${sessionPath(sessionId)}/prompt`, {
    method: "POST",
    body: { id, text, delivery: "queue" },
  }))
  if (
    !isRecord(data) || data.sessionID !== sessionId || data.type !== "user" || data.id !== id ||
    !isRecord(data.time) || typeof data.time.created !== "number"
  ) {
    throw new Error("OpenCode did not return a valid prompt admission")
  }
  return data.time.created
}

const inboxPath = (path: string, admission: V2Admission) => `${path}/inbox/${encodeURIComponent(admission.id)}`

async function cancelV2Prompt(client: V2RunClient, sessionId: string, admission: V2Admission): Promise<void> {
  const path = sessionPath(sessionId)
  const turn = await readV2Turn(client, path, admission)
  if (turn?.outcome || turn?.overlappingInput) return
  if (!turn) {
    await client.request(inboxPath(path, admission), { method: "DELETE" })
    // A queue deletion can race delivery. Recheck the transcript before stopping an execution.
    const delivered = await readV2Turn(client, path, admission)
    if (!delivered || delivered.outcome || delivered.overlappingInput) return
  }
  // Stock 2.5.1 interrupts the current execution; it cannot atomically match an inbox ID.
  const result = await client.request(`${path}/interrupt`, { method: "POST" })
  if (!isRecord(result) || result.interrupted !== true) {
    console.error("OpenCode did not confirm an active session interruption")
  }
}

export async function runV2(
  client: V2RunClient,
  options: RunOptions,
  agent: string,
  model?: { providerID: string; modelID: string },
): Promise<{ exitCode: number; sessionId: string; messageCount: number; summary: string; terminal?: true }> {
  const controller = new AbortController()
  const interrupt = () => controller.abort()
  process.on("SIGINT", interrupt)
  const restoreInput = suppressRunInput(process.stdin, interrupt)
  const log = options.json ? console.error : console.log
  let sessionId = options.sessionId ?? ""
  let admission: V2Admission | undefined
  try {
    const sessionModel = model && { providerID: model.providerID, id: model.modelID }
    sessionId = await resolveV2Session(client, options, agent, controller.signal, sessionModel)
    log(`Session: ${sessionId}`)
    if (model) log(`Model: ${model.providerID}/${model.modelID}`)
    controller.signal.throwIfAborted()
    const path = sessionPath(sessionId)
    // Stock message IDs use an ascending timestamp prefix. Keep the ID even if the response is lost.
    const timestamp = (BigInt(Date.now()) * 0x1000n).toString(16).padStart(12, "0")
    admission = { id: `msg_${timestamp}${randomBytes(7).toString("hex")}` }
    let admissionError: unknown
    try {
      admission.created = await admitPrompt(client, sessionId, admission.id, options.message)
    } catch (error) {
      if (error instanceof V2HttpError && error.status >= 400 && error.status < 500 && error.status !== 408) {
        admission = undefined
        throw error
      }
      // The POST may have committed. Only read or cancel this ID; never send another prompt.
      admissionError = error
    }
    const waitStartedAt = Date.now()
    let delivered = false
    let missingOutcomeChecks = 0
    for (;;) {
      controller.signal.throwIfAborted()
      let turn = await readV2Turn(client, path, admission, controller.signal)
      const elapsed = Date.now() - waitStartedAt
      if (!delivered && !turn && elapsed >= DELIVERY_TIMEOUT_MS) {
        await client.request(inboxPath(path, admission), { method: "DELETE", signal: controller.signal })
        turn = await readV2Turn(client, path, admission, controller.signal)
        if (!turn) throw new Error("OpenCode did not deliver the admitted prompt", { cause: admissionError })
      }
      delivered ||= turn !== undefined
      if (turn?.overlappingInput) throw new Error("Cannot identify the prompt outcome after overlapping session input")
      if (turn?.outcome) {
        const succeeded = turn.outcome === "succeeded" && turn.messageCount > 0
        const exitCode = succeeded ? 0 : turn.outcome === "interrupted" ? 130 : 1
        if (!options.json && turn.text) console.log(turn.text)
        const summary = exitCode === 0
          ? turn.text || "Run completed"
          : exitCode === 130 ? "Run interrupted" : "OpenCode turn failed or produced no assistant message"
        if (exitCode === 1) console.error(summary)
        return { exitCode, sessionId, messageCount: turn.messageCount, summary: summary.slice(0, 200), terminal: true }
      }
      if (delivered && elapsed >= MISSING_OUTCOME_TIMEOUT_MS) {
        const active = responseData(await client.request("session/active", { signal: controller.signal }))
        if (!isRecord(active)) throw new Error("Invalid OpenCode active session response")
        missingOutcomeChecks = active[sessionId] === undefined ? missingOutcomeChecks + 1 : 0
        if (missingOutcomeChecks >= 2) {
          throw new Error("OpenCode stopped without a terminal outcome for the admitted prompt")
        }
      }
      await delay(POLL_INTERVAL_MS, undefined, { signal: controller.signal })
    }
  } catch (error) {
    if (controller.signal.aborted) {
      try {
        if (admission) await cancelV2Prompt(client, sessionId, admission)
      } catch (cancelError) {
        console.error(`Could not interrupt OpenCode: ${serializeError(cancelError)}`)
      }
      console.error("Run interrupted")
      return { exitCode: 130, sessionId, messageCount: 0, summary: "Run interrupted" }
    }
    const summary = error instanceof V2HttpError && error.status === 404 && !admission && options.sessionId
      ? `Session not found or unavailable: ${options.sessionId}`
      : serializeError(error)
    console.error(`Error: ${summary}`)
    return { exitCode: 1, sessionId, messageCount: 0, summary: summary.slice(0, 200) }
  } finally {
    process.removeListener("SIGINT", interrupt)
    restoreInput()
  }
}
