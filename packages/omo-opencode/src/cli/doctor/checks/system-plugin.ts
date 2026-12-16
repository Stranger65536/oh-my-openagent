import { existsSync, readFileSync } from "node:fs"
import {
  LEGACY_PLUGIN_NAME,
  PLUGIN_NAME,
  getOpenCodeConfigPaths,
  getPluginEntryName,
  isPlainObject,
  isPluginTupleEntry,
  parseJsonc,
  type PluginEntry,
} from "../../../shared"
import { isOurFilePluginEntry } from "./tui-plugin-config"

export interface PluginInfo {
  registered: boolean
  configPath: string | null
  entry: PluginEntry | null
  isPinned: boolean
  pinnedVersion: string | null
  isLocalDev: boolean
}

interface OpenCodeConfigShape {
  plugin?: PluginEntry[]
  plugins?: unknown[]
}

function detectConfigPath(): string | null {
  const paths = getOpenCodeConfigPaths({ binary: "opencode", version: null })
  if (existsSync(paths.configJsonc)) return paths.configJsonc
  if (existsSync(paths.configJson)) return paths.configJson
  return null
}

function parsePluginVersion(entry: PluginEntry): string | null {
  const name = getPluginEntryName(entry)
  if (name.startsWith(`${PLUGIN_NAME}@`)) {
    const value = name.slice(PLUGIN_NAME.length + 1)
    if (!value || value === "latest") return null
    return value
  }
  if (name.startsWith(`${LEGACY_PLUGIN_NAME}@`)) {
    const value = name.slice(LEGACY_PLUGIN_NAME.length + 1)
    if (!value || value === "latest") return null
    return value
  }
  return null
}

function findPluginEntry(entries: PluginEntry[], isV2 = false): { entry: PluginEntry; isLocalDev: boolean } | null {
  for (const entry of entries) {
    const name = getPluginEntryName(entry)
    if (name === PLUGIN_NAME || name.startsWith(`${PLUGIN_NAME}@`)) {
      return { entry, isLocalDev: false }
    }
    if (name === LEGACY_PLUGIN_NAME || name.startsWith(`${LEGACY_PLUGIN_NAME}@`)) {
      return { entry, isLocalDev: false }
    }
    const isLocalPlugin = isV2
      ? name.startsWith("file://") && isOurFilePluginEntry(name)
      : name.startsWith("file://") && (name.includes(PLUGIN_NAME) || name.includes(LEGACY_PLUGIN_NAME))
    if (isLocalPlugin) {
      return { entry, isLocalDev: true }
    }
  }

  return null
}

function readPluginEntries(config: OpenCodeConfigShape, isV2: boolean): PluginEntry[] {
  const legacy = config.plugin ?? []
  if (!isV2) return legacy

  const compatible = Array.isArray(legacy)
    ? legacy.filter((entry) =>
        typeof entry === "string" || (isPluginTupleEntry(entry) && entry.length === 2 && isPlainObject(entry[1])),
      )
    : []
  if (!Array.isArray(config.plugins)) return compatible

  const native = config.plugins.flatMap((entry) => {
    if (typeof entry === "string") return [entry]
    if (
      isPlainObject(entry) &&
      typeof entry.package === "string" &&
      (entry.options === undefined || isPlainObject(entry.options))
    ) {
      return [entry.package]
    }
    return []
  })
  return [...compatible, ...native]
}

export function getPluginInfo(opencodeVersion: string | null = null): PluginInfo {
  const configPath = detectConfigPath()
  if (!configPath) {
    return {
      registered: false,
      configPath: null,
      entry: null,
      isPinned: false,
      pinnedVersion: null,
      isLocalDev: false,
    }
  }

  try {
    const content = readFileSync(configPath, "utf-8")
    const parsedConfig = parseJsonc<OpenCodeConfigShape>(content)
    const isV2 = opencodeVersion?.startsWith("2.") === true
    const pluginEntry = findPluginEntry(readPluginEntries(parsedConfig, isV2), isV2)
    if (!pluginEntry) {
      return {
        registered: false,
        configPath,
        entry: null,
        isPinned: false,
        pinnedVersion: null,
        isLocalDev: false,
      }
    }

    const pinnedVersion = parsePluginVersion(pluginEntry.entry)
    return {
      registered: true,
      configPath,
      entry: pluginEntry.entry,
      isPinned: pinnedVersion !== null && /^\d+\.\d+\.\d+/.test(pinnedVersion ?? ""),
      pinnedVersion,
      isLocalDev: pluginEntry.isLocalDev,
    }
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error
    }

    return {
      registered: false,
      configPath,
      entry: null,
      isPinned: false,
      pinnedVersion: null,
      isLocalDev: false,
    }
  }
}

export { findPluginEntry }
