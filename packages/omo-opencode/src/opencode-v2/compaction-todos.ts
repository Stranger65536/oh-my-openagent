import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"

const TODO_STATUSES = new Set(["pending", "in_progress", "completed", "cancelled"])
const MAX_TODO_ITEMS = 50
const MAX_TODO_CHARS = 400
const MAX_TODO_BLOCK_CHARS = 8000
const PRIORITY_PATTERN = /^[a-z][a-z_-]{0,19}$/i

type SessionID = Parameters<Plugin.Context["session"]["context"]>[0]["sessionID"]
type NativeTodo = {
  readonly content: string
  readonly status: string
  readonly priority?: string
}
type TodoReadFailure = (stage: string, errorType?: string) => void
type TodoScan = {
  readonly found: boolean
  readonly invalid: boolean
  readonly todos?: unknown[]
}

function failureType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

function isCompletedTodoPart(item: unknown): item is { readonly state: unknown } {
  return isPlainRecord(item) && item.type === "tool" && item.name === "todowrite" &&
    isPlainRecord(item.state) && item.state.status === "completed"
}

function scanForLatestTodos(messages: unknown[], revertBoundary: string | undefined): TodoScan {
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

function normalizeTodos(raw: unknown[]): NativeTodo[] | undefined {
  const normalized: NativeTodo[] = []
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.content !== "string" || typeof item.status !== "string" ||
        !TODO_STATUSES.has(item.status)) return undefined
    const content = escapeForDisplay(item.content).replace(/\s+/g, " ").trim()
    if (!content) return undefined
    const priority = typeof item.priority === "string" && PRIORITY_PATTERN.test(item.priority)
      ? item.priority
      : undefined
    normalized.push({
      content: content.length > MAX_TODO_CHARS ? `${content.slice(0, MAX_TODO_CHARS)}...` : content,
      status: item.status,
      ...(priority === undefined ? {} : { priority }),
    })
  }
  return normalized
}

function formatTodoBlock(todos: NativeTodo[]): string | undefined {
  const lines: string[] = []
  let totalChars = 0
  let omitted = todos.length
  for (const todo of todos) {
    if (lines.length >= MAX_TODO_ITEMS) break
    const priority = todo.priority === undefined ? "" : ` (priority: ${todo.priority})`
    const line = `- [${todo.status}]${priority} ${todo.content}`
    if (lines.length > 0 && totalChars + line.length > MAX_TODO_BLOCK_CHARS) break
    lines.push(line)
    totalChars += line.length + 1
    omitted--
  }
  if (lines.length === 0) return undefined
  if (omitted > 0) lines.push(`- (${omitted} more todos omitted)`)
  return `Preserve this native todo list in the summary with the same items and statuses:\n${lines.join("\n")}`
}

async function readNativeTodos(
  session: Pick<Plugin.Context["session"], "context" | "get">,
  sessionID: SessionID,
  onFailure: TodoReadFailure,
): Promise<NativeTodo[] | undefined> {
  let messages: unknown
  try {
    messages = await session.context({ sessionID })
  } catch (error) {
    onFailure("context-read", failureType(error))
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
    info = await session.get({ sessionID })
  } catch (error) {
    onFailure("session-read", failureType(error))
    return
  }
  if (!isPlainRecord(info)) {
    onFailure("invalid-session")
    return
  }
  const revertBoundary = isPlainRecord(info.revert) && typeof info.revert.messageID === "string"
    ? info.revert.messageID
    : undefined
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

export async function appendNativeTodoContext(
  session: Pick<Plugin.Context["session"], "context" | "get">,
  sessionID: SessionID,
  base: string,
  onFailure: TodoReadFailure,
): Promise<string> {
  const todos = await readNativeTodos(session, sessionID, onFailure)
  if (!todos || todos.length === 0) return base
  const block = formatTodoBlock(todos)
  return block === undefined ? base : `${base}\n\n${block}`
}
