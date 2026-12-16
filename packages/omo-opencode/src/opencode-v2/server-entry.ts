import * as Plugin from "@opencode/plugin/promise/plugin"

import { log } from "../shared/logger"
import { registerCompactionHooks } from "./compaction-hooks"
import { registerCommentChecker } from "./comment-checker"
import { registerJsonErrorRecovery } from "./json-error-recovery"
import { registerKeywordHooks } from "./keyword-hooks"
import { registerMcpDefaults } from "./mcp-defaults"
import { registerModelSelection } from "./model-selection"
import { readRosterConfig, registerAgents } from "./register-agents"
import { registerSearchCompatibility } from "./search-compatibility"
import { OPENCODE_V2_NOTICE_MESSAGE } from "./startup-notice"
import { registerToolOutputTruncation } from "./tool-output-truncation"
import { registerWriteExistingFileGuard } from "./write-existing-file-guard"

export const opencodeV2Server = Plugin.define({
  id: "oh-my-openagent",
  setup: async (context) => {
    if (context.options?.experimentalV2 !== true) {
      log("[opencode-v2] loaded without the V1 runtime", { notice: OPENCODE_V2_NOTICE_MESSAGE })
      return
    }

    const { config, valid } = readRosterConfig(context.location.directory)
    const hookConfig = valid ? config : undefined
    const cleanups: Plugin.Cleanup[] = [await registerAgents(context, config)]
    const cleanup = async () => {
      const results = await Promise.allSettled(cleanups.map(async (dispose) => dispose()))
      const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
      if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 preview cleanup failed")
    }
    try {
      cleanups.push(await registerModelSelection(context))
      const cleanupTruncation = await registerToolOutputTruncation(context, hookConfig)
      if (cleanupTruncation) cleanups.push(cleanupTruncation)
      const cleanupJsonErrorRecovery = await registerJsonErrorRecovery(context, hookConfig)
      if (cleanupJsonErrorRecovery) cleanups.push(cleanupJsonErrorRecovery)
      const cleanupWriteGuard = await registerWriteExistingFileGuard(context, hookConfig)
      if (cleanupWriteGuard) cleanups.push(cleanupWriteGuard)
      const cleanupCommentChecker = await registerCommentChecker(context, hookConfig)
      if (cleanupCommentChecker) cleanups.push(cleanupCommentChecker)
      const cleanupKeywordHooks = await registerKeywordHooks(context, hookConfig)
      if (cleanupKeywordHooks) cleanups.push(cleanupKeywordHooks)
      const cleanupCompactionHooks = await registerCompactionHooks(context, hookConfig)
      if (cleanupCompactionHooks) cleanups.push(cleanupCompactionHooks)
      const cleanupSearch = await registerSearchCompatibility(context, hookConfig)
      if (cleanupSearch) cleanups.push(cleanupSearch)
      const cleanupMcp = await registerMcpDefaults(context, hookConfig)
      if (cleanupMcp) cleanups.push(cleanupMcp)
      log(
        config
          ? "[opencode-v2] preview loaded; most OmO tools and workflow hooks are unavailable"
          : "[opencode-v2] roster preview waiting for a valid OmO config",
      )
      return cleanup
    } catch (error) {
      try {
        await cleanup()
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "OpenCode 2 preview setup and cleanup failed")
      }
      throw error
    }
  },
})
