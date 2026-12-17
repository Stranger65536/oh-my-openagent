const SESSION_VALUE_PREFIX = "session:"
const NEW_VALUE_PREFIX = "new:"

export type SidePickerOption = {
  title: string
  value: string
  description: string
  category: string
  disabled?: boolean
}

export type SidePickerSelection = { type: "session"; sessionID: string } | { type: "new"; parentSessionID: string }

export type SidePickerSide = {
  id: string
  title: string | undefined
  description: string
}

function sessionValue(sessionID: string): string {
  return `${SESSION_VALUE_PREFIX}${sessionID}`
}

function sideSummary(title: string | undefined): string {
  const summary = (title ?? "")
    .replace(/^BTW\s*·\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
  return summary || "Untitled side"
}

export function parseSidePickerValue(value: string): SidePickerSelection | undefined {
  if (value.startsWith(SESSION_VALUE_PREFIX)) {
    const sessionID = value.slice(SESSION_VALUE_PREFIX.length)
    return sessionID ? { type: "session", sessionID } : undefined
  }
  if (value.startsWith(NEW_VALUE_PREFIX)) {
    const parentSessionID = value.slice(NEW_VALUE_PREFIX.length)
    return parentSessionID ? { type: "new", parentSessionID } : undefined
  }
  return undefined
}

export function buildSidePickerOptions(args: {
  parent: { id: string; title?: string }
  currentSessionID: string
  sides: readonly SidePickerSide[]
}): { options: SidePickerOption[]; current: string } {
  const mainTitle = args.parent.title?.replace(/\s+/g, " ").trim() || "Untitled conversation"
  const options: SidePickerOption[] = [
    {
      title: `Main · ${mainTitle}`,
      value: sessionValue(args.parent.id),
      description: args.parent.id,
      category: "Main conversation",
    },
    ...(args.sides.length === 0
      ? [
          {
            title: "No retained OmO side sessions yet",
            value: "empty",
            description: "Choose New side to start one",
            category: "Retained OmO side sessions",
            disabled: true,
          },
        ]
      : []),
    ...args.sides.map((side, index) => ({
      title: `OmO side #${index + 1} · ${sideSummary(side.title)}`,
      value: sessionValue(side.id),
      description: side.description,
      category: "Retained OmO side sessions",
    })),
    {
      title: "New OmO side",
      value: `${NEW_VALUE_PREFIX}${args.parent.id}`,
      description: "Start another retained side conversation",
      category: "Actions",
    },
  ]
  const current = options.some((option) => option.value === sessionValue(args.currentSessionID))
    ? sessionValue(args.currentSessionID)
    : sessionValue(args.parent.id)
  return { options, current }
}
