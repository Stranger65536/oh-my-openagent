import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import type { ParsedTokenLimitError } from "../hooks/anthropic-context-window-limit-recovery/types"
import { errorType } from "../shared/error-type"
import { log } from "../shared/logger"
import { observeContextWindowRecovery } from "./context-window-recovery-observer"
import {
  allowRecoveryAttempt,
  createRecoveryContext,
  getOrCreateSessionState,
  getRequestKind,
  parseSessionTokenLimitError,
  recoveryLogFields,
  rememberRequestKind,
  requestKey,
  shouldRegisterContextWindowRecovery,
  type RecoveryContext,
  type RecoveryEpisode,
  type SessionRecoveryState,
} from "./context-window-recovery-policy"

const logTag = "[opencode-v2] context window recovery"

export async function registerContextWindowRecovery(
  ctx: Plugin.Context,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!shouldRegisterContextWindowRecovery(config, ctx.location.workspaceID)) return undefined
  const { directory, workspaceID } = ctx.location
  const state: RecoveryContext = createRecoveryContext()
  const stop = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  let active = true
  let disposed = false
  let watching: Promise<void> | undefined

  const matchesLocation = (location: { directory: string; workspaceID?: string } | undefined) =>
    !location || (location.directory === directory && location.workspaceID === workspaceID)

  const ensureObserving = () => {
    if (watching || disposed || !active) return
    watching = observeContextWindowRecovery({
      ctx,
      state,
      signal: stop.signal,
      isActive: () => active && !stop.signal.aborted,
      matchesLocation,
      triggerCompaction,
    })
      .catch((error: unknown) => {
        if (active) log(`${logTag} observer failed`, { errorType: errorType(error) })
      })
      .then(() => undefined)
  }

  // shortcut: public V2 APIs cannot truncate persisted tool output or rewrite persisted empty/placeholder
  // messages. Request-time aggressive pruning and empty-content repair live in context-window-pruning.ts;
  // V1 persisted tool-result truncation and empty-content persistence recovery stay omitted from this slice.
  async function triggerCompaction(
    sessionID: string,
    source: string,
    parsed: ParsedTokenLimitError,
    sessionState: SessionRecoveryState,
  ): Promise<void> {
    if (!active || stop.signal.aborted) return
    if (sessionState.episode || sessionState.compactionInFlight) {
      log(`${logTag} skipped: recovery compaction already active`, {
        sessionID,
        source,
        ...recoveryLogFields(parsed),
        inFlight: sessionState.compactionInFlight,
      })
      return
    }
    if (!allowRecoveryAttempt(sessionState, Date.now())) {
      log(`${logTag} skipped: recovery attempt limit reached`, { sessionID, source, ...recoveryLogFields(parsed) })
      return
    }
    const episode: RecoveryEpisode = {
      id: state.nextEpisodeID++,
      ...recoveryLogFields(parsed),
      compaction: "requested",
      continuationAttempted: false,
      externalSyntheticSeen: false,
    }
    sessionState.episode = episode
    sessionState.compactionInFlight = "plugin"
    try {
      // shortcut: public ctx.session.compact only enqueues a compaction inbox item and cannot
      // override the summarize model or show a V2 toast.
      const inbox = await ctx.session.compact({ sessionID })
      if (!active || stop.signal.aborted || sessionState.episode !== episode) return
      episode.compaction = "in_flight"
      episode.inboxID = inbox?.id
      log(`${logTag} triggered`, { sessionID, source, ...recoveryLogFields(parsed), inboxID: inbox?.id })
    } catch (error) {
      episode.compaction = "failed"
      sessionState.compactionInFlight = undefined
      if (active) {
        log(`${logTag} compaction admission failed`, {
          sessionID,
          source,
          ...recoveryLogFields(parsed),
          errorType: errorType(error),
        })
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    active = false
    stop.abort()
    state.sessions.clear()
    state.requestKinds.clear()
    const pending = registrations.splice(0)
    const results = await Promise.allSettled([watching, ...pending.map(async (registration) => registration.dispose())])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 context window recovery cleanup failed")
  }

  try {
    registrations.push(
      await ctx.session.hook("model.request", (event) => {
        if (!active || stop.signal.aborted) return
        ensureObserving()
        // Title/generate requests can overlap a primary execution; never let them mask primary state.
        if (event.kind === "title" || event.kind === "generate") return
        const key = requestKey(event.sessionID, event.model.providerID, event.model.id)
        const sessionState = getOrCreateSessionState(state, event.sessionID)
        if (event.kind === "primary") {
          rememberRequestKind(state, key, "primary")
          sessionState.lastRequestKind = "primary"
          return
        }
        if (getRequestKind(state, key) !== "primary") rememberRequestKind(state, key, "other")
        sessionState.lastRequestKind = "other"
      }),
    )
    registrations.push(
      await ctx.session.hook("retry", async (event) => {
        if (!active || stop.signal.aborted) return
        try {
          const kind = getRequestKind(state, requestKey(event.sessionID, event.model.providerID, event.model.id))
          if (kind !== "primary") return
          const parsed = parseSessionTokenLimitError(event.error)
          if (!parsed) return
          if (event.decision.retry) {
            // Retrying an unchanged oversized prompt cannot succeed; suppress host retry spin.
            event.decision = { retry: false }
            log(`${logTag} suppressed retry`, {
              sessionID: event.sessionID,
              attempt: event.attempt,
              ...recoveryLogFields(parsed),
            })
          }
          const sessionState = getOrCreateSessionState(state, event.sessionID)
          await triggerCompaction(event.sessionID, "retry", parsed, sessionState)
        } catch (error) {
          if (active) {
            log(`${logTag} retry handling failed`, { sessionID: event.sessionID, errorType: errorType(error) })
          }
        }
      }),
    )
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 context window recovery setup and cleanup failed")
    }
    throw error
  }
}
