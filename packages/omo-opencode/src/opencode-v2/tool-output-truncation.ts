import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { registerDynamicToolOutputTruncation, type ToolOutputTruncationContext } from "./dynamic-tool-output-truncation"

export type { ToolOutputTruncationContext }

export async function registerToolOutputTruncation(
  ctx: ToolOutputTruncationContext,
  config: OhMyOpenCodeConfig | undefined,
): Promise<Plugin.Cleanup | undefined> {
  return registerDynamicToolOutputTruncation(ctx, config)
}
