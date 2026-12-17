export const ULW_EXECUTE_TEMPLATE_MARKER = "You are starting an Atlas work session."
export const CONTEXT_INFO_MARKER = "<!-- omo-ulw-execute-context -->"

const COMMAND_INSTRUCTION_OPEN = "<command-instruction>"
const COMMAND_INSTRUCTION_CLOSE = "</command-instruction>"
const SESSION_CONTEXT_OPEN = "<session-context>"
const SESSION_CONTEXT_CLOSE = "</session-context>"
const RUNTIME_PLACEHOLDER_PATTERN = /\$SESSION_ID|\$TIMESTAMP/g

interface TextRange {
  readonly start: number
  readonly end: number
}

export function isUlwExecutePrompt(text: string): boolean {
  return text.includes(SESSION_CONTEXT_OPEN) && text.includes(ULW_EXECUTE_TEMPLATE_MARKER)
}

function findFrameworkSessionContextRanges(text: string): readonly TextRange[] {
  const ranges: TextRange[] = []
  let searchFrom = 0

  while (searchFrom < text.length) {
    const markerIndex = text.indexOf(ULW_EXECUTE_TEMPLATE_MARKER, searchFrom)
    if (markerIndex < 0) break

    const instructionOpen = text.lastIndexOf(COMMAND_INSTRUCTION_OPEN, markerIndex)
    const instructionBodyStart = instructionOpen + COMMAND_INSTRUCTION_OPEN.length
    const instructionClose = text.indexOf(COMMAND_INSTRUCTION_CLOSE, markerIndex + ULW_EXECUTE_TEMPLATE_MARKER.length)
    if (
      instructionOpen < searchFrom ||
      instructionClose < 0 ||
      text.slice(instructionBodyStart, markerIndex).trim() !== ""
    ) {
      searchFrom = markerIndex + ULW_EXECUTE_TEMPLATE_MARKER.length
      continue
    }

    const instructionEnd = instructionClose + COMMAND_INSTRUCTION_CLOSE.length
    const contextOpen = text.indexOf(SESSION_CONTEXT_OPEN, instructionEnd)
    if (contextOpen < 0 || text.slice(instructionEnd, contextOpen).trim() !== "") {
      searchFrom = instructionEnd
      continue
    }

    const contextBodyStart = contextOpen + SESSION_CONTEXT_OPEN.length
    const contextClose = text.indexOf(SESSION_CONTEXT_CLOSE, contextBodyStart)
    if (contextClose < 0) {
      searchFrom = contextBodyStart
      continue
    }

    ranges.push({ start: contextBodyStart, end: contextClose })
    searchFrom = contextClose + SESSION_CONTEXT_CLOSE.length
  }

  return ranges
}

export function substituteSessionContextPlaceholders(text: string, sessionId: string, timestamp: string): string {
  const ranges = findFrameworkSessionContextRanges(text)
  if (ranges.length === 0) return text

  let cursor = 0
  let substituted = ""
  for (const range of ranges) {
    substituted += text.slice(cursor, range.start)
    substituted += text
      .slice(range.start, range.end)
      .replace(RUNTIME_PLACEHOLDER_PATTERN, (placeholder) => (placeholder === "$SESSION_ID" ? sessionId : timestamp))
    cursor = range.end
  }
  return substituted + text.slice(cursor)
}

export function appendUlwExecuteContext(text: string, contextInfo: string): string {
  if (text.includes(CONTEXT_INFO_MARKER)) return text
  return `${text}\n\n---\n${CONTEXT_INFO_MARKER}\n${contextInfo}`
}
