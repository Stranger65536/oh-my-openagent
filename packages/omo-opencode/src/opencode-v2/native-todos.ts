import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import { errorType } from "../shared/error-type"
import { extractNativeTodos, revertBoundaryFrom, visibleMessagesBeforeRevert } from "./native-todo-extract"
import {
  MAX_TODO_BLOCK_CHARS,
  MAX_TODO_ITEMS,
  type NativeTodo,
  type NativeTodoSnapshot,
  type TodoReadFailure,
} from "./native-todo-parse"
import { readStoredNativeTodoSnapshot } from "./native-todo-snapshots"

export { extractNativeTodos, revertBoundaryFrom, visibleMessagesBeforeRevert } from "./native-todo-extract"
export type { NativeTodo, NativeTodoSnapshot, NativeTodoStatus, TodoReadFailure } from "./native-todo-parse"

type TodoSession = Pick<Plugin.Context["session"], "context" | "get">
type TodoScan = { readonly found: boolean; readonly invalid: boolean }

function scanForLatestTodos(messages: readonly unknown[]): TodoScan {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!isPlainRecord(message) || message.type !== "assistant" || !Array.isArray(message.content)) continue
    const part = message.content.findLast(
      (item) =>
        isPlainRecord(item) &&
        item.type === "tool" &&
        item.name === "todowrite" &&
        isPlainRecord(item.state) &&
        item.state.status === "completed",
    )
    if (!isPlainRecord(part) || !isPlainRecord(part.state)) continue
    if (!isPlainRecord(part.state.input) || !Array.isArray(part.state.input.todos)) {
      return { found: true, invalid: true }
    }
    return { found: true, invalid: false }
  }
  return { found: false, invalid: false }
}

async function readNativeTodosWithInfo(
  session: TodoSession,
  sessionID: string,
  requestOptions: { signal?: AbortSignal } | undefined,
  messages: readonly unknown[],
  fallback: NativeTodoSnapshot | undefined,
  onFailure: TodoReadFailure,
): Promise<NativeTodo[] | undefined> {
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
  return extractNativeTodos(messages, revertBoundary, onFailure, fallback)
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
  const initial = scanForLatestTodos(messages)
  if (!initial.found) {
    if (initial.invalid) {
      onFailure("invalid-transcript")
      return
    }
    const fallback = await readStoredNativeTodoSnapshot(session, sessionID)
    if (fallback === undefined) return
    return readNativeTodosWithInfo(session, sessionID, requestOptions, messages, fallback, onFailure)
  }
  if (initial.invalid) {
    onFailure("invalid-todos")
    return
  }
  return readNativeTodosWithInfo(session, sessionID, requestOptions, messages, undefined, onFailure)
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
