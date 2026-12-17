import { describe, expect, test } from "bun:test"
import {
  beginRecoveryAttempt,
  clearMonitorState,
  completeRecoveryAttempt,
  failRecoveryAttempt,
  getOrCreateMonitorState,
  MAX_RECOVERY_ATTEMPTS,
  MAX_TRACKED_MONITOR_SESSIONS,
  onCompactionEnded,
  onCompactionFailed,
  onCompactionStarted,
  onRecoveryInboxCancelled,
  POST_COMPACTION_MONITOR_COUNT,
  recordAssistantTurn,
  RECOVERY_COMPACTION_SUPPRESSION_MS,
  rememberMonitorContent,
  type MonitorSessionState,
} from "./preemptive-compaction-monitor-policy"

function armedState(): MonitorSessionState {
  const states = new Map<string, MonitorSessionState>()
  const state = getOrCreateMonitorState(states, "ses_policy")
  onCompactionEnded(state, 1_000)
  return state
}

describe("OpenCode 2 preemptive compaction monitor policy", () => {
  test("bounds tracked sessions at 256 and evicts the oldest entry", () => {
    // given
    const states = new Map<string, MonitorSessionState>()

    // when
    for (let index = 0; index < MAX_TRACKED_MONITOR_SESSIONS + 3; index += 1) {
      getOrCreateMonitorState(states, `ses_${index}`)
    }

    // then
    expect(states.size).toBe(MAX_TRACKED_MONITOR_SESSIONS)
    expect(states.has("ses_0")).toBe(false)
    expect(states.has("ses_1")).toBe(false)
    expect(states.has("ses_2")).toBe(false)
    expect(states.has(`ses_${MAX_TRACKED_MONITOR_SESSIONS + 2}`)).toBe(true)
  })

  test("refreshes a recently used session before evicting it", () => {
    // given
    const states = new Map<string, MonitorSessionState>()
    for (let index = 0; index < MAX_TRACKED_MONITOR_SESSIONS; index += 1) {
      getOrCreateMonitorState(states, `ses_${index}`)
    }

    // when
    getOrCreateMonitorState(states, "ses_0")
    getOrCreateMonitorState(states, "ses_256")

    // then
    expect(states.size).toBe(MAX_TRACKED_MONITOR_SESSIONS)
    expect(states.has("ses_0")).toBe(true)
    expect(states.has("ses_1")).toBe(false)
    clearMonitorState(states, "ses_0")
    expect(states.has("ses_0")).toBe(false)
  })

  test("arms the next five turns on completed compaction and resets streak", () => {
    // given
    const state = armedState()

    // when
    rememberMonitorContent(state, "msg_text")
    const reset = recordAssistantTurn(state, "msg_text")
    const noText = recordAssistantTurn(state, "msg_empty_1")

    // then
    expect(state.remaining).toBe(POST_COMPACTION_MONITOR_COUNT - 2)
    expect(reset).toBe("reset")
    expect(noText).toBe("no-text")
    expect(state.streak).toBe(1)
  })

  test("triggers at three consecutive no-text turns and stops tracking", () => {
    // given
    const state = armedState()

    // when
    expect(recordAssistantTurn(state, "msg_1")).toBe("no-text")
    expect(recordAssistantTurn(state, "msg_2")).toBe("no-text")
    expect(recordAssistantTurn(state, "msg_3")).toBe("threshold")

    // then
    expect(state.remaining).toBe(0)
    expect(recordAssistantTurn(state, "msg_4")).toBe("ignored")
  })

  test("tracks no more than five assistant turns after compaction", () => {
    // given
    const state = armedState()

    // when
    for (let index = 0; index < POST_COMPACTION_MONITOR_COUNT; index += 1) {
      rememberMonitorContent(state, `msg_${index}`)
      expect(recordAssistantTurn(state, `msg_${index}`)).toBe("reset")
    }

    // then
    expect(state.remaining).toBe(0)
    expect(recordAssistantTurn(state, "msg_6")).toBe("ignored")
  })

  test("suppresses a recovery compaction ended event matched by inbox id even after the window", () => {
    // given
    const state = armedState()
    expect(beginRecoveryAttempt(state, 2_000)).toEqual({ allowed: true, attempt: 1 })
    completeRecoveryAttempt(state, "msg_compaction_1")

    // when
    onCompactionStarted(state, "msg_compaction_1")
    const outcome = onCompactionEnded(state, 2_000 + RECOVERY_COMPACTION_SUPPRESSION_MS + 60_000)

    // then
    expect(outcome).toBe("suppressed")
    expect(state.remaining).toBe(0)
    expect(state.recoveryPending).toBeUndefined()
  })

  test("suppresses an uncorrelated recovery compaction ended event inside the suppression window", () => {
    // given
    const state = armedState()
    expect(beginRecoveryAttempt(state, 2_000)).toEqual({ allowed: true, attempt: 1 })

    // when
    const suppressed = onCompactionEnded(state, 2_000 + RECOVERY_COMPACTION_SUPPRESSION_MS - 1)

    // then
    expect(suppressed).toBe("suppressed")
    expect(state.remaining).toBe(0)
  })

  test("arms normally after the suppression window when no recovery start was observed", () => {
    // given
    const state = armedState()
    expect(beginRecoveryAttempt(state, 2_000)).toEqual({ allowed: true, attempt: 1 })

    // when
    const outcome = onCompactionEnded(state, 2_000 + RECOVERY_COMPACTION_SUPPRESSION_MS)

    // then
    expect(outcome).toBe("armed")
    expect(state.remaining).toBe(POST_COMPACTION_MONITOR_COUNT)
    expect(state.streak).toBe(0)
  })

  test("caps recovery attempts at three across compactions", () => {
    // given
    const state = armedState()

    // when / then
    for (let attempt = 1; attempt <= MAX_RECOVERY_ATTEMPTS; attempt += 1) {
      expect(beginRecoveryAttempt(state, attempt * 1_000)).toEqual({ allowed: true, attempt })
      expect(beginRecoveryAttempt(state, attempt * 1_000 + 1)).toEqual({ allowed: false, reason: "active" })
      failRecoveryAttempt(state)
      onCompactionEnded(state, attempt * 1_000 + 10_000)
    }
    expect(beginRecoveryAttempt(state, 50_000)).toEqual({ allowed: false, reason: "exhausted" })
    expect(state.recoveryAttempts).toBe(MAX_RECOVERY_ATTEMPTS)
  })

  test("clears pending recovery state on failed compaction and matching inbox cancellation", () => {
    // given
    const failed = armedState()
    beginRecoveryAttempt(failed, 2_000)
    onCompactionStarted(failed, "msg_recovery")

    // when
    const suppressed = onCompactionFailed(failed, 90_000)

    // then
    expect(suppressed).toBe(true)
    expect(failed.recoveryPending).toBeUndefined()
    expect(failed.remaining).toBe(0)

    // given
    const cancelled = armedState()
    beginRecoveryAttempt(cancelled, 2_000)
    completeRecoveryAttempt(cancelled, "msg_recovery")

    // when / then
    expect(onRecoveryInboxCancelled(cancelled, "msg_other")).toBe(false)
    expect(onRecoveryInboxCancelled(cancelled, "msg_recovery")).toBe(true)
    expect(cancelled.recoveryPending).toBeUndefined()
    expect(cancelled.remaining).toBe(0)
  })
})
