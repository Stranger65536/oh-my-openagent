import * as Plugin from "@opencode/plugin/promise/plugin"
import { log } from "../shared/logger"
import { registerAgentUsageReminder } from "./agent-usage-reminder"
import { registerAstGrepSgProvision } from "./ast-grep-sg-provision"
import { registerAutoSlashCommand } from "./auto-slash-command"
import { registerBashToolGuards } from "./bash-tool-guards"
import { registerCategorySkillReminder } from "./category-skill-reminder"
import { registerClaudeCodeHooks } from "./claude-code-hooks"
import { registerCompactionHooks } from "./compaction-hooks"
import { registerCommentChecker } from "./comment-checker"
import { createContinuationStopState } from "./continuation-stop-state"
import { registerContextInjection } from "./context-injection"
import { registerContextWindowRecovery } from "./context-window-recovery"
import { registerContextWindowPruning } from "./context-window-pruning"
import { registerEditErrorRecovery } from "./edit-error-recovery"
import { registerFsyncSkipWarning } from "./fsync-skip-warning"
import { registerGoalContinuation } from "./goal-continuation"
import { registerGoalTools } from "./goal-tools"
import { registerGoalUsage } from "./goal-usage"
import { registerInteractiveBashSession } from "./interactive-bash-session"
import { registerInteractiveBashTool } from "./interactive-bash-tool"
import { registerJsonErrorRecovery } from "./json-error-recovery"
import { registerKeywordHooks } from "./keyword-hooks"
import { registerLookAtTool } from "./look-at-tool"
import { registerMaxToolsTrimming } from "./max-tools-trimming"
import { registerMcpDefaults } from "./mcp-defaults"
import { registerMessageHistoryValidation } from "./message-history"
import { registerModelFallback } from "./model-fallback"
import { registerModelFamilyGuards } from "./model-family-guards"
import { registerModelSelection } from "./model-selection"
import { registerMonitorTools } from "./monitor-tools"
import { registerNativeTodoSnapshots } from "./native-todo-snapshots"
import { registerNotepadWriteGuard } from "./notepad-write-guard"
import { registerPlanFormatValidator } from "./plan-format-validator"
import { registerPreemptiveCompaction } from "./preemptive-compaction"
import { registerPrometheusMdOnlyGuard } from "./prometheus-md-only"
import { registerQuestionLabelTruncator } from "./question-label-truncator"
import { registerReadImageResizer } from "./read-image-resizer"
import { pushCleanup } from "./register-cleanup"
import { readRosterConfig, registerAgents } from "./register-agents"
import { registerSearchCompatibility } from "./search-compatibility"
import { registerSessionNotification } from "./session-notification-register"
import { registerSessionTools } from "./session-tools"
import { registerSideParentContext } from "./side-parent-context"
import { registerSkillTool } from "./skill-tool"
import { OPENCODE_V2_NOTICE_MESSAGE } from "./startup-notice"
import { registerTaskReminder } from "./task-reminder"
import { registerTaskTools } from "./task-tools"
import { registerTeamInjectors } from "./team-injectors"
import { registerTeamLifecycle } from "./team-lifecycle"
import { registerTodoToolPolicy } from "./todo-tool-policy"
import { registerTeamTools } from "./team-tools"
import { registerThinkMode } from "./think-mode"
import { registerTodoContinuation } from "./todo-continuation"
import { registerToolOutputTruncation } from "./tool-output-truncation"
import { registerUlwExecute } from "./ulw-execute"
import { registerWebFetchRedirectGuard } from "./webfetch-redirect-guard"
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
    const prometheusMdOnlyGuardActive =
      hookConfig !== undefined &&
      !hookConfig.disabled_hooks?.includes("prometheus-md-only") &&
      !context.location.workspaceID
    const cleanups: Plugin.Cleanup[] = [await registerAgents(context, config, { prometheusMdOnlyGuardActive })]
    const cleanup = async () => {
      const results = await Promise.allSettled(cleanups.map(async (dispose) => dispose()))
      const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))
      if (errors.length > 0) throw new AggregateError(errors, "OpenCode 2 preview cleanup failed")
    }
    try {
      cleanups.push(await registerModelSelection(context))
      const cleanupModelFallback = await registerModelFallback(context, hookConfig)
      if (cleanupModelFallback) cleanups.push(cleanupModelFallback)
      const cleanupThinkMode = await registerThinkMode(context, hookConfig)
      if (cleanupThinkMode) cleanups.push(cleanupThinkMode)
      const cleanupModelFamilyGuards = await registerModelFamilyGuards(context, hookConfig)
      if (cleanupModelFamilyGuards) cleanups.push(cleanupModelFamilyGuards)
      const cleanupTruncation = await registerToolOutputTruncation(context, hookConfig)
      if (cleanupTruncation) cleanups.push(cleanupTruncation)
      const cleanupJsonErrorRecovery = await registerJsonErrorRecovery(context, hookConfig)
      if (cleanupJsonErrorRecovery) cleanups.push(cleanupJsonErrorRecovery)
      const cleanupWriteGuard = await registerWriteExistingFileGuard(context, hookConfig)
      if (cleanupWriteGuard) cleanups.push(cleanupWriteGuard)
      const cleanupBashToolGuards = await registerBashToolGuards(context, hookConfig)
      if (cleanupBashToolGuards) cleanups.push(cleanupBashToolGuards)
      const cleanupEditErrorRecovery = await registerEditErrorRecovery(context, hookConfig)
      if (cleanupEditErrorRecovery) cleanups.push(cleanupEditErrorRecovery)
      const cleanupWebFetchRedirectGuard = await registerWebFetchRedirectGuard(context, hookConfig)
      if (cleanupWebFetchRedirectGuard) cleanups.push(cleanupWebFetchRedirectGuard)
      const cleanupReadImageResizer = await registerReadImageResizer(context, hookConfig)
      if (cleanupReadImageResizer) cleanups.push(cleanupReadImageResizer)
      const cleanupQuestionLabelTruncator = await registerQuestionLabelTruncator(context, hookConfig)
      if (cleanupQuestionLabelTruncator) cleanups.push(cleanupQuestionLabelTruncator)
      const cleanupPrometheusGuard = await registerPrometheusMdOnlyGuard(context, hookConfig)
      if (cleanupPrometheusGuard) cleanups.push(cleanupPrometheusGuard)
      const cleanupNotepadWriteGuard = await registerNotepadWriteGuard(context, hookConfig)
      if (cleanupNotepadWriteGuard) cleanups.push(cleanupNotepadWriteGuard)
      const cleanupPlanFormatValidator = await registerPlanFormatValidator(context, hookConfig)
      if (cleanupPlanFormatValidator) cleanups.push(cleanupPlanFormatValidator)
      const cleanupCommentChecker = await registerCommentChecker(context, hookConfig)
      if (cleanupCommentChecker) cleanups.push(cleanupCommentChecker)
      const cleanupKeywordHooks = await registerKeywordHooks(context, hookConfig)
      if (cleanupKeywordHooks) cleanups.push(cleanupKeywordHooks)
      const cleanupTeamInjectors = await registerTeamInjectors(context, hookConfig)
      if (cleanupTeamInjectors) cleanups.push(cleanupTeamInjectors)
      const cleanupTeamLifecycle = await registerTeamLifecycle(context, hookConfig)
      if (cleanupTeamLifecycle) cleanups.push(cleanupTeamLifecycle)
      const cleanupCompactionHooks = await registerCompactionHooks(context, hookConfig)
      if (cleanupCompactionHooks) cleanups.push(cleanupCompactionHooks)
      const cleanupPreemptiveCompaction = await registerPreemptiveCompaction(context, hookConfig)
      if (cleanupPreemptiveCompaction) cleanups.push(cleanupPreemptiveCompaction)
      const cleanupContextWindowRecovery = await registerContextWindowRecovery(context, hookConfig)
      if (cleanupContextWindowRecovery) cleanups.push(cleanupContextWindowRecovery)
      pushCleanup(cleanups, await registerContextInjection(context, hookConfig))
      pushCleanup(cleanups, await registerClaudeCodeHooks(context, hookConfig))
      const cleanupSideParentContext = await registerSideParentContext(context, hookConfig)
      if (cleanupSideParentContext) cleanups.push(cleanupSideParentContext)
      const cleanupMessageHistory = await registerMessageHistoryValidation(context, hookConfig)
      if (cleanupMessageHistory) cleanups.push(cleanupMessageHistory)
      const cleanupContextWindowPruning = await registerContextWindowPruning(context, hookConfig)
      if (cleanupContextWindowPruning) cleanups.push(cleanupContextWindowPruning)
      const cleanupSearch = await registerSearchCompatibility(context, hookConfig)
      if (cleanupSearch) cleanups.push(cleanupSearch)
      const cleanupMonitorTools = await registerMonitorTools(context, hookConfig)
      if (cleanupMonitorTools) cleanups.push(cleanupMonitorTools)
      const cleanupMcp = await registerMcpDefaults(context, hookConfig)
      if (cleanupMcp) cleanups.push(cleanupMcp)
      const cleanupGoalTools = await registerGoalTools(context, hookConfig)
      if (cleanupGoalTools) cleanups.push(cleanupGoalTools)
      const cleanupGoalContinuation = await registerGoalContinuation(context, hookConfig)
      if (cleanupGoalContinuation) cleanups.push(cleanupGoalContinuation)
      const cleanupGoalUsage = await registerGoalUsage(context, hookConfig)
      if (cleanupGoalUsage) cleanups.push(cleanupGoalUsage)
      const cleanupAgentUsageReminder = await registerAgentUsageReminder(context, hookConfig)
      if (cleanupAgentUsageReminder) cleanups.push(cleanupAgentUsageReminder)
      const cleanupTaskReminder = await registerTaskReminder(context, hookConfig)
      if (cleanupTaskReminder) cleanups.push(cleanupTaskReminder)
      const cleanupCategorySkillReminder = await registerCategorySkillReminder(context, hookConfig)
      if (cleanupCategorySkillReminder) cleanups.push(cleanupCategorySkillReminder)
      const cleanupInteractiveBashTool = await registerInteractiveBashTool(context, hookConfig)
      if (cleanupInteractiveBashTool) cleanups.push(cleanupInteractiveBashTool)
      const cleanupInteractiveBashSession = await registerInteractiveBashSession(context, hookConfig)
      if (cleanupInteractiveBashSession) cleanups.push(cleanupInteractiveBashSession)
      const cleanupTaskTools = await registerTaskTools(context, hookConfig)
      if (cleanupTaskTools) cleanups.push(cleanupTaskTools)
      const cleanupTodoToolPolicy = await registerTodoToolPolicy(context, hookConfig)
      if (cleanupTodoToolPolicy) cleanups.push(cleanupTodoToolPolicy)
      pushCleanup(cleanups, await registerNativeTodoSnapshots(context, hookConfig))
      const cleanupTeamTools = await registerTeamTools(context, hookConfig)
      if (cleanupTeamTools) cleanups.push(cleanupTeamTools)
      const cleanupSessionTools = await registerSessionTools(context, hookConfig)
      if (cleanupSessionTools) cleanups.push(cleanupSessionTools)
      const cleanupSessionNotification = await registerSessionNotification(context, hookConfig)
      if (cleanupSessionNotification) cleanups.push(cleanupSessionNotification)
      const cleanupLookAt = await registerLookAtTool(context, hookConfig)
      if (cleanupLookAt) cleanups.push(cleanupLookAt)
      const continuationStopState = createContinuationStopState()
      const cleanupTodoContinuation = await registerTodoContinuation(context, hookConfig, continuationStopState)
      if (cleanupTodoContinuation) cleanups.push(cleanupTodoContinuation)
      const cleanupAutoSlashCommand = await registerAutoSlashCommand(context, hookConfig)
      if (cleanupAutoSlashCommand) cleanups.push(cleanupAutoSlashCommand)
      const cleanupUlwExecute = await registerUlwExecute(context, hookConfig, {
        onWorkPrompt: (sessionID) => {
          continuationStopState.clear(sessionID)
        },
      })
      if (cleanupUlwExecute) cleanups.push(cleanupUlwExecute)
      const cleanupAstGrepSgProvision = await registerAstGrepSgProvision(context, hookConfig)
      if (cleanupAstGrepSgProvision) cleanups.push(cleanupAstGrepSgProvision)
      const cleanupFsyncSkipWarning = await registerFsyncSkipWarning(context, hookConfig)
      if (cleanupFsyncSkipWarning) cleanups.push(cleanupFsyncSkipWarning)
      const cleanupSkillTool = await registerSkillTool(context, hookConfig)
      if (cleanupSkillTool) cleanups.push(cleanupSkillTool)
      const cleanupMaxTools = await registerMaxToolsTrimming(context, hookConfig)
      if (cleanupMaxTools) cleanups.push(cleanupMaxTools)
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
