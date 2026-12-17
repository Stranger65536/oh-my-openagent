import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Goal, TokenUsageSnapshot } from "../hooks/goal/types"

export type GoalUsageTotals = {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

type ParsedSessionUsage = {
  readonly sessionID: string
  readonly totals: GoalUsageTotals
}

type GoalUsageDelta = {
  readonly usage: TokenUsageSnapshot
  readonly totals: GoalUsageTotals
}

const EMPTY_TOTALS: GoalUsageTotals = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }

function strictCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

function optionalCount(value: unknown): number {
  return strictCount(value) ?? 0
}

export function parseSessionUsage(data: unknown): ParsedSessionUsage | undefined {
  if (!isPlainRecord(data)) return undefined
  const sessionID = data.sessionID
  if (typeof sessionID !== "string" || sessionID.length === 0) return undefined
  const tokens = data.tokens
  if (!isPlainRecord(tokens)) return undefined
  const input = strictCount(tokens.input)
  const output = strictCount(tokens.output)
  if (input === undefined || output === undefined) return undefined
  const cache = isPlainRecord(tokens.cache) ? tokens.cache : undefined
  return {
    sessionID,
    totals: {
      input,
      output,
      reasoning: optionalCount(tokens.reasoning),
      cacheRead: optionalCount(cache?.read),
      cacheWrite: optionalCount(cache?.write),
    },
  }
}

function positiveDelta(current: number, previous: number): number {
  return Math.max(0, current - previous)
}

export function diffGoalUsage(
  previous: GoalUsageTotals | undefined,
  current: GoalUsageTotals,
): GoalUsageDelta | undefined {
  const prior = previous ?? EMPTY_TOTALS
  const input = positiveDelta(current.input, prior.input)
  const output = positiveDelta(current.output, prior.output)
  const reasoning = positiveDelta(current.reasoning, prior.reasoning)
  const cacheRead = positiveDelta(current.cacheRead, prior.cacheRead)
  const cacheWrite = positiveDelta(current.cacheWrite, prior.cacheWrite)
  if (input + output + reasoning + cacheRead + cacheWrite === 0) return undefined
  return {
    // V1 accountUsage accrues input + output only; reasoning, cache, and cost stay informational.
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens: input + output + reasoning + cacheRead + cacheWrite,
    },
    totals: {
      input: Math.max(prior.input, current.input),
      output: Math.max(prior.output, current.output),
      reasoning: Math.max(prior.reasoning, current.reasoning),
      cacheRead: Math.max(prior.cacheRead, current.cacheRead),
      cacheWrite: Math.max(prior.cacheWrite, current.cacheWrite),
    },
  }
}

export function elapsedSecondsSinceGoal(goal: Pick<Goal, "updatedAt" | "lastStartedAt">, nowSeconds: number): number {
  if (!Number.isFinite(nowSeconds)) return 0
  const baseline = Math.max(goal.updatedAt, goal.lastStartedAt ?? 0)
  return Math.max(0, Math.floor(nowSeconds) - Math.floor(baseline))
}
