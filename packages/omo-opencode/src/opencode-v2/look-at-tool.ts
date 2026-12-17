import type { Plugin } from "@opencode/plugin"
import type { Info } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import type { OhMyOpenCodeConfig } from "../config"
import { log } from "../shared/logger"
import { MULTIMODAL_LOOKER_AGENT, LOOK_AT_DESCRIPTION } from "../tools/look-at/constants"
import { normalizeArgs, validateArgs, type LookAtArgsWithAlias } from "../tools/look-at/look-at-arguments"
import { prepareLookAtInput } from "../tools/look-at/look-at-input-preparer"
import { getMissingLookAtFilePath } from "../tools/look-at/missing-file-error"
import { runLookAtSession, type LookAtSessionOptions } from "./look-at-session"

const lookAtInput = z.object({
  file_path: z.string().optional().describe("Absolute path to the file to analyze"),
  file_paths: z.array(z.string()).optional().describe("Absolute paths to the files to analyze"),
  image_data: z.string().optional().describe("Base64 encoded image data (for clipboard/pasted images)"),
  image_data_list: z
    .array(z.string())
    .optional()
    .describe("Base64 encoded image data entries (for multiple clipboard/pasted images)"),
  goal: z.string().describe("What specific information to extract from the file"),
})

type LookAtToolContext = Pick<Plugin.Context, "location" | "session" | "tool" | "agent" | "model">

function isLookAtEnabled(config: OhMyOpenCodeConfig | undefined): config is OhMyOpenCodeConfig {
  if (!config) return false
  if (config.disabled_tools?.includes("look_at")) return false
  return !(config.disabled_agents ?? []).some((agent) => agent.toLowerCase() === MULTIMODAL_LOOKER_AGENT)
}

function buildLookAtTool(ctx: LookAtToolContext, config: OhMyOpenCodeConfig, options?: LookAtSessionOptions): Info {
  return {
    name: "look_at",
    description: LOOK_AT_DESCRIPTION,
    input: lookAtInput,
    options: { codemode: false },
    async execute(rawArgs, toolContext) {
      const args = normalizeArgs(rawArgs as LookAtArgsWithAlias)
      const validationError = validateArgs(args)
      if (validationError) {
        log(`[look_at] Validation failed: ${validationError}`)
        return { content: validationError }
      }

      const preparedInputResult = prepareLookAtInput(args)
      if (!preparedInputResult.ok) return { content: preparedInputResult.error }

      const preparedInput = preparedInputResult.value
      const { sourceDescription } = preparedInput
      log(`[look_at] Analyzing ${sourceDescription}, goal: ${args.goal}`)
      try {
        const content = await runLookAtSession({
          ctx,
          config,
          toolContext,
          goal: args.goal,
          inputParts: preparedInput.inputParts,
          options,
        })
        return { content }
      } catch (error) {
        const missingFilePath = getMissingLookAtFilePath(error, args)
        if (missingFilePath) {
          log(`[look_at] Missing file while analyzing ${sourceDescription}:`, error)
          return { content: `Error: File not found: ${missingFilePath}` }
        }
        const errorMessage = error instanceof Error ? error.message : String(error)
        log(`[look_at] Unexpected error analyzing ${sourceDescription}:`, error)
        return { content: `Error: Failed to analyze ${sourceDescription}: ${errorMessage}` }
      } finally {
        preparedInput.cleanup()
      }
    },
  }
}

export async function registerLookAtTool(
  ctx: LookAtToolContext,
  config: OhMyOpenCodeConfig | undefined,
  options?: LookAtSessionOptions,
): Promise<Plugin.Cleanup | undefined> {
  if (!isLookAtEnabled(config) || ctx.location.workspaceID) return undefined
  const tool = buildLookAtTool(ctx, config, options)
  let active = true
  const registration = await ctx.tool.transform((editor) => {
    editor.add(tool)
  })
  return async () => {
    if (!active) return
    active = false
    const results = await Promise.allSettled([Promise.resolve().then(() => registration.dispose())])
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
    if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 look_at cleanup failed")
  }
}
