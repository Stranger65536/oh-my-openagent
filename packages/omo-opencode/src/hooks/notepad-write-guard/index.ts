import type { Hooks } from "@opencode-ai/plugin"
import { isNotepadPath, resolveNotepadWritePath } from "./notepad-path"

export function createNotepadWriteGuardHook(): Hooks {
  return {
    "tool.execute.before": async (input: { tool?: string }, _output: unknown): Promise<void> => {
      if (input.tool?.toLowerCase() !== "write") return

      const outputRecord = _output as { args?: unknown } | undefined
      const filePath = resolveNotepadWritePath(outputRecord?.args)
      if (!filePath) return

      if (isNotepadPath(filePath)) {
        throw new Error(
          `Refused: Write to ${filePath} is blocked because notepad files are append-only and Write would destroy history. Report the original Edit failure to the user and ask for guidance instead.`,
        )
      }
    },
  }
}
