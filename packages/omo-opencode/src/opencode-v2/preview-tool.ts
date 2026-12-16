import {
  tool,
  type ToolContext as LegacyToolContext,
  type ToolDefinition,
  type ToolResult as LegacyToolResult,
} from "@opencode-ai/plugin/tool"
import type { Info, Result, ToolContext } from "@opencode/plugin/promise/tool"

export function createLegacyToolContext(
  directory: string,
  context: ToolContext,
  ask?: LegacyToolContext["ask"],
): LegacyToolContext {
  return {
    sessionID: context.sessionID,
    messageID: context.messageID,
    agent: context.agent,
    directory,
    worktree: directory,
    abort: context.signal,
    metadata: () => {},
    ask: ask ?? (async () => {}),
  } satisfies LegacyToolContext
}

export function toPreviewResult(result: LegacyToolResult): Result {
  if (typeof result === "string") return { content: result }
  return {
    content: result.output,
    ...(result.metadata === undefined ? {} : { metadata: result.metadata }),
  }
}

export function toPreviewTool(name: string, definition: ToolDefinition, directory: string): Info {
  return {
    name,
    description: definition.description,
    input: tool.schema.object(definition.args),
    options: { codemode: false },
    execute: async (args, context) => {
      const result = await definition.execute(args, createLegacyToolContext(directory, context))
      return toPreviewResult(result)
    },
  }
}
