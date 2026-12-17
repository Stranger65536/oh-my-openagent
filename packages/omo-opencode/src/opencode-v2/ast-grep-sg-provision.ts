import { join } from "node:path"
import {
  astGrepRuntimeDir,
  findSgBinarySync,
  provisionSgBinary,
  type SgProvisionOptions,
  type SgResolverOptions,
} from "@oh-my-opencode/utils"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import type { Plugin } from "@opencode/plugin"
import type { OhMyOpenCodeConfig } from "../config"
import { log } from "../shared/logger"

const HOOK_NAME = "ast-grep-sg-provision"
const provisionedTargets = new Set<string>()
const inFlightTargets = new Map<string, symbol>()

export interface AstGrepSgProvisionDeps {
  readonly arch?: string
  readonly findSgBinary: (options: SgResolverOptions) => string | null
  readonly homeDir: () => string
  readonly log: (message: string, data?: Record<string, unknown>) => void
  readonly platform?: NodeJS.Platform
  readonly provisionSgBinary: (options: SgProvisionOptions) => Promise<string>
  readonly schedule: (task: () => Promise<void>) => (() => void) | void
}

function defaultSchedule(task: () => Promise<void>): () => void {
  const timer = setTimeout(() => {
    void task()
  }, 0)
  timer.unref?.()
  return () => clearTimeout(timer)
}

const defaultDeps: AstGrepSgProvisionDeps = {
  findSgBinary: findSgBinarySync,
  homeDir: userHomeDir,
  log,
  provisionSgBinary,
  schedule: defaultSchedule,
}

export function clearAstGrepSgProvisionTargetsForTesting(): void {
  provisionedTargets.clear()
  inFlightTargets.clear()
}

async function runProvision(targetDir: string, deps: AstGrepSgProvisionDeps, signal: AbortSignal): Promise<boolean> {
  try {
    const binaryPath = await deps.provisionSgBinary({
      arch: deps.arch,
      platform: deps.platform,
      signal,
      targetDir,
    })
    if (signal.aborted) return false
    deps.log("[ast-grep-sg-provision] Provisioning finished", { binaryPath, targetDir })
    return true
  } catch (error) {
    if (signal.aborted) return false
    const message = error instanceof Error ? error.message : String(error)
    deps.log("[ast-grep-sg-provision] Provisioning failed", { error: message, targetDir })
    return false
  }
}

export async function registerAstGrepSgProvision(
  ctx: Pick<Plugin.Context, "location" | "event">,
  config: OhMyOpenCodeConfig | undefined,
  depsOverride: Partial<AstGrepSgProvisionDeps> = {},
): Promise<Plugin.Cleanup | undefined> {
  if (!config || config.disabled_hooks?.includes(HOOK_NAME) || ctx.location.workspaceID) return undefined

  const deps: AstGrepSgProvisionDeps = { ...defaultDeps, ...depsOverride }
  const platform = deps.platform ?? process.platform
  const targetDir = astGrepRuntimeDir(join(deps.homeDir(), ".omo"), platform, deps.arch ?? process.arch)

  const stop = new AbortController()
  const cancels = new Set<() => void>()
  const pendingTargets = new Set<string>()
  const ownerToken = Symbol("ast-grep-provision")
  let active = true
  let watching: Promise<void> | undefined

  const releaseTarget = (target: string) => {
    pendingTargets.delete(target)
    if (inFlightTargets.get(target) === ownerToken) inFlightTargets.delete(target)
  }

  const handleSessionCreated = () => {
    try {
      if (!active || provisionedTargets.has(targetDir) || inFlightTargets.has(targetDir)) return
      if (deps.findSgBinary({ runtimeDir: targetDir }) !== null) return
      inFlightTargets.set(targetDir, ownerToken)
      pendingTargets.add(targetDir)
      let cancel: (() => void) | void
      let taskStarted = false
      try {
        cancel = deps.schedule(async () => {
          taskStarted = true
          if (typeof cancel === "function") cancels.delete(cancel)
          if (!active || stop.signal.aborted) {
            releaseTarget(targetDir)
            return
          }
          const succeeded = await runProvision(targetDir, deps, stop.signal)
          releaseTarget(targetDir)
          if (succeeded && active && !stop.signal.aborted) provisionedTargets.add(targetDir)
        })
      } catch (error) {
        releaseTarget(targetDir)
        throw error
      }
      if (typeof cancel === "function" && !taskStarted) cancels.add(cancel)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      deps.log("[ast-grep-sg-provision] Event handler failed", { error: message })
    }
  }

  const observe = async (events: AsyncIterable<{ type: string }>): Promise<void> => {
    try {
      for await (const event of events) {
        if (!active || stop.signal.aborted) return
        if (event.type !== "session.created") continue
        handleSessionCreated()
      }
    } catch (error) {
      if (active && !stop.signal.aborted) {
        deps.log("[ast-grep-sg-provision] Event watcher stopped", { error: String(error) })
      }
    }
  }

  const cleanup = async () => {
    if (!active) return
    active = false
    stop.abort()
    for (const target of pendingTargets) {
      if (inFlightTargets.get(target) === ownerToken) inFlightTargets.delete(target)
    }
    pendingTargets.clear()
    for (const cancel of cancels) cancel()
    cancels.clear()
    await watching
  }

  try {
    const events = ctx.event.subscribe({ types: ["session.created"], signal: stop.signal })
    watching = observe(events)
    return cleanup
  } catch (error) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "OpenCode 2 ast-grep sg provision setup and cleanup failed")
    }
    throw error
  }
}
