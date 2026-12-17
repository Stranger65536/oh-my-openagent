import { describe, expect, test } from "bun:test"
import type { KeyEvent } from "@opentui/core"
import type { Context, DialogSelectOptions, ToastOptions } from "@opencode/plugin/tui/context"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { formatNativeInstallEntryCommand, NATIVE_SETUP_COMMAND, resolveNativeInstallPlan } from "../cli/install-native"
import type { NudgeState, NudgeStateRead, NudgeStateStore } from "../hooks/native-edition-nudge"
import { NUDGE_SNOOZE_MS, NUDGE_STATE_VERSION } from "../hooks/native-edition-nudge/types"
import { createNativeCommand } from "./tui-native-command"
import type { NativeEditionNudgeAction } from "../features/native-edition-nudge/tui"

const NOW = 1_700_000_000_000
const BUN_ENTRY = formatNativeInstallEntryCommand(resolveNativeInstallPlan(true))

function nudgeState(overrides: Partial<NudgeState> = {}): NudgeState {
  return {
    schemaVersion: NUDGE_STATE_VERSION,
    autoShows: 0,
    lastShownAt: null,
    nextEligibleAt: NOW,
    decision: "none",
    decidedAt: null,
    writtenBy: "test",
    ...overrides,
  }
}

function fakeStore(initial: NudgeStateRead = "missing") {
  let current = initial
  const writes: NudgeState[] = []
  const store: NudgeStateStore = {
    read: () => current,
    write: (state) => {
      writes.push(state)
      current = state
      return true
    },
    probeWritable: () => true,
  }
  return { store, writes }
}

function keyEvent(): KeyEvent {
  return unsafeTestValue<KeyEvent>({
    name: "n",
    eventType: "press",
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    sequence: "n",
    number: false,
    raw: "n",
    source: "raw",
    preventDefault: () => undefined,
    stopPropagation: () => undefined,
  })
}

type SelectImpl = (
  options: DialogSelectOptions<NativeEditionNudgeAction>,
) => Promise<NativeEditionNudgeAction | undefined>

function createHost(
  options: {
    initial?: NudgeStateRead
    select?: SelectImpl
  } = {},
) {
  const fake = fakeStore(options.initial)
  const toasts: ToastOptions[] = []
  const choices: Array<DialogSelectOptions<NativeEditionNudgeAction>> = []
  let cleared = 0
  let mode = "base"
  let pendingKeys: string[] = []
  let generation = 0
  let active = true
  const select: SelectImpl =
    options.select ?? (async (dialog) => dialog.options[0]?.value as NativeEditionNudgeAction | undefined)
  const context = unsafeTestValue<Pick<Context, "keymap" | "ui">>({
    keymap: {
      mode: { current: () => mode },
      pending: () => pendingKeys.map((key) => ({ key })),
    },
    ui: {
      dialog: {
        select: async (dialog: DialogSelectOptions<NativeEditionNudgeAction>) => {
          choices.push(dialog)
          return select(dialog)
        },
        clear: () => {
          cleared += 1
        },
      },
      toast: {
        show: (toast: ToastOptions) => {
          toasts.push(toast)
        },
      },
    },
  })
  const command = createNativeCommand(context, {
    store: fake.store,
    now: () => NOW,
    isActive: () => active,
    routeGeneration: () => generation,
  })
  return {
    command,
    choices,
    toasts,
    writes: fake.writes,
    cleared: () => cleared,
    setMode: (next: string) => {
      mode = next
    },
    setPending: (keys: string[]) => {
      pendingKeys = keys
    },
    setGeneration: (next: number) => {
      generation = next
    },
    setActive: (next: boolean) => {
      active = next
    },
  }
}

describe("OpenCode 2 native command registration", () => {
  test("#given the preview command #when read #then it exposes the V1 id, palette entry, slash, and alias", () => {
    // given
    const host = createHost()

    // when
    const command = host.command

    // then
    expect(command.id).toBe("omo.native.nudge")
    expect(command.palette).toBe(true)
    expect(command.bind).toBe(false)
    expect(command.slash).toEqual({ name: "native", aliases: ["omo-native"] })
    expect(typeof command.enabled).toBe("function")
    expect(typeof command.enabled === "function" && command.enabled()).toBe(true)
    host.setActive(false)
    expect(typeof command.enabled === "function" && command.enabled()).toBe(false)
  })

  test("#given the dialog opens #when read #then it offers the four V1 actions in order", async () => {
    // given
    const host = createHost({ select: async () => undefined })

    // when
    await host.command.run()

    // then
    expect(host.choices).toHaveLength(1)
    expect(host.choices[0]?.options.map((option) => option.value)).toEqual(["install", "guide", "later", "never"])
  })
})

describe("OpenCode 2 native command actions", () => {
  test("#given install is selected #when applied #then the installer handoff is toasted without writing state", async () => {
    // given
    const host = createHost({ select: async () => "install" })

    // when
    await host.command.run()

    // then
    expect(host.writes).toEqual([])
    expect(host.cleared()).toBe(1)
    expect(host.toasts).toHaveLength(1)
    expect(host.toasts[0]?.message).toContain(BUN_ENTRY)
    expect(host.toasts[0]?.message).toContain(NATIVE_SETUP_COMMAND)
  })

  test("#given later is selected #when applied #then a week snooze is stored without consuming a showing", async () => {
    // given
    const host = createHost({ initial: nudgeState({ autoShows: 2 }), select: async () => "later" })

    // when
    await host.command.run()

    // then
    expect(host.writes).toHaveLength(1)
    expect(host.writes[0]).toMatchObject({
      autoShows: 2,
      decision: "snoozed",
      decidedAt: NOW,
      nextEligibleAt: NOW + NUDGE_SNOOZE_MS,
      writtenBy: "tui",
    })
    expect(host.cleared()).toBe(1)
    expect(host.toasts).toHaveLength(1)
  })

  test("#given never is selected #when applied #then the permanent opt-out is stored", async () => {
    // given
    const host = createHost({ initial: nudgeState({ autoShows: 1 }), select: async () => "never" })

    // when
    await host.command.run()

    // then
    expect(host.writes).toHaveLength(1)
    expect(host.writes[0]).toMatchObject({
      decision: "never",
      decidedAt: NOW,
      autoShows: 1,
      writtenBy: "tui",
    })
    expect(host.cleared()).toBe(1)
    expect(host.toasts).toHaveLength(1)
  })

  test("#given guide is selected #when applied #then the automatic showing is deferred and a toast is shown", async () => {
    // given
    const host = createHost({ select: async () => "guide" })

    // when
    await host.command.run()

    // then
    expect(host.writes).toHaveLength(1)
    expect(host.writes[0]?.nextEligibleAt).toBe(NOW + NUDGE_SNOOZE_MS)
    expect(host.writes[0]?.decision).toBe("none")
    expect(host.cleared()).toBe(1)
    expect(host.toasts).toHaveLength(1)
  })

  test("#given the dialog is dismissed #when no action is selected #then nothing is written or toasted", async () => {
    // given
    const host = createHost({ select: async () => undefined })

    // when
    await host.command.run()

    // then
    expect(host.writes).toEqual([])
    expect(host.toasts).toEqual([])
    expect(host.cleared()).toBe(0)
  })

  test("#given an unknown selection #when resolved #then nothing is written or toasted", async () => {
    // given
    const host = createHost({
      select: async () => "unknown" as NativeEditionNudgeAction,
    })

    // when
    await host.command.run()

    // then
    expect(host.writes).toEqual([])
    expect(host.toasts).toEqual([])
    expect(host.cleared()).toBe(0)
  })
})

describe("OpenCode 2 native command guards", () => {
  test("#given a modal dialog is open #when invoked #then no second dialog opens", async () => {
    // given
    const host = createHost()
    host.setMode("modal")

    // when
    const keyResult = host.command.run(undefined, keyEvent())
    await host.command.run()

    // then
    expect(keyResult).toBe(false)
    expect(host.choices).toEqual([])
    expect(host.toasts).toEqual([])
  })

  test("#given a pending key sequence #when invoked #then no dialog opens", async () => {
    // given
    const host = createHost()
    host.setPending(["ctrl+x"])

    // when
    const keyResult = host.command.run(undefined, keyEvent())
    await host.command.run()

    // then
    expect(keyResult).toBe(false)
    expect(host.choices).toEqual([])
  })

  test("#given autocomplete mode #when a key event arrives #then it is yielded without opening", async () => {
    // given
    const host = createHost()
    host.setMode("autocomplete")

    // when
    const keyResult = host.command.run(undefined, keyEvent())

    // then
    expect(keyResult).toBe(false)
    expect(host.choices).toEqual([])
  })

  test("#given the command is invoked twice while the dialog is pending #when the first resolves #then only one dialog and toast occur", async () => {
    // given
    const pending = Promise.withResolvers<NativeEditionNudgeAction | undefined>()
    const host = createHost({ select: () => pending.promise })

    // when
    const first = host.command.run()
    const second = host.command.run()
    pending.resolve("install")
    await Promise.all([first, second])

    // then
    expect(host.choices).toHaveLength(1)
    expect(host.toasts).toHaveLength(1)
  })

  test("#given the plugin is disposed while the dialog is pending #when a selection resolves #then it is ignored", async () => {
    // given
    const pending = Promise.withResolvers<NativeEditionNudgeAction | undefined>()
    const host = createHost({ select: () => pending.promise })
    const run = host.command.run()

    // when
    host.setActive(false)
    pending.resolve("never")
    await run

    // then
    expect(host.writes).toEqual([])
    expect(host.toasts).toEqual([])
    expect(host.cleared()).toBe(0)
  })

  test("#given the plugin is disposed #when invoked #then no dialog opens", async () => {
    // given
    const host = createHost()
    host.setActive(false)

    // when
    const keyResult = host.command.run(undefined, keyEvent())
    await host.command.run()

    // then
    expect(keyResult).toBe(false)
    expect(host.choices).toEqual([])
  })

  test("#given the route changes while the dialog is pending #when a selection resolves #then it is dropped and a later invocation works", async () => {
    // given
    const first = Promise.withResolvers<NativeEditionNudgeAction | undefined>()
    let selects = 0
    const host = createHost({
      select: () => {
        selects += 1
        return selects === 1 ? first.promise : Promise.resolve("install")
      },
    })
    const run = host.command.run()

    // when
    host.setGeneration(1)
    first.resolve("never")
    await run
    const writesAfterStale = host.writes.length
    const toastsAfterStale = host.toasts.length
    await host.command.run()

    // then
    expect(writesAfterStale).toBe(0)
    expect(toastsAfterStale).toBe(0)
    expect(host.choices).toHaveLength(2)
    expect(host.toasts).toHaveLength(1)
  })

  test("#given the dialog rejects #when active #then a warning is shown without writing state", async () => {
    // given
    const host = createHost({
      select: async () => {
        throw new Error("dialog unavailable")
      },
    })

    // when
    await host.command.run()

    // then
    expect(host.writes).toEqual([])
    expect(host.toasts).toEqual([expect.objectContaining({ variant: "warning" })])
  })
})
