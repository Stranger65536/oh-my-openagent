import type { Context, Toast, ToastOptions } from "@opencode/plugin/tui/context"

import { autoMigrateLegacyPluginEntry, type MigrationResult } from "../hooks/legacy-plugin-toast/auto-migrate-runner"
import { checkForLegacyPluginEntry, type LegacyPluginCheckResult } from "../shared/legacy-plugin-warning"
import { log } from "../shared/logger"
import { LEGACY_PLUGIN_NAME, PLUGIN_NAME, PUBLISHED_PACKAGE_NAME } from "../shared/plugin-identity"

export type TuiStartupLegacyPluginOptions = {
  readonly checkForLegacyPluginEntry?: () => LegacyPluginCheckResult
  readonly autoMigrateLegacyPluginEntry?: () => MigrationResult
  readonly toast?: Toast
  readonly log?: typeof log
}

export function createTuiStartupLegacyPlugin(
  context: Pick<Context, "ui">,
  options: TuiStartupLegacyPluginOptions = {},
): { onMainSession: () => void } {
  let fired = false
  const check = options.checkForLegacyPluginEntry ?? (() => checkForLegacyPluginEntry())
  const migrate = options.autoMigrateLegacyPluginEntry ?? (() => autoMigrateLegacyPluginEntry())
  const logFn = options.log ?? log
  const toast = options.toast ?? context.ui.toast

  const showToast = (notification: ToastOptions): void => {
    try {
      toast.show(notification)
    } catch (error) {
      logFn("[legacy-plugin-toast] Toast failed", { error: String(error) })
    }
  }

  return {
    onMainSession: () => {
      if (fired) return
      fired = true

      let result: LegacyPluginCheckResult
      try {
        result = check()
      } catch (error) {
        logFn("[legacy-plugin-toast] Legacy plugin check failed", { error: String(error) })
        return
      }
      if (!result.hasLegacyEntry) return

      let migration: MigrationResult
      try {
        migration = migrate()
      } catch (error) {
        logFn("[legacy-plugin-toast] Legacy plugin migration threw", { error: String(error) })
        migration = { migrated: false, from: null, to: null, configPath: result.configPath }
      }

      if (migration.migrated) {
        logFn("[legacy-plugin-toast] Auto-migrated opencode.json plugin entry", {
          from: migration.from,
          to: migration.to,
        })
        showToast({
          title: "Plugin Entry Migrated",
          message: `"${migration.from}" has been renamed to "${migration.to}" in your opencode.json.\nNo action needed.`,
          variant: "success",
          duration: 8000,
        })
        return
      }

      logFn("[legacy-plugin-toast] Legacy entry detected but migration failed", {
        legacyEntries: result.legacyEntries,
      })
      showToast({
        title: "Legacy Plugin Name Detected",
        message: `Update your opencode.json: "${LEGACY_PLUGIN_NAME}" has been renamed to "${PLUGIN_NAME}".\nRun: bunx ${PUBLISHED_PACKAGE_NAME} install`,
        variant: "warning",
        duration: 10000,
      })
    },
  }
}
