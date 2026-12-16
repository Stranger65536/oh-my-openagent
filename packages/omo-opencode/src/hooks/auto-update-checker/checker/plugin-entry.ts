import * as fs from "node:fs"
import { isPlainObject } from "../../../shared/deep-merge"
import { parseJsonc } from "../../../shared/jsonc-parser"
import { ACCEPTED_PACKAGE_NAMES } from "../../../shared/plugin-identity"
import type { OpencodeConfig } from "../types"
import { getConfigPaths } from "./config-paths"

export interface PluginEntryInfo {
  entry: string
  isPinned: boolean
  pinnedVersion: string | null
  configPath: string
}

const EXACT_SEMVER_REGEX = /^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/
// Native entries can point to other sources; only registry package specs belong in the updater.
const NATIVE_REGISTRY_SPEC = /^[\w-]+(?:@[\w.*+~^<>=| -]+)?$/
const NATIVE_FILE_SPEC = /@ *\.|\.(?:tgz|tar(?:\.gz)?) *$/i

function getNativePluginSpec(entry: unknown): string | null {
  if (typeof entry === "string") return entry
  if (!isPlainObject(entry) || typeof entry.package !== "string") return null
  if (entry.options !== undefined && !isPlainObject(entry.options)) return null
  return entry.package
}

function findMatchingPluginEntry(entries: readonly unknown[], configPath: string): PluginEntryInfo | null {
  for (const entry of entries) {
    // End the legacy scan at the first non-string entry.
    if (typeof entry !== "string") break
    for (const pluginName of ACCEPTED_PACKAGE_NAMES) {
      if (entry === pluginName) {
        return { entry, isPinned: false, pinnedVersion: null, configPath }
      }
      if (entry.startsWith(`${pluginName}@`)) {
        const pinnedVersion = entry.slice(pluginName.length + 1)
        const isPinned = EXACT_SEMVER_REGEX.test(pinnedVersion.trim())
        return { entry, isPinned, pinnedVersion, configPath }
      }
    }
  }

  return null
}

export function findPluginEntry(directory: string): PluginEntryInfo | null {
  for (const configPath of getConfigPaths(directory)) {
    try {
      if (!fs.existsSync(configPath)) continue
      const content = fs.readFileSync(configPath, "utf-8")
      const config = parseJsonc<OpencodeConfig>(content)
      const legacy: unknown[] = Array.isArray(config.plugin) ? config.plugin : []
      const legacyMatch = findMatchingPluginEntry(legacy, configPath)
      if (legacyMatch) return legacyMatch

      const native: unknown[] = Array.isArray(config.plugins) ? config.plugins : []
      const nativeSpecs = native
        .map(getNativePluginSpec)
        .filter((entry) => entry && NATIVE_REGISTRY_SPEC.test(entry) && !NATIVE_FILE_SPEC.test(entry))
      const nativeMatch = findMatchingPluginEntry(nativeSpecs, configPath)
      if (nativeMatch) return nativeMatch
    } catch (error) {
      continue
    }
  }

  return null
}
