import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import { normalizeTodos, type NativeTodo, type NativeTodoSnapshot, type TodoReadFailure } from "./native-todo-parse"

type TodoScan = {
  readonly found: boolean
  readonly invalid: boolean
  readonly todos?: unknown[]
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

function findMessageIndex(messages: readonly unknown[], messageID: string): number {
  return messages.findIndex((message) => isPlainRecord(message) && message.id === messageID)
}

function snapshotTodos(
  messages: readonly unknown[],
  revertBoundary: string | undefined,
  fallback: NativeTodoSnapshot | undefined,
  onFailure: TodoReadFailure,
): NativeTodo[] | undefined {
  if (!fallback) return
  const copy = () => fallback.todos.map((todo) => ({ ...todo }))
  if (revertBoundary === undefined) return copy()
  const boundaryIndex = findMessageIndex(messages, revertBoundary)
  if (boundaryIndex < 0) {
    onFailure("revert-boundary")
    return
  }
  if (fallback.messageID === undefined) {
    onFailure("revert-boundary")
    return
  }
  const originIndex = findMessageIndex(messages, fallback.messageID)
  if (originIndex < 0) {
    onFailure("revert-boundary")
    return
  }
  if (originIndex >= boundaryIndex) return
  return copy()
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
  fallback?: NativeTodoSnapshot,
): NativeTodo[] | undefined {
  const initial = scanForLatestTodos(messages, undefined)
  if (!initial.found) {
    if (initial.invalid) {
      onFailure("invalid-transcript")
      return
    }
    return snapshotTodos(messages, revertBoundary, fallback, onFailure)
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
