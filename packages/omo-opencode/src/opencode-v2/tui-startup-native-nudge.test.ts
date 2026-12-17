import { describe, expect, test } from "bun:test"
import type { Context, ToastOptions } from "@opencode/plugin/tui/context"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { NATIVE_NUDGE_TOAST_MESSAGE, NATIVE_NUDGE_TOAST_TITLE } from "../hooks/native-edition-nudge/hook"
import { createNudgeStateStore, type NudgeStateStore } from "../hooks/native-edition-nudge/state"
import {
  NUDGE_AUTO_SHOW_CAP,
  NUDGE_CORRUPT_RECOVERY_MS,
  NUDGE_STATE_VERSION,
  type NudgeState,
  type NudgeStateRead,
} from "../hooks/native-edition-nudge/types"
import { createTuiStartupNativeNudge, type TuiStartupNativeNudgeOptions } from "./tui-startup-native-nudge"

const NOW = 1_700_000_000_000

function nudgeState(overrides: Partial<NudgeState> = {}): NudgeState {
  return {
    schemaVersion: NUDGE_STATE_VERSION,
    autoShows: 0,
    lastShownAt: null,
    nextEligibleAt: 0,
    decision: "none",
    decidedAt: null,
    writtenBy: "test",
    ...overrides,
  }
}

function fakeStore(initial: NudgeStateRead = "missing") {
  const writes: NudgeState[] = []
  let writable = true
  let writeResult = true
  const store: NudgeStateStore = {
    read: () => writes.at(-1) ?? initial,
    write: (state) => {
      writes.push(state)
      return writeResult
    },
    probeWritable: () => writable,
  }
  return {
    store,
    writes,
    setWritable: (value: boolean) => {
      writable = value
    },
    setWriteResult: (value: boolean) => {
      writeResult = value
    },
  }
}

function createContext(
  options: {
    toasts?: ToastOptions[]
    show?: (options: ToastOptions) => void
    appVersion?: string
    toastMissing?: boolean
  } = {},
) {
  const toasts = options.toasts ?? []
  const show = options.show ?? ((toast: ToastOptions) => toasts.push(toast))
  const context = unsafeTestValue<Pick<Context, "app" | "ui">>({
    app: { version: options.appVersion ?? "2.5.1", channel: "latest" },
    ui: { toast: options.toastMissing ? undefined : { show } },
  })
  return { context, toasts }
}

function noopLog(): void {}

describe("OpenCode 2 TUI native edition nudge", () => {
  test("#given an eligible main session #when handled #then it records state before showing the V1 toast", () => {
    // given
    const fixture = fakeStore()
    const toasts: ToastOptions[] = []
    let writesAtShow = -1
    const { context } = createContext({
      toasts,
      show: (toast) => {
        writesAtShow = fixture.writes.length
        toasts.push(toast)
      },
    })
    const nudge = createTuiStartupNativeNudge(context, {
      store: fixture.store,
      detectNativeEdition: () => false,
      now: () => NOW,
      interactive: () => true,
      log: noopLog,
    })

    // when
    nudge.onMainSession()

    // then
    expect(toasts).toEqual([
      {
        title: NATIVE_NUDGE_TOAST_TITLE,
        message: NATIVE_NUDGE_TOAST_MESSAGE,
        variant: "info",
        duration: 8000,
      },
    ])
    expect(writesAtShow).toBe(1)
    expect(fixture.writes[0]).toMatchObject({
      autoShows: 1,
      lastShownAt: NOW,
      writtenBy: "2.5.1",
      decision: "none",
    })
    expect(fixture.writes[0]?.nextEligibleAt).toBeGreaterThan(NOW)
  })

  test("#given two main sessions in one TUI process #when handled #then the toast fires once", () => {
    // given
    const fixture = fakeStore()
    const { context, toasts } = createContext()
    const nudge = createTuiStartupNativeNudge(context, {
      store: fixture.store,
      detectNativeEdition: () => false,
      now: () => NOW,
      interactive: () => true,
      log: noopLog,
    })

    // when
    nudge.onMainSession()
    nudge.onMainSession()

    // then
    expect(toasts).toHaveLength(1)
    expect(fixture.writes).toHaveLength(1)
  })

  test("#given a second TUI launch before the interval #when handled #then the persisted state suppresses the toast", () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omo-v2-nudge-"))
    try {
      const store = createNudgeStateStore(dir)
      const first = createContext()
      const firstNudge = createTuiStartupNativeNudge(first.context, {
        store,
        detectNativeEdition: () => false,
        now: () => NOW,
        interactive: () => true,
        log: noopLog,
      })
      firstNudge.onMainSession()
      expect(first.toasts).toHaveLength(1)
      const persisted = readFileSync(join(dir, "native-nudge.json"), "utf8")

      // when
      const second = createContext()
      const secondNudge = createTuiStartupNativeNudge(second.context, {
        store,
        detectNativeEdition: () => false,
        now: () => NOW + 1,
        interactive: () => true,
        log: noopLog,
      })
      secondNudge.onMainSession()

      // then
      expect(second.toasts).toHaveLength(0)
      expect(readFileSync(join(dir, "native-nudge.json"), "utf8")).toBe(persisted)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("#given a recorded never decision #when handled #then nothing is shown or written", () => {
    // given
    const fixture = fakeStore(nudgeState({ decision: "never" }))
    const { context, toasts } = createContext()
    const nudge = createTuiStartupNativeNudge(context, {
      store: fixture.store,
      detectNativeEdition: () => false,
      now: () => NOW,
      interactive: () => true,
      log: noopLog,
    })

    // when
    nudge.onMainSession()

    // then
    expect(toasts).toHaveLength(0)
    expect(fixture.writes).toHaveLength(0)
  })

  test("#given the lifetime cap #when handled #then nothing is shown or written", () => {
    // given
    const fixture = fakeStore(nudgeState({ autoShows: NUDGE_AUTO_SHOW_CAP }))
    const { context, toasts } = createContext()
    const nudge = createTuiStartupNativeNudge(context, {
      store: fixture.store,
      detectNativeEdition: () => false,
      now: () => NOW,
      interactive: () => true,
      log: noopLog,
    })

    // when
    nudge.onMainSession()

    // then
    expect(toasts).toHaveLength(0)
    expect(fixture.writes).toHaveLength(0)
  })

  test("#given corrupt state #when handled #then it stays silent and persists the recovery window", () => {
    // given
    const fixture = fakeStore("corrupt")
    const { context, toasts } = createContext()
    const nudge = createTuiStartupNativeNudge(context, {
      store: fixture.store,
      detectNativeEdition: () => false,
      now: () => NOW,
      interactive: () => true,
      log: noopLog,
    })

    // when
    nudge.onMainSession()

    // then
    expect(toasts).toHaveLength(0)
    expect(fixture.writes).toEqual([
      expect.objectContaining({
        nextEligibleAt: NOW + NUDGE_CORRUPT_RECOVERY_MS,
        autoShows: 0,
      }),
    ])
  })

  test("#given a non-interactive, already-migrated, or unwritable environment #when handled #then it stays silent and records nothing", () => {
    const scenarios: readonly {
      readonly label: string
      readonly options?: Partial<TuiStartupNativeNudgeOptions>
      readonly unwritable?: boolean
    }[] = [
      { label: "non-interactive", options: { interactive: () => false } },
      { label: "native installed", options: { detectNativeEdition: () => true } },
      { label: "unwritable", unwritable: true },
    ]

    for (const scenario of scenarios) {
      // given
      const fixture = fakeStore()
      if (scenario.unwritable) fixture.setWritable(false)
      const { context, toasts } = createContext()
      const nudge = createTuiStartupNativeNudge(context, {
        store: fixture.store,
        detectNativeEdition: scenario.options?.detectNativeEdition ?? (() => false),
        now: () => NOW,
        interactive: scenario.options?.interactive ?? (() => true),
        log: noopLog,
      })

      // when
      nudge.onMainSession()

      // then
      expect(toasts, scenario.label).toHaveLength(0)
      expect(fixture.writes, scenario.label).toHaveLength(0)
    }
  })

  test("#given the state write fails #when eligible #then the toast is suppressed and logged", () => {
    // given
    const fixture = fakeStore()
    fixture.setWriteResult(false)
    const logs: unknown[][] = []
    const { context, toasts } = createContext()
    const nudge = createTuiStartupNativeNudge(context, {
      store: fixture.store,
      detectNativeEdition: () => false,
      now: () => NOW,
      interactive: () => true,
      log: (...args: unknown[]) => {
        logs.push(args)
      },
    })

    // when
    nudge.onMainSession()

    // then
    expect(toasts).toHaveLength(0)
    expect(logs).toHaveLength(1)
  })

  test("#given no toast API or a synchronously throwing toast #when handled #then it does not throw and records the show", () => {
    const missingFixture = fakeStore()
    const missing = createContext({ toastMissing: true })
    expect(() =>
      createTuiStartupNativeNudge(missing.context, {
        store: missingFixture.store,
        detectNativeEdition: () => false,
        now: () => NOW,
        interactive: () => true,
        log: noopLog,
      }).onMainSession(),
    ).not.toThrow()
    expect(missingFixture.writes).toHaveLength(0)

    const throwingFixture = fakeStore()
    const logs: unknown[][] = []
    const throwing = createContext({
      show: () => {
        throw new Error("disposed toast")
      },
    })
    expect(() =>
      createTuiStartupNativeNudge(throwing.context, {
        store: throwingFixture.store,
        detectNativeEdition: () => false,
        now: () => NOW,
        interactive: () => true,
        log: (...args: unknown[]) => {
          logs.push(args)
        },
      }).onMainSession(),
    ).not.toThrow()
    expect(throwingFixture.writes).toHaveLength(1)
    expect(logs).toHaveLength(1)
  })

  test("#given the V1 state file #when written by V2 #then another V1-style reader sees the same schema", () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omo-v2-nudge-compat-"))
    try {
      const store = createNudgeStateStore(dir)
      const state = nudgeState({ autoShows: 1, nextEligibleAt: NOW + 1, lastShownAt: NOW })
      writeFileSync(join(dir, "native-nudge.json"), JSON.stringify(state))
      const { context, toasts } = createContext()
      const nudge = createTuiStartupNativeNudge(context, {
        store,
        detectNativeEdition: () => true,
        now: () => NOW,
        interactive: () => true,
        log: noopLog,
      })

      // when
      nudge.onMainSession()

      // then
      expect(toasts).toHaveLength(0)
      expect(JSON.parse(readFileSync(join(dir, "native-nudge.json"), "utf8"))).toEqual(state)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
