import type { PluginInput } from "@opencode-ai/plugin"
import { HOOK_NAME, NON_INTERACTIVE_ENV } from "./constants"
import { bannedCommandWarning, detectBannedCommand } from "./policy"
import { log, buildEnvPrefix, replaceToolArgs } from "../../shared"
import type { ShellType } from "../../shared/shell-env"
import { openCodeShellTypeResolver } from "../../shared/opencode-shell"

export * from "./constants"
export * from "./types"

export interface NonInteractiveEnvHookDeps {
  readonly resolveShellType: () => ShellType
}

const defaultDeps: NonInteractiveEnvHookDeps = {
  resolveShellType: () => openCodeShellTypeResolver.resolveShellType(),
}

export function createNonInteractiveEnvHook(_ctx: PluginInput, deps: NonInteractiveEnvHookDeps = defaultDeps) {
  return {
    "tool.execute.before": async (
      input: { tool: string; sessionID: string; callID: string },
      output: { args: Record<string, unknown>; message?: string },
    ): Promise<void> => {
      if (input.tool.toLowerCase() !== "bash") {
        return
      }

      const command = output.args.command as string | undefined
      if (!command) {
        return
      }

      const bannedCmd = detectBannedCommand(command)
      if (bannedCmd) {
        output.message = bannedCommandWarning(bannedCmd)
      }

      // Only prepend env vars for git commands (editor blocking, pager, etc.)
      const isGitCommand = /\bgit\b/.test(command)
      if (!isGitCommand) {
        return
      }

      // NOTE: We intentionally removed the isNonInteractive() check here.
      // Even when OpenCode runs in a TTY, the agent cannot interact with
      // spawned bash processes. Git commands like `git rebase --continue`
      // would open editors (vim/nvim) that hang forever.
      // The env vars (GIT_EDITOR=:, EDITOR=:, etc.) must ALWAYS be injected
      // for git commands to prevent interactive prompts.

      const shellType = deps.resolveShellType()
      const envPrefix = buildEnvPrefix(NON_INTERACTIVE_ENV, shellType)

      // Check if the command already starts with the prefix to avoid stacking.
      // This maintains the non-interactive behavior and makes the operation idempotent.
      if (command.trim().startsWith(envPrefix.trim())) {
        return
      }

      replaceToolArgs(output, { command: `${envPrefix} ${command}` })

      log(`[${HOOK_NAME}] Prepended non-interactive env vars to git command`, {
        sessionID: input.sessionID,
        envPrefix,
      })
    },
  }
}
