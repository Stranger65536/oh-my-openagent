import pc from "picocolors"
import type { RunOptions, RunContext, ServerConnection } from "./types"
import { createEventState, processEvents, serializeError } from "./events"
import { loadPluginConfig } from "../../plugin-config"
import { createServerConnection } from "./server-connection"
import { resolveSession } from "./session-resolver"
import { createJsonOutputManager } from "./json-output"
import { executeOnCompleteHook } from "./on-complete-hook"
import { resolveRunAgent } from "./agent-resolver"
import { resolveRunModel } from "./model-resolver"
import { pollForCompletion } from "./poll-for-completion"
import { waitForPromptStart } from "./prompt-start"
import { loadAgentProfileColors } from "./agent-profile-colors"
import { suppressRunInput } from "./stdin-suppression"
import { createTimestampedStdoutController } from "./timestamp-output"
import { createCliPostHog } from "../../shared/posthog"
import { dispatchInternalPrompt, isInternalPromptDispatchAccepted } from "../../shared/prompt-async-gate"
import { isAmbiguousPostDispatchPromptFailure } from "../../shared/prompt-failure-classifier"
import { resolveRunnableRunAgent } from "./runnable-agent-resolver"
import { V2RunClient } from "./v2-http"
import { runV2 } from "./v2-run"

export { resolveRunAgent }

const EVENT_PROCESSOR_SHUTDOWN_TIMEOUT_MS = 2_000

export async function waitForEventProcessorShutdown(
  eventProcessor: Promise<void>,
  timeoutMs = EVENT_PROCESSOR_SHUTDOWN_TIMEOUT_MS,
): Promise<void> {
  const completed = await Promise.race([
    eventProcessor.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ])

  void completed
}

export async function run(options: RunOptions): Promise<number> {
  process.env.OPENCODE_CLI_RUN_MODE = "true"
  process.env.OPENCODE_CLIENT = "run"

  const startTime = Date.now()
  const { message, directory = process.cwd() } = options

  const jsonManager = options.json ? createJsonOutputManager() : null
  if (jsonManager) jsonManager.redirectToStderr()
  const timestampOutput = options.json || options.timestamp === false ? null : createTimestampedStdoutController()
  timestampOutput?.enable()

  const pluginConfig = loadPluginConfig(directory, { command: "run" })
  const resolvedAgent = resolveRunAgent(options, pluginConfig)
  const abortController = new AbortController()

  const posthog = createCliPostHog({ configEnabled: pluginConfig.telemetry })
  try {
    posthog.trackActive("run_started")
  } catch (error) {
    if (!(error instanceof Error)) {
      void error
    }
  }

  try {
    const resolvedModel = resolveRunModel(options.model)

    const abortStartup = () => abortController.abort()
    let connection: ServerConnection
    process.on("SIGINT", abortStartup)
    try {
      connection = await createServerConnection({
        port: options.port,
        attach: options.attach,
        signal: abortController.signal,
        json: options.json,
      })
      if (abortController.signal.aborted && !(connection.client instanceof V2RunClient)) {
        await connection.cleanup()
        abortController.signal.throwIfAborted()
      }
    } catch (error) {
      process.removeListener("SIGINT", abortStartup)
      throw error
    }
    const { client, cleanup: serverCleanup } = connection

    if (client instanceof V2RunClient) {
      let cleanupError = ""
      const outcome = await runV2(client, options, resolvedAgent, abortController, resolvedModel).finally(async () => {
        try {
          await serverCleanup()
        } catch (error) {
          cleanupError = `OpenCode cleanup failed: ${serializeError(error)}`
          console.error(cleanupError)
        } finally {
          process.removeListener("SIGINT", abortStartup)
        }
      })
      const { sessionId, messageCount } = outcome
      const interrupted = abortController.signal.aborted
      const cleanupFailedAfterSuccess = cleanupError.length > 0 && outcome.exitCode === 0
      const exitCode = interrupted ? 130 : cleanupFailedAfterSuccess ? 1 : outcome.exitCode
      const summary = interrupted ? "Run interrupted" : cleanupFailedAfterSuccess ? cleanupError : outcome.summary
      const durationMs = Date.now() - startTime
      if (options.onComplete && outcome.terminal && !interrupted && !cleanupFailedAfterSuccess) {
        await executeOnCompleteHook({ command: options.onComplete, sessionId, exitCode, durationMs, messageCount })
      }
      jsonManager?.emitResult({ sessionId, success: exitCode === 0, durationMs, messageCount, summary: summary.slice(0, 200) })
      return exitCode
    }
    process.removeListener("SIGINT", abortStartup)

    const cleanup = () => {
      serverCleanup()
    }

    const restoreInput = suppressRunInput()
    const handleSigint = () => {
      console.log(pc.yellow("\nInterrupted. Shutting down..."))
      restoreInput()
      cleanup()
      process.exit(130)
    }

    process.on("SIGINT", handleSigint)

    try {
      const sessionID = await resolveSession({
        client,
        sessionId: options.sessionId,
        directory,
      })
      const runnableAgent = await resolveRunnableRunAgent(client, resolvedAgent, pluginConfig)

      console.log(pc.dim(`Session: ${sessionID}`))

      if (resolvedModel) {
        console.log(pc.dim(`Model: ${resolvedModel.providerID}/${resolvedModel.modelID}`))
      }

      const ctx: RunContext = {
        client,
        sessionID,
        directory,
        abortController,
        verbose: options.verbose ?? false,
      }
      const events = await client.event.subscribe({ query: { directory } })
      const eventState = createEventState()
      eventState.agentColorsByName = await loadAgentProfileColors(client)
      const eventProcessor = processEvents(ctx, events.stream, eventState).catch(() => {})

      const promptResult = await dispatchInternalPrompt({
        mode: "async",
        client,
        sessionID,
        source: "cli-run",
        settleMs: 0,
        queueBehavior: "defer",
        input: {
          path: { id: sessionID },
          body: {
            agent: runnableAgent,
            ...(resolvedModel ? { model: resolvedModel } : {}),
            tools: {
              question: false,
            },
            parts: [{ type: "text", text: message }],
          },
          query: { directory },
        },
      })
      const promptMayHaveBeenAccepted =
        promptResult.status === "failed" && isAmbiguousPostDispatchPromptFailure(promptResult)
      if (promptResult.status === "failed") {
        if (promptMayHaveBeenAccepted) {
          if (options.verbose) {
            console.error(pc.dim("promptAsync returned an ambiguous error after dispatch; continuing to poll session"))
          }
        } else {
          throw promptResult.error
        }
      }
      if (!promptMayHaveBeenAccepted && !isInternalPromptDispatchAccepted(promptResult)) {
        throw new Error(`Session ${sessionID} is not idle; promptAsync skipped by gate: ${promptResult.status}`)
      }
      await waitForPromptStart(ctx, eventState, abortController)
      const exitCode = await pollForCompletion(ctx, eventState, abortController, {
        requireMeaningfulWork: true,
      })

      abortController.abort()

      await waitForEventProcessorShutdown(eventProcessor)
      cleanup()

      const durationMs = Date.now() - startTime

      if (options.onComplete) {
        await executeOnCompleteHook({
          command: options.onComplete,
          sessionId: sessionID,
          exitCode,
          durationMs,
          messageCount: eventState.messageCount,
        })
      }

      if (jsonManager) {
        jsonManager.emitResult({
          sessionId: sessionID,
          success: exitCode === 0,
          durationMs,
          messageCount: eventState.messageCount,
          summary: eventState.lastPartText.slice(0, 200) || "Run completed",
        })
      }

      return exitCode
    } catch (err) {
      cleanup()
      throw err
    } finally {
      process.removeListener("SIGINT", handleSigint)
      restoreInput()
    }
  } catch (err) {
    if (jsonManager) jsonManager.restore()
    timestampOutput?.restore()
    if (err instanceof Error && err.name === "AbortError") {
      return 130
    }
    console.error(pc.red(`Error: ${serializeError(err)}`))
    return 1
  } finally {
    try {
      await posthog.shutdown()
    } catch (error) {
      if (!(error instanceof Error)) {
        void error
      }
    }
    timestampOutput?.restore()
  }
}
