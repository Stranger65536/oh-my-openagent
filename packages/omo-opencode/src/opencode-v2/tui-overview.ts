import type { Context } from "@opencode/plugin/tui/context"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { isSessionID } from "./tui-side-session"

const MAX_OVERVIEW_TEXT = 48
const MAX_NATIVE_JOBS = 3
const GOAL_SESSION_ID = /^[A-Za-z0-9_-]+$/

type TuiData = Context["data"]
type NativeJob = ReturnType<TuiData["job"]["list"]>[number]
type NativeSession = NonNullable<ReturnType<TuiData["session"]["get"]>>

export type GoalMirrorState =
  | { readonly kind: "none" }
  | { readonly kind: "unavailable" }
  | {
    readonly kind: "live"
    readonly goalsDone: number
    readonly goalsTotal: number
    readonly activeGoal: { readonly title: string; readonly status: string } | null
  }

export function readSessionGoals(
  directory: string,
  sessionID: string,
  localWorkspace = true,
): GoalMirrorState {
  if (!localWorkspace || !isSessionID(sessionID) || !GOAL_SESSION_ID.test(sessionID)) {
    return { kind: "unavailable" }
  }
  const path = join(directory, ".omo", "ulw-loop", sessionID, "goals.json")
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch (error) {
    if (!(error instanceof Error)) throw error
    const code = "code" in error ? error.code : undefined
    return code === "ENOENT" ? { kind: "none" } : { kind: "unavailable" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return { kind: "unavailable" }
  }
  return parseGoalMirror(parsed)
}

function parseGoalMirror(value: unknown): GoalMirrorState {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.goals)) {
    return { kind: "unavailable" }
  }
  if (value.activeGoalId !== undefined && typeof value.activeGoalId !== "string") {
    return { kind: "unavailable" }
  }
  const goals: Array<{ readonly id: string; readonly title: string; readonly status: string }> = []
  for (const goal of value.goals) {
    if (!isRecord(goal) || typeof goal.id !== "string" || typeof goal.title !== "string" ||
      typeof goal.status !== "string") {
      return { kind: "unavailable" }
    }
    goals.push({ id: goal.id, title: goal.title, status: goal.status })
  }
  if (goals.length === 0) {
    return { kind: "none" }
  }
  const activeGoalID = typeof value.activeGoalId === "string" ? value.activeGoalId : undefined
  const active = goals.find((goal) => goal.id === activeGoalID) ??
    goals.find((goal) => goal.status === "in_progress") ?? null
  return {
    kind: "live",
    goalsDone: goals.filter((goal) => goal.status === "complete").length,
    goalsTotal: goals.length,
    activeGoal: active ? { title: active.title, status: active.status } : null,
  }
}

export function buildOverviewLines(
  data: TuiData,
  directory: string,
  sessionID: string,
  localWorkspace = true,
): string[] {
  const session = data.session.get(sessionID)
  return [
    ...nativeSessionLines(data, sessionID, session),
    ...goalLines(readSessionGoals(directory, sessionID, localWorkspace)),
    ...nativeJobLines(data, sessionID, session),
  ]
}

function nativeSessionLines(data: TuiData, sessionID: string, session: NativeSession | undefined): string[] {
  if (!session) {
    return ["Native session: unavailable"]
  }
  const title = concise(session.title) || concise(session.id) || sessionID
  const outcome = session.outcome ? ` · ${concise(session.outcome)}` : ""
  const agent = concise(session.agent) || "default"
  const model = session.model
    ? concise(`${session.model.providerID}/${session.model.id}${session.model.variant ? ` (${session.model.variant})` : ""}`)
    : "default"
  const tokens = tokenTotal(session)
  return [
    `Native session: ${title} · ${concise(data.session.status(sessionID))}${outcome}`,
    `Native model: ${agent} · ${model}${tokens === undefined ? "" : ` · ${tokens} tokens`}`,
  ]
}

function tokenTotal(session: NativeSession): number | undefined {
  const tokens: unknown = session.tokens
  if (!isRecord(tokens)) return undefined
  const { input, output } = tokens
  if (typeof input !== "number" || !Number.isFinite(input) ||
    typeof output !== "number" || !Number.isFinite(output)) {
    return undefined
  }
  return input + output
}

function goalLines(state: GoalMirrorState): string[] {
  if (state.kind === "none") {
    return ["OmO goals: none"]
  }
  if (state.kind === "unavailable") {
    return ["OmO goals: unavailable"]
  }
  const lines = [`OmO goals: ${state.goalsDone}/${state.goalsTotal} complete`]
  if (state.activeGoal) {
    lines.push(`OmO goal: ${concise(state.activeGoal.title)} · ${statusLabel(state.activeGoal.status)}`)
  }
  return lines
}

function nativeJobLines(
  data: TuiData,
  sessionID: string,
  session: NativeSession | undefined,
): string[] {
  if (!session) {
    return ["Native running jobs: unavailable"]
  }
  let jobs: readonly NativeJob[]
  try {
    jobs = data.job.list(sessionID)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return ["Native running jobs: unavailable"]
  }
  const lines = [`Native running jobs: ${jobs.length}`]
  for (const job of jobs.slice(0, MAX_NATIVE_JOBS)) {
    lines.push(nativeJobLine(job))
  }
  if (jobs.length > MAX_NATIVE_JOBS) {
    lines.push(`Native jobs: +${jobs.length - MAX_NATIVE_JOBS} more`)
  }
  return lines
}

function nativeJobLine(job: NativeJob): string {
  let detail: string
  switch (job.kind) {
    case "subagent":
      detail = `${job.title || job.description || job.id} (${job.agent}${
        job.childSessionID ? ` · ${job.childSessionID}` : ""})`
      break
    case "shell":
      detail = job.title || job.command || job.id
      break
    case "image":
    case "video":
      detail = job.title || job.path || job.id
      break
    default:
      detail = job.title || job.id
      break
  }
  return `Native job: ${concise(job.kind)} ${concise(job.status)} · ${concise(detail)}`
}

function statusLabel(status: string): string {
  return concise(status.replaceAll("_", " ")) || "unknown"
}

function concise(value: string | undefined): string {
  if (!value) return ""
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return cleaned.length <= MAX_OVERVIEW_TEXT ? cleaned : `${cleaned.slice(0, MAX_OVERVIEW_TEXT - 3)}...`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
