import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"

export const MAX_TODO_ITEMS = 50
export const MAX_TODO_CHARS = 400
export const MAX_TODO_BLOCK_CHARS = 8000
const PRIORITY_PATTERN = /^[a-z][a-z_-]{0,19}$/i

export type NativeTodoStatus = "pending" | "in_progress" | "completed" | "cancelled"

export type NativeTodo = {
  readonly content: string
  readonly status: NativeTodoStatus
  readonly priority?: string
}

export type NativeTodoSnapshot = {
  readonly todos: readonly NativeTodo[]
  readonly messageID?: string
}

export type TodoReadFailure = (stage: string, errorType?: string) => void

function isTodoStatus(value: unknown): value is NativeTodoStatus {
  return value === "pending" || value === "in_progress" || value === "completed" || value === "cancelled"
}

export function normalizeTodos(raw: readonly unknown[]): NativeTodo[] | undefined {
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

export function parseStoredNativeTodoSnapshot(value: unknown): NativeTodoSnapshot | undefined {
  if (!isPlainRecord(value) || !Array.isArray(value.todos)) return undefined
  const todos = normalizeTodos(value.todos)
  if (!todos) return undefined
  const messageID = value.messageID
  if (messageID !== undefined && (typeof messageID !== "string" || messageID.length === 0)) return undefined
  return { todos, ...(messageID === undefined ? {} : { messageID }) }
}
