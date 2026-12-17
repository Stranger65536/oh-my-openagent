import { SHELL_COMMAND_PATTERNS } from "./constants"

const BANNED_COMMANDS = SHELL_COMMAND_PATTERNS.banned
  .filter((command) => !command.includes("("))
  .map((command) => [command, new RegExp(`\\b${command}\\b`)] as const)

export function detectBannedCommand(command: string): string | undefined {
  for (const [name, pattern] of BANNED_COMMANDS) {
    if (pattern.test(command)) return name
  }
  return undefined
}

export function bannedCommandWarning(command: string): string {
  return `Warning: '${command}' is an interactive command that may hang in non-interactive environments.`
}
