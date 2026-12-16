import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"

const MAX_LABEL_LENGTH = 30
const QUESTION_TOOLS = new Set(["question", "askuserquestion", "ask_user_question"])

function truncateLabel(label: string): string {
  if (label.length <= MAX_LABEL_LENGTH) return label
  return label.substring(0, MAX_LABEL_LENGTH - 3) + "..."
}

function truncateQuestionLabels(input: Record<string, unknown>): Record<string, unknown> | undefined {
  const { questions } = input
  if (!Array.isArray(questions)) return undefined

  let changed = false
  const nextQuestions = questions.map((question) => {
    if (!isPlainRecord(question) || !Array.isArray(question.options)) return question
    let optionsChanged = false
    const nextOptions = question.options.map((option) => {
      if (!isPlainRecord(option) || typeof option.label !== "string") return option
      const label = truncateLabel(option.label)
      if (label === option.label) return option
      optionsChanged = true
      return { ...option, label }
    })
    if (!optionsChanged) return question
    changed = true
    return { ...question, options: nextOptions }
  })
  return changed ? { ...input, questions: nextQuestions } : undefined
}

export async function registerQuestionLabelTruncator(
  ctx: Pick<Plugin.Context, "tool">,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes("question-label-truncator")) return

  const registration = await ctx.tool.hook("execute.before", (event) => {
    if (!QUESTION_TOOLS.has(event.tool.toLowerCase())) return
    if (!isPlainRecord(event.input)) return
    const truncated = truncateQuestionLabels(event.input)
    if (truncated) event.input = truncated
  })
  return () => registration.dispose()
}
