import {
  clearPluginComponentsCache,
  type PluginLoaderOptions,
} from "@oh-my-opencode/claude-code-compat-core/claude-code-plugin-loader"
import type { OhMyOpenCodeConfig } from "../config"
import { addConfigLoadError } from "../shared/config-errors"
import { log } from "../shared/logger"

const DEFAULT_PLUGIN_LOAD_TIMEOUT_MS = 10_000

export type PluginComponentsLoader<T extends object = object> = (options?: PluginLoaderOptions) => Promise<T>

export type PluginComponentsLoadResult<T extends object> =
  | { readonly status: "disabled" }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "ok"; readonly components: T }

export async function loadPluginComponentsWithTimeout<T extends object>(options: {
  readonly config: OhMyOpenCodeConfig | undefined
  readonly loader: PluginComponentsLoader<T>
  readonly logLabel: string
  readonly clearCache?: boolean
}): Promise<PluginComponentsLoadResult<T>> {
  if (options.config?.claude_code?.plugins === false) return { status: "disabled" }
  if (options.clearCache) clearPluginComponentsCache()
  const timeoutMs = options.config?.experimental?.plugin_load_timeout_ms ?? DEFAULT_PLUGIN_LOAD_TIMEOUT_MS
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`Plugin loading timed out after ${timeoutMs}ms`)), timeoutMs)
  })
  try {
    const components = await Promise.race([
      options.loader({
        enabledPluginsOverride: options.config?.claude_code?.plugins_override,
        anthropicProvider: options.config?.claude_code?.anthropic_provider,
      }),
      timeout,
    ]).finally(() => {
      if (timeoutId) clearTimeout(timeoutId)
    })
    return { status: "ok", components }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    log(options.logLabel, { error: errorMessage })
    addConfigLoadError({ path: "plugin-loading", error: errorMessage })
    return { status: "failed", error: errorMessage }
  }
}
