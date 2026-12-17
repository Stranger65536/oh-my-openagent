import { realpathSync } from "node:fs"
import { basename, resolve } from "node:path"
import { resolveAgentSessionsDirectory } from "@oh-my-opencode/omo-senpi/agent-home"
import { resolveHomeDir } from "@oh-my-opencode/omo-config-core"
import { findPrometheusPlans, getPlanName } from "../features/boulder-state"
import type { BoulderState } from "../features/boulder-state"
import * as worktreeDetector from "../hooks/ulw-execute/worktree-detector"
import { createWorktreeActiveBlock } from "../hooks/ulw-execute/worktree-block"

function canonicalPath(path: string): string {
  const resolved = resolve(path)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function pathKey(path: string): string {
  const canonical = canonicalPath(path)
  return process.platform === "win32" ? canonical.toLowerCase() : canonical
}

export function resolveWorktreeContext(
  directory: string,
  explicitWorktreePath: string | null,
): { readonly worktreePath: string | undefined; readonly block: string } {
  if (explicitWorktreePath === null) {
    return { worktreePath: undefined, block: "" }
  }

  const requestedKey = pathKey(explicitWorktreePath)
  const matched = worktreeDetector
    .listWorktrees(directory)
    .find((entry) => !entry.bare && pathKey(entry.path) === requestedKey)
  if (matched) {
    const worktreePath = canonicalPath(matched.path)
    return { worktreePath, block: createWorktreeActiveBlock(worktreePath) }
  }

  return {
    worktreePath: undefined,
    block: `\n**Worktree** (needs setup): \`git worktree add ${explicitWorktreePath} <branch>\`, then add \`"worktree_path"\` to boulder.json`,
  }
}

function isSafePlanName(planName: string): boolean {
  return (
    planName.length > 0 &&
    planName !== "." &&
    planName !== ".." &&
    planName === basename(planName) &&
    !/[\\/:*?"<>|\0]/.test(planName)
  )
}

function hasUnsafeBoulderPlanNames(state: BoulderState | null): boolean {
  if (!state) return false
  if (!isSafePlanName(state.plan_name)) return true
  for (const work of Object.values(state.works ?? {})) {
    if (work && typeof work.plan_name === "string" && !isSafePlanName(work.plan_name)) return true
  }
  return false
}

export function hasUnsafePlanSources(directory: string, state: BoulderState | null): boolean {
  if (hasUnsafeBoulderPlanNames(state)) return true
  return findPrometheusPlans(directory).some((planPath) => !isSafePlanName(getPlanName(planPath)))
}

export function resolveUlwExecuteSessionsDirectory(): string | undefined {
  try {
    return resolveAgentSessionsDirectory({ env: process.env, homeDir: resolveHomeDir(process.env) })
  } catch {
    return undefined
  }
}
