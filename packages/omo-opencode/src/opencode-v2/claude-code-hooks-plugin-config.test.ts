import { afterEach, describe, expect, test } from "bun:test"
import type {
  HooksConfig,
  loadAllPluginComponents,
} from "@oh-my-opencode/claude-code-compat-core/claude-code-plugin-loader"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { clearConfigLoadErrors, getConfigLoadErrors } from "../shared/config-errors"
import { loadClaudePluginHooksConfigs } from "./claude-code-hooks-config"

type Loader = typeof loadAllPluginComponents

function result(overrides: Partial<Awaited<ReturnType<Loader>>> = {}): Awaited<ReturnType<Loader>> {
  return {
    commands: {},
    skills: {},
    agents: {},
    mcpServers: {},
    hooksConfigs: [],
    plugins: [],
    errors: [],
    ...overrides,
  }
}

afterEach(() => {
  clearConfigLoadErrors()
})

describe("loadClaudePluginHooksConfigs", () => {
  test("#given claude_code.plugins false #when plugin hooks load #then the loader is skipped", async () => {
    // given
    let calls = 0
    const loader = unsafeTestValue<Loader>(async () => {
      calls += 1
      return result()
    })

    // when
    const loaded = await loadClaudePluginHooksConfigs({ claude_code: { plugins: false } }, loader)

    // then
    expect(calls).toBe(0)
    expect(loaded).toEqual({ hooksConfigs: [] })
  })

  test("#given plugins_override and anthropic_provider #when plugin hooks load #then loader receives options and hooks are returned", async () => {
    // given
    const hooksConfigs: HooksConfig[] = [
      {
        hooks: {
          Stop: [{ matcher: "*", hooks: [{ type: "command", command: "echo stop" }] }],
        },
      },
    ]
    let received: Parameters<Loader>[0] = undefined
    const loader = unsafeTestValue<Loader>(async (options) => {
      received = options
      return result({
        hooksConfigs,
        plugins: [
          {
            name: "qa-plugin",
            version: "1.0.0",
            scope: "user",
            installPath: "/plugin",
            pluginKey: "qa-plugin@local",
          },
        ],
      })
    })

    // when
    const loaded = await loadClaudePluginHooksConfigs(
      { claude_code: { plugins_override: { "qa-plugin@local": true }, anthropic_provider: "custom" } },
      loader,
    )

    // then
    expect(received).toEqual({
      enabledPluginsOverride: { "qa-plugin@local": true },
      anthropicProvider: "custom",
    })
    expect(loaded).toEqual({ hooksConfigs })
    expect(getConfigLoadErrors()).toEqual([])
  })

  test("#given loader hangs #when plugin_load_timeout_ms elapses #then timeout is contained as retryable failure", async () => {
    // given
    const loader = unsafeTestValue<Loader>(() => new Promise(() => {}))

    // when
    const started = Date.now()
    const loaded = await loadClaudePluginHooksConfigs({ experimental: { plugin_load_timeout_ms: 5 } }, loader)

    // then
    expect(loaded).toEqual({ hooksConfigs: [], retryableLoadFailure: true })
    expect(Date.now() - started).toBeLessThan(1000)
    expect(getConfigLoadErrors()).toContainEqual({
      path: "plugin-loading",
      error: "Plugin loading timed out after 5ms",
    })
  })

  test("#given loader throws a non-Error #when plugin hooks load #then the error is contained as retryable failure", async () => {
    // given
    const loader = unsafeTestValue<Loader>(async () => {
      throw "plugin boom"
    })

    // when
    const loaded = await loadClaudePluginHooksConfigs({}, loader)

    // then
    expect(loaded).toEqual({ hooksConfigs: [], retryableLoadFailure: true })
    expect(getConfigLoadErrors()).toContainEqual({ path: "plugin-loading", error: "plugin boom" })
  })
})
