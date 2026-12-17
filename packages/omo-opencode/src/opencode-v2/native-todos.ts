import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import { errorType } from "../shared/error-type"

const MAX_TODO_ITEMS = 50
const MAX_TODO_CHARS = 400
const MAX_TODO_BLOCK_CHARS = 8000
const PRIORITY_PATTERN = /^[a-z][a-z_-]{0,19}$/i

export type NativeTodoStatus = "pending" | "in_progress" | "completed" | "cancelled"

export type NativeTodo = {
  readonly content: string
  readonly status: NativeTodoStatus
  readonly priority?: string
}

export type TodoReadFailure = (stage: string, errorType?: string) => void

type TodoSession = Pick<Plugin.Context["session"], "context" | "get">
type TodoScan = {
  readonly found: boolean
  readonly invalid: boolean
  readonly todos?: unknown[]
}

function isTodoStatus(value: unknown): value is NativeTodoStatus {
  return value === "pending" || value === "in_progress" || value === "completed" || value === "cancelled"
}

function isCompletedTodoPart(item: unknown): item is { readonly state: unknown } {
  return (
    isPlainRecord(item) &&
    item.type === "tool" &&
    item.name === "todowrite" &&
    isPlainRecord(item.state) &&
    item.state.status === "completed"
  )
}

function scanForLatestTodos(messages: readonly unknown[], revertBoundary: string | undefined): TodoScan {
  let skipping = revertBoundary !== undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (skipping) {
      if (isPlainRecord(message) && message.id === revertBoundary) skipping = false
      continue
    }
    if (!isPlainRecord(message) || message.type !== "assistant" || !Array.isArray(message.content)) continue
    const part = message.content.findLast(isCompletedTodoPart)
    if (part === undefined) continue
    if (!isPlainRecord(part.state) || !isPlainRecord(part.state.input) || !Array.isArray(part.state.input.todos)) {
      return { found: true, invalid: true }
    }
    return { found: true, invalid: false, todos: part.state.input.todos }
  }
  if (skipping) return { found: false, invalid: true }
  return { found: false, invalid: false }
}

function normalizeTodos(raw: readonly unknown[]): NativeTodo[] | undefined {
  const normalized: NativeTodo[] = []
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.content !== "string" || !isTodoStatus(item.status)) return undefined
    const content = escapeForDisplay(item.content).replace(/\s+/g, " ").trim()
    if (!content) return undefined
    const priority =
      typeof item.priority === "string" && PRIORITY_PATTERN.test(item.priority) ? item.priority : undefined
    normalized.push({
      content: content.length > MAX_TODO_CHARS ? `${content.slice(0, MAX_TODO_CHARS)}...` : content,
      status: item.status,
      ...(priority === undefined ? {} : { priority }),
    })
  }
  return normalized
}

export function revertBoundaryFrom(session: unknown): string | undefined {
  if (!isPlainRecord(session) || !isPlainRecord(session.revert) || typeof session.revert.messageID !== "string") {
    return undefined
  }
  return session.revert.messageID
}

export function visibleMessagesBeforeRevert<T extends { readonly id: unknown }>(
  messages: readonly T[],
  revertBoundary: string | undefined,
): readonly T[] | undefined {
  if (revertBoundary === undefined) return messages
  const boundaryIndex = messages.findIndex((message) => message.id === revertBoundary)
  return boundaryIndex < 0 ? undefined : messages.slice(0, boundaryIndex)
}

export function extractNativeTodos(
  messages: readonly unknown[],
  revertBoundary: string | undefined,
  onFailure: TodoReadFailure,
): NativeTodo[] | undefined {
  const initial = scanForLatestTodos(messages, undefined)
  if (!initial.found) {
    if (initial.invalid) onFailure("invalid-transcript")
    return
  }
  if (initial.invalid || !initial.todos) {
    onFailure("invalid-todos")
    return
  }
  const scan = revertBoundary === undefined ? initial : scanForLatestTodos(messages, revertBoundary)
  if (!scan.found) {
    if (scan.invalid) onFailure("revert-boundary")
    return
  }
  if (scan.invalid || !scan.todos) {
    onFailure("invalid-todos")
    return
  }
  const todos = normalizeTodos(scan.todos)
  if (!todos) {
    onFailure("invalid-todos")
    return
  }
  return todos
}

export async function readNativeTodos(
  session: TodoSession,
  sessionID: string,
  onFailure: TodoReadFailure,
  options: { signal?: AbortSignal } = {},
): Promise<NativeTodo[] | undefined> {
  const requestOptions = options.signal ? { signal: options.signal } : undefined
  let messages: unknown
  try {
    messages = await session.context({ sessionID }, requestOptions)
  } catch (error) {
    onFailure("context-read", errorType(error))
    return
  }
  if (!Array.isArray(messages)) {
    onFailure("invalid-transcript")
    return
  }
  const initial = scanForLatestTodos(messages, undefined)
  if (!initial.found) {
    if (initial.invalid) onFailure("invalid-transcript")
    return
  }
  if (initial.invalid || !initial.todos) {
    onFailure("invalid-todos")
    return
  }
  let info: unknown
  try {
    info = await session.get({ sessionID }, requestOptions)
  } catch (error) {
    onFailure("session-read", errorType(error))
    return
  }
  if (!isPlainRecord(info)) {
    onFailure("invalid-session")
    return
  }
  const revertBoundary =
    isPlainRecord(info.revert) && typeof info.revert.messageID === "string" ? info.revert.messageID : undefined
  return extractNativeTodos(messages, revertBoundary, onFailure)
}

export function formatTodoLines(
  todos: readonly NativeTodo[],
  options: { includePriority: boolean },
): { lines: string[]; omitted: number } {
  const lines: string[] = []
  let totalChars = 0
  let omitted = todos.length
  for (const todo of todos) {
    if (lines.length >= MAX_TODO_ITEMS) break
    const priority = options.includePriority && todo.priority !== undefined ? ` (priority: ${todo.priority})` : ""
    const line = `- [${todo.status}]${priority} ${todo.content}`
    if (lines.length > 0 && totalChars + line.length > MAX_TODO_BLOCK_CHARS) break
    lines.push(line)
    totalChars += line.length + 1
    omitted--
  }
  return { lines, omitted }
}
