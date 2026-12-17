import { describe, expect, test } from "bun:test"
import type { Toast, ToastOptions } from "@opencode/plugin/tui/context"

import { createTuiStartupToastGate } from "./tui-startup-toast-queue"

type PendingTimer = {
  readonly callback: () => void
  readonly runAt: number
  cancelled: boolean
}

function createClock() {
  let now = 0
  const timers: PendingTimer[] = []
  return {
    now: () => now,
    schedule: (callback: () => void, waitMs: number) => {
      const timer: PendingTimer = { callback, runAt: now + waitMs, cancelled: false }
      timers.push(timer)
      return timer as unknown as ReturnType<typeof setTimeout>
    },
    cancel: (handle: ReturnType<typeof setTimeout>) => {
      const timer = handle as unknown as PendingTimer
      timer.cancelled = true
    },
    advance: (ms: number) => {
      const target = now + ms
      while (true) {
        const due = timers
          .filter((timer) => !timer.cancelled && timer.runAt <= target)
          .sort((left, right) => left.runAt - right.runAt)[0]
        if (!due) break
        due.cancelled = true
        now = due.runAt
        due.callback()
      }
      now = target
    },
    advanceWithoutRunning: (ms: number) => {
      now += ms
    },
    pendingCount: () => timers.filter((timer) => !timer.cancelled).length,
  }
}

function createToastFixture() {
  const shown: ToastOptions[] = []
  const toast: Toast = {
    show: (options) => {
      shown.push(options)
    },
  }
  return { toast, shown }
}

const toastA: ToastOptions = { title: "A", message: "first", variant: "info", duration: 5_000 }
const toastB: ToastOptions = { title: "B", message: "second", variant: "info", duration: 8_000 }

describe("OpenCode 2 TUI startup toast gate", () => {
  test("#given the notice window #when startup toasts arrive #then they wait for the window and then show in order", () => {
    // given
    const clock = createClock()
    const fixture = createToastFixture()
    const errors: unknown[] = []
    const gate = createTuiStartupToastGate(fixture.toast, {
      delayMs: 15_250,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onError: (error) => errors.push(error),
    })

    // when
    gate.show(toastA)
    gate.show(toastB)

    // then
    expect(fixture.shown).toEqual([])
    clock.advance(15_249)
    expect(fixture.shown).toEqual([])
    clock.advance(1)
    expect(fixture.shown).toEqual([toastA])
    clock.advance(5_000 + 150 - 1)
    expect(fixture.shown).toEqual([toastA])
    clock.advance(1)
    expect(fixture.shown).toEqual([toastA, toastB])
    expect(errors).toEqual([])
    gate.dispose()
  })

  test("#given the notice window has elapsed #when a toast arrives #then it shows immediately and queues any overlap", () => {
    // given
    const clock = createClock()
    const fixture = createToastFixture()
    const gate = createTuiStartupToastGate(fixture.toast, {
      delayMs: 15_000,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onError: () => undefined,
    })

    // when
    clock.advanceWithoutRunning(20_000)
    gate.show(toastA)
    gate.show(toastB)

    // then
    expect(fixture.shown).toEqual([toastA])
    clock.advance(5_000 + 150)
    expect(fixture.shown).toEqual([toastA, toastB])
    gate.dispose()
  })

  test("#given a queued toast #when the gate is disposed #then the timer is cancelled and nothing shows", () => {
    // given
    const clock = createClock()
    const fixture = createToastFixture()
    const gate = createTuiStartupToastGate(fixture.toast, {
      delayMs: 1_000,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onError: () => undefined,
    })
    gate.show(toastA)

    // when
    expect(clock.pendingCount()).toBe(1)
    gate.dispose()
    gate.dispose()
    clock.advance(10_000)
    gate.show(toastB)
    clock.advance(10_000)

    // then
    expect(fixture.shown).toEqual([])
    expect(clock.pendingCount()).toBe(0)
  })

  test("#given a throwing host toast #when drained #then the error is reported and later queued toasts still show", () => {
    // given
    const clock = createClock()
    const shown: ToastOptions[] = []
    const errors: unknown[] = []
    const host: Toast = {
      show: (options) => {
        if (options.title === "A") throw new Error("toast gone")
        shown.push(options)
      },
    }
    const gate = createTuiStartupToastGate(host, {
      delayMs: 100,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onError: (error) => errors.push(error),
    })
    gate.show(toastA)
    gate.show(toastB)

    // when
    clock.advance(100)
    clock.advance(8_000 + 150)

    // then
    expect(errors).toHaveLength(1)
    expect(shown).toEqual([toastB])
    gate.dispose()
  })
})
