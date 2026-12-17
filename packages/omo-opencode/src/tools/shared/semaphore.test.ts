import { describe, expect, test } from "bun:test"
import { Semaphore } from "./semaphore"

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("Expected the promise to reject")
}

describe("search process semaphore", () => {
  test("aborting a queued waiter rejects promptly and leaves both slots in use", async () => {
    // given
    const semaphore = new Semaphore(2)
    await semaphore.acquire()
    await semaphore.acquire()
    const controller = new AbortController()
    const waiting = semaphore.acquire(controller.signal)

    // when
    controller.abort(new Error("queued search cancelled"))
    const error = await rejection(waiting)

    // then
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe("queued search cancelled")
    semaphore.release()
    semaphore.release()
    await semaphore.acquire()
    semaphore.release()
  })

  test("aborting queued waiters does not leak a slot to a later waiter", async () => {
    // given
    const semaphore = new Semaphore(1)
    await semaphore.acquire()
    const firstController = new AbortController()
    const secondController = new AbortController()
    const first = semaphore.acquire(firstController.signal)
    const second = semaphore.acquire(secondController.signal)

    // when
    firstController.abort(new Error("first cancelled"))
    secondController.abort(new Error("second cancelled"))
    const firstError = await rejection(first)
    const secondError = await rejection(second)

    // then
    expect((firstError as Error).message).toBe("first cancelled")
    expect((secondError as Error).message).toBe("second cancelled")
    semaphore.release()
    await semaphore.acquire()
    semaphore.release()
  })

  test("rejects an already aborted acquire without consuming a slot", async () => {
    // given
    const semaphore = new Semaphore(1)
    const controller = new AbortController()
    controller.abort(new Error("already cancelled"))

    // when
    const error = await rejection(semaphore.acquire(controller.signal))

    // then
    expect((error as Error).message).toBe("already cancelled")
    await semaphore.acquire()
    semaphore.release()
  })
})
