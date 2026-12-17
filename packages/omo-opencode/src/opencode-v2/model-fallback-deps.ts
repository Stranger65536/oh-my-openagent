import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import type { FallbackPolicy } from "./model-fallback-policy"
import type { SessionFallbackState } from "./runtime-fallback-state"

export type ModelFallbackDeps = {
  readonly ctx: Plugin.Context
  readonly directory: string
  readonly readConfig: () => OhMyOpenCodeConfig | undefined
  readonly isActive: () => boolean
  readonly now: () => number
  readonly fallbackStates: Map<string, SessionFallbackState>
  readonly requestKinds: Map<string, "primary" | "other">
  readonly storeState: (sessionID: string, state: SessionFallbackState) => void
  readonly clearSession: (sessionID: string) => void
  readonly clearRequestKinds: (sessionID: string) => void
  readonly armFallbackTimeout: (sessionID: string, policy: FallbackPolicy) => void
  readonly cancelWatchdog: (sessionID: string, reason: string) => void
}
