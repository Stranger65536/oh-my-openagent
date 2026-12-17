import { describe, expect, test } from "bun:test"
import type { Context, ToastOptions } from "@opencode/plugin/tui/context"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { autoMigrateLegacyPluginEntry } from "../hooks/legacy-plugin-toast/auto-migrate-runner"
import { checkForLegacyPluginEntry } from "../shared/legacy-plugin-warning"
import { LEGACY_PLUGIN_NAME, PLUGIN_NAME, PUBLISHED_PACKAGE_NAME } from "../shared/plugin-identity"
import { createTuiStartupLegacyPlugin } from "./tui-startup-legacy-plugin"

function createContext(show?: (options: ToastOptions) => void) {
  const toasts: ToastOptions[] = []
  const context = unsafeTestValue<Pick<Context, "ui">>({
    ui: { toast: { show: show ?? ((toast: ToastOptions) => toasts.push(toast)) } },
  })
  return { context, toasts }
}

function noopLog(): void {}

const legacyResult = {
  hasLegacyEntry: true,
  hasCanonicalEntry: false,
  legacyEntries: [LEGACY_PLUGIN_NAME],
  configPath: "/tmp/opencode.json",
}

const migratedResult = {
  migrated: true,
  from: LEGACY_PLUGIN_NAME,
  to: PLUGIN_NAME,
  configPath: "/tmp/opencode.json",
}

describe("OpenCode 2 TUI legacy plugin startup toast", () => {
  test("#given no legacy entry #when handled twice #then it checks once and shows nothing", () => {
    // given
    let checks = 0
    let migrations = 0
    const { context, toasts } = createContext()
    const hook = createTuiStartupLegacyPlugin(context, {
      checkForLegacyPluginEntry: () => {
        checks += 1
        return { hasLegacyEntry: false, hasCanonicalEntry: true, legacyEntries: [], configPath: null }
      },
      autoMigrateLegacyPluginEntry: () => {
        migrations += 1
        return migratedResult
      },
      log: noopLog,
    })

    // when
    hook.onMainSession()
    hook.onMainSession()

    // then
    expect(checks).toBe(1)
    expect(migrations).toBe(0)
    expect(toasts).toHaveLength(0)
  })

  test("#given a legacy entry #when migration succeeds #then it shows the V1 success toast once", () => {
    // given
    const logs: unknown[][] = []
    const { context, toasts } = createContext()
    const hook = createTuiStartupLegacyPlugin(context, {
      checkForLegacyPluginEntry: () => legacyResult,
      autoMigrateLegacyPluginEntry: () => migratedResult,
      log: (...args: unknown[]) => {
        logs.push(args)
      },
    })

    // when
    hook.onMainSession()
    hook.onMainSession()

    // then
    expect(toasts).toEqual([
      {
        title: "Plugin Entry Migrated",
        message: `"${LEGACY_PLUGIN_NAME}" has been renamed to "${PLUGIN_NAME}" in your opencode.json.\nNo action needed.`,
        variant: "success",
        duration: 8000,
      },
    ])
    expect(logs).toHaveLength(1)
  })

  test("#given a legacy entry #when migration fails #then it shows the bounded warning toast", () => {
    // given
    const logs: unknown[][] = []
    const { context, toasts } = createContext()
    const hook = createTuiStartupLegacyPlugin(context, {
      checkForLegacyPluginEntry: () => legacyResult,
      autoMigrateLegacyPluginEntry: () => ({
        migrated: false,
        from: null,
        to: null,
        configPath: "/tmp/opencode.json",
      }),
      log: (...args: unknown[]) => {
        logs.push(args)
      },
    })

    // when
    hook.onMainSession()

    // then
    expect(toasts).toHaveLength(1)
    expect(toasts[0]?.variant).toBe("warning")
    expect(toasts[0]?.duration).toBe(10000)
    expect(toasts[0]?.message).toContain(LEGACY_PLUGIN_NAME)
    expect(toasts[0]?.message).toContain(PLUGIN_NAME)
    expect(toasts[0]?.message).toContain(`bunx ${PUBLISHED_PACKAGE_NAME} install`)
    expect(logs).toHaveLength(1)
  })

  test("#given check or migration throws #when handled #then it logs and does not break the TUI", () => {
    const checkLogs: unknown[][] = []
    const checkContext = createContext()
    let migrations = 0
    const checkFailure = createTuiStartupLegacyPlugin(checkContext.context, {
      checkForLegacyPluginEntry: () => {
        throw new Error("check boom")
      },
      autoMigrateLegacyPluginEntry: () => {
        migrations += 1
        return migratedResult
      },
      log: (...args: unknown[]) => {
        checkLogs.push(args)
      },
    })
    expect(() => checkFailure.onMainSession()).not.toThrow()
    expect(migrations).toBe(0)
    expect(checkContext.toasts).toHaveLength(0)
    expect(checkLogs).toHaveLength(1)

    const migrationLogs: unknown[][] = []
    const migrationContext = createContext()
    const migrationFailure = createTuiStartupLegacyPlugin(migrationContext.context, {
      checkForLegacyPluginEntry: () => legacyResult,
      autoMigrateLegacyPluginEntry: () => {
        throw new Error("migration boom")
      },
      log: (...args: unknown[]) => {
        migrationLogs.push(args)
      },
    })
    expect(() => migrationFailure.onMainSession()).not.toThrow()
    expect(migrationContext.toasts.map((toast) => toast.variant)).toEqual(["warning"])
    expect(migrationLogs).toHaveLength(2)
  })

  test("#given a throwing toast API #when handled #then it logs without throwing", () => {
    // given
    const logs: unknown[][] = []
    const { context } = createContext(() => {
      throw new Error("toast disposed")
    })
    const hook = createTuiStartupLegacyPlugin(context, {
      checkForLegacyPluginEntry: () => legacyResult,
      autoMigrateLegacyPluginEntry: () => migratedResult,
      log: (...args: unknown[]) => {
        logs.push(args)
      },
    })

    // when
    expect(() => hook.onMainSession()).not.toThrow()

    // then
    expect(logs).toHaveLength(2)
  })

  test("#given a real temp config #when handled #then the V1 migrator rewrites it and the next launch is silent", () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omo-v2-legacy-toast-"))
    try {
      const configPath = join(dir, "opencode.json")
      writeFileSync(
        configPath,
        JSON.stringify(
          {
            model: "openai/gpt-fake",
            plugin: ["oh-my-opencode@1.2.3", "some-other-plugin"],
          },
          null,
          2,
        ),
      )
      const first = createContext()
      const firstHook = createTuiStartupLegacyPlugin(first.context, {
        checkForLegacyPluginEntry: () => checkForLegacyPluginEntry(dir),
        autoMigrateLegacyPluginEntry: () => autoMigrateLegacyPluginEntry(dir),
        log: noopLog,
      })

      // when
      firstHook.onMainSession()

      // then
      expect(first.toasts.map((toast) => toast.variant)).toEqual(["success"])
      expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
        model: "openai/gpt-fake",
        plugin: ["oh-my-openagent@1.2.3", "some-other-plugin"],
      })
      const second = createContext()
      createTuiStartupLegacyPlugin(second.context, {
        checkForLegacyPluginEntry: () => checkForLegacyPluginEntry(dir),
        autoMigrateLegacyPluginEntry: () => autoMigrateLegacyPluginEntry(dir),
        log: noopLog,
      }).onMainSession()
      expect(second.toasts).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
