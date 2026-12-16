import type { Plugin } from "@opencode/plugin"
import { formatTodoLines, readNativeTodos, type TodoReadFailure } from "./native-todos"

export async function appendNativeTodoContext(
  session: Pick<Plugin.Context["session"], "context" | "get">,
  sessionID: string,
  base: string,
  onFailure: TodoReadFailure,
): Promise<string> {
  const todos = await readNativeTodos(session, sessionID, onFailure)
  if (!todos || todos.length === 0) return base
  const { lines, omitted } = formatTodoLines(todos, { includePriority: true })
  if (lines.length === 0) return base
  if (omitted > 0) lines.push(`- (${omitted} more todos omitted)`)
  return `${base}\n\nPreserve this native todo list in the summary with the same items and statuses:\n${lines.join("\n")}`
}
