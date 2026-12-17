import type { Plugin } from "@opencode/plugin"
import type { ParsedTokenLimitError } from "../hooks/anthropic-context-window-limit-recovery/types"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import {
  clearSessionState,
  CONTINUATION_DESCRIPTION,
  CONTINUATION_METADATA_KEY,
  CONTINUATION_TEXT,
  getOrCreateSessionState,
  isFailedRecoveryEpisode,
  parseSessionTokenLimitError,
  recoveryLogFields,
  resetRecoveryEpisode,
  type RecoveryContext,
  type RecoveryEpisode,
  type SessionRecoveryState,
} from "./context-window-recovery-policy"

const logTag = "[opencode-v2] context window recovery"

export type ContextWindowRecoveryObserver = {
  readonly ctx: Plugin.Context
  readonly state: RecoveryContext
  readonly signal: AbortSignal
  readonly isActive: () => boolean
  readonly matchesLocation: (location: { directory: string; workspaceID?: string } | undefined) => boolean
  readonly triggerCompaction: (
    sessionID: string,
    source: string,
    parsed: ParsedTokenLimitError,
    sessionState: SessionRecoveryState,
  ) => Promise<void>
}

async function continueAfterRecovery(
  deps: ContextWindowRecoveryObserver,
  sessionID: string,
  episode: RecoveryEpisode,
  reason: "auto" | "manual",
) {
  // Existing V2 compaction hooks own automatic-compaction continuations; inject only when the
  // plugin-triggered manual compaction ended and no external synthetic continuation was seen.
  if (reason !== "manual" || episode.continuationAttempted || episode.externalSyntheticSeen) return
  episode.continuationAttempted = true
  if (!deps.isActive() || deps.signal.aborted) return
  try {
    await deps.ctx.session.synthetic({
      sessionID,
      text: CONTINUATION_TEXT,
      description: CONTINUATION_DESCRIPTION,
      metadata: {
        [CONTINUATION_METADATA_KEY]: {
          sessionID,
          episode: episode.id,
          recoveryErrorType: episode.errorType,
        },
      },
    })
    log(`${logTag} continuation admitted`, { sessionID, episode: episode.id })
  } catch (error) {
    log(`${logTag} continuation failed`, { sessionID, episode: episode.id, errorType: errorType(error) })
  }
}

async function handleExecutionFailed(deps: ContextWindowRecoveryObserver, sessionID: string, error: unknown) {
  const sessionState = deps.state.sessions.get(sessionID)
  if (!sessionState) return
  const parsed = parseSessionTokenLimitError(error)
  if (!parsed || sessionState.lastRequestKind !== "primary") {
    if (sessionState.compactionInFlight !== "plugin") resetRecoveryEpisode(sessionState)
    return
  }
  if (sessionState.episode) {
    if (sessionState.episode.compaction === "failed") resetRecoveryEpisode(sessionState)
    return
  }
  if (sessionState.compactionInFlight) {
    log(`${logTag} skipped: host compaction already in flight`, { sessionID, ...recoveryLogFields(parsed) })
    return
  }
  await deps.triggerCompaction(sessionID, "execution.failed", parsed, sessionState)
  if (isFailedRecoveryEpisode(sessionState)) resetRecoveryEpisode(sessionState)
}

export async function observeContextWindowRecovery(deps: ContextWindowRecoveryObserver): Promise<void> {
  const { ctx, state } = deps
  for await (const event of ctx.event.subscribe({
    types: [
      "session.compaction.started",
      "session.compaction.ended",
      "session.compaction.failed",
      "session.inbox.cancelled",
      "session.synthetic",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.deleted",
    ],
    signal: deps.signal,
  })) {
    if (!deps.isActive() || deps.signal.aborted) return
    if (!deps.matchesLocation(event.location)) continue
    try {
      const { sessionID } = event.data
      if (event.type === "session.deleted") {
        clearSessionState(state, sessionID)
        continue
      }
      if (event.type === "session.compaction.started") {
        const sessionState = getOrCreateSessionState(state, sessionID)
        if (sessionState.episode) {
          sessionState.episode.compaction = "in_flight"
          sessionState.compactionInFlight = "plugin"
        } else {
          sessionState.compactionInFlight = "host"
        }
        continue
      }
      if (event.type === "session.compaction.ended") {
        const sessionState = state.sessions.get(sessionID)
        if (!sessionState) continue
        const episode = sessionState.episode
        sessionState.compactionInFlight = undefined
        sessionState.episode = undefined
        if (episode) await continueAfterRecovery(deps, sessionID, episode, event.data.reason)
        continue
      }
      if (event.type === "session.compaction.failed") {
        const sessionState = state.sessions.get(sessionID)
        if (!sessionState) continue
        const episode = sessionState.episode
        resetRecoveryEpisode(sessionState)
        if (episode) {
          const type = event.data.error.type
          const interrupted = type === "aborted" || type === "compaction.interrupted"
          log(`${logTag} compaction ${interrupted ? "interrupted" : "failed"}`, {
            sessionID,
            reason: event.data.reason,
            errorType: type,
            recoveryErrorType: episode.errorType,
          })
        }
        continue
      }
      if (event.type === "session.inbox.cancelled") {
        const sessionState = state.sessions.get(sessionID)
        if (sessionState?.episode?.inboxID === event.data.inboxID) {
          resetRecoveryEpisode(sessionState)
          log(`${logTag} compaction inbox item cancelled`, { sessionID })
        }
        continue
      }
      if (event.type === "session.synthetic") {
        const sessionState = state.sessions.get(sessionID)
        if (!sessionState?.episode) continue
        const metadata = event.data.metadata
        if (metadata && typeof metadata === "object" && CONTINUATION_METADATA_KEY in metadata) continue
        sessionState.episode.externalSyntheticSeen = true
        continue
      }
      if (event.type === "session.execution.failed") {
        await handleExecutionFailed(deps, sessionID, event.data.error)
        continue
      }
      if (event.type === "session.execution.succeeded" || event.type === "session.execution.interrupted") {
        const sessionState = state.sessions.get(sessionID)
        if (sessionState) resetRecoveryEpisode(sessionState)
      }
    } catch (error) {
      if (deps.isActive()) log(`${logTag} event handling failed`, { type: event.type, errorType: errorType(error) })
    }
  }
}
