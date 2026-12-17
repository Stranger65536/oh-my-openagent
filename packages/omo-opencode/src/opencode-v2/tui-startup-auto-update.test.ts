import { describe, expect, test } from "bun:test"
import type { Context, ToastOptions } from "@opencode/plugin/tui/context"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { createTuiStartupVersionToast, TUI_STARTUP_VERSION_TOAST_DURATION_MS } from "./tui-startup-auto-update"

function createContext(show?: (options: ToastOptions) => void) {
  const toasts: ToastOptions[] = []
  const context = unsafeTestValue<Pick<Context, "ui">>({
    ui: { toast: { show: show ?? ((toast: ToastOptions) => toasts.push(toast)) } },
  })
  return { context, toasts }
}

function noopLog(): void {}

describe("OpenCode 2 TUI local startup version banner", () => {
  test("#given a bundled version #when handled twice #then it shows one V1-style info toast", () => {
    // given
    const { context, toasts } = createContext()
    const hook = createTuiStartupVersionToast(context, {
      directory: "/project",
      isSisyphusEnabled: false,
      getLocalDevVersion: () => null,
      getBundledVersion: () => "5.1.121",
      getCachedVersion: () => "5.0.0",
      log: noopLog,
    })

    // when
    hook.onMainSession()
    hook.onMainSession()

    // then
    expect(toasts).toEqual([
      {
        title: "OhMyOpenCode 5.1.121",
        message: "OpenCode is now on Steroids. oMoMoMoMo...",
        variant: "info",
        duration: TUI_STARTUP_VERSION_TOAST_DURATION_MS,
      },
    ])
  })

  test("#given Sisyphus disabled #when shown #then the banner uses the generic copy", () => {
    // given
    const { context, toasts } = createContext()
    const hook = createTuiStartupVersionToast(context, {
      directory: "/project",
      isSisyphusEnabled: false,
      getLocalDevVersion: () => null,
      getBundledVersion: () => "5.1.121",
      getCachedVersion: () => null,
      log: noopLog,
    })

    // when
    hook.onMainSession()

    // then
    expect(toasts[0]?.message).not.toContain("Sisyphus")
  })

  test("#given a local development version #when shown #then it marks the version as dev", () => {
    // given
    const { context, toasts } = createContext()
    const hook = createTuiStartupVersionToast(context, {
      directory: "/project",
      isSisyphusEnabled: true,
      getLocalDevVersion: () => "5.2.0-dev",
      getBundledVersion: () => "5.1.121",
      getCachedVersion: () => "5.0.0",
      log: noopLog,
    })

    // when
    hook.onMainSession()

    // then
    expect(toasts).toHaveLength(1)
    expect(toasts[0]?.title).toBe("OhMyOpenCode 5.2.0-dev (dev)")
    expect(toasts[0]?.message).toContain("local development")
    expect(toasts[0]?.variant).toBe("info")
  })

  test("#given no bundled version #when cached exists #then the cached version is the fallback", () => {
    // given
    const { context, toasts } = createContext()
    const hook = createTuiStartupVersionToast(context, {
      directory: "/project",
      getLocalDevVersion: () => null,
      getBundledVersion: () => null,
      getCachedVersion: () => "5.0.0",
      log: noopLog,
    })

    // when
    hook.onMainSession()

    // then
    expect(toasts[0]?.title).toBe("OhMyOpenCode 5.0.0")
  })

  test("#given no local version data #when shown #then it falls back to unknown without throwing", () => {
    // given
    const { context, toasts } = createContext()
    const hook = createTuiStartupVersionToast(context, {
      directory: "/project",
      getLocalDevVersion: () => null,
      getBundledVersion: () => null,
      getCachedVersion: () => null,
      log: noopLog,
    })

    // when
    hook.onMainSession()

    // then
    expect(toasts[0]?.title).toBe("OhMyOpenCode unknown")
  })

  test("#given a throwing toast API #when shown #then it logs without throwing", () => {
    // given
    const logs: unknown[][] = []
    const { context } = createContext(() => {
      throw new Error("toast disposed")
    })
    const hook = createTuiStartupVersionToast(context, {
      directory: "/project",
      getLocalDevVersion: () => null,
      getBundledVersion: () => "5.1.121",
      getCachedVersion: () => null,
      log: (...args: unknown[]) => {
        logs.push(args)
      },
    })

    // when
    expect(() => hook.onMainSession()).not.toThrow()

    // then
    expect(logs).toHaveLength(1)
  })
})
