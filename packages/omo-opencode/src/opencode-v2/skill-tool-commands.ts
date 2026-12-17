import type { OhMyOpenCodeConfig } from "../config"
import { discoverCommandsSync } from "../tools/slashcommand/command-discovery"
import { formatLoadedCommand } from "../tools/slashcommand/command-output-formatter"
import type { CommandInfo } from "../tools/slashcommand/types"

export function discoverSkillToolCommands(directory: string, config: OhMyOpenCodeConfig): CommandInfo[] {
  const commands = discoverCommandsSync(directory, {
    pluginsEnabled: config.claude_code?.plugins ?? true,
    enabledPluginsOverride: config.claude_code?.plugins_override,
  })
  const disabled = new Set((config.disabled_commands ?? []).map((name) => name.toLowerCase()))
  if (disabled.size === 0) return commands
  return commands.filter((command) => command.scope !== "builtin" || !disabled.has(command.name.toLowerCase()))
}

export async function executeSkillToolCommand(command: CommandInfo, userMessage?: string): Promise<string> {
  return formatLoadedCommand(command, userMessage)
}
