import type { Plugin } from "@opencode/plugin"

export function pushCleanup(cleanups: Plugin.Cleanup[], cleanup: Plugin.Cleanup | undefined): void {
  if (cleanup) cleanups.push(cleanup)
}
