import type { Plugin } from "@opencode/plugin"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"

export type TestBusEvent = {
  readonly type: string
  readonly data?: unknown
  readonly id?: string
  readonly location?: { directory?: string; workspaceID?: string }
  readonly [key: string]: unknown
}

type Subscriber = {
  types: readonly string[] | undefined
  queue: Array<{ event: TestBusEvent; delivered: PromiseWithResolvers<void> }>
  wake?: () => void
  closed: boolean
}

export type EventBusTestHostOptions = {
  readonly directory?: string
  readonly workspaceID?: string
  readonly timeoutMs?: number
}

export function createEventBusTestHost(options: EventBusTestHostOptions = {}) {
  const subscribers = new Set<Subscriber>()
  const requestedTypes: Array<readonly string[] | undefined> = []
  let sequence = 0
  const timeoutMs = options.timeoutMs ?? 2_000

  const wake = (subscriber: Subscriber) => {
    const resolve = subscriber.wake
    subscriber.wake = undefined
    resolve?.()
  }

  const matches = (subscriber: Subscriber, type: string) => !subscriber.types || subscriber.types.includes(type)

  const createEvent = (event: TestBusEvent): TestBusEvent => {
    const location =
      event.location ??
      (options.directory === undefined
        ? undefined
        : {
            directory: options.directory,
            ...(options.workspaceID === undefined ? {} : { workspaceID: options.workspaceID }),
          })
    return { ...event, id: event.id ?? `evt_${++sequence}`, ...(location ? { location } : {}) }
  }

  const push = (subscriber: Subscriber, event: TestBusEvent): Promise<void> => {
    if (subscriber.closed) return Promise.resolve()
    const delivered = Promise.withResolvers<void>()
    subscriber.queue.push({ event, delivered })
    wake(subscriber)
    return delivered.promise
  }

  const subscribe = ({ types, signal }: { types?: readonly string[]; signal?: AbortSignal } = {}) => {
    requestedTypes.push(types ?? [])
    const subscriber: Subscriber = { types, queue: [], closed: false }
    subscribers.add(subscriber)
    const abort = () => {
      subscriber.closed = true
      wake(subscriber)
    }
    if (signal?.aborted) subscriber.closed = true
    else signal?.addEventListener("abort", abort, { once: true })
    return (async function* () {
      try {
        while (!subscriber.closed) {
          if (subscriber.queue.length === 0) {
            await new Promise<void>((resolve) => {
              subscriber.wake = resolve
              if (subscriber.closed) resolve()
            })
          }
          while (subscriber.queue.length > 0 && !subscriber.closed) {
            const item = subscriber.queue.shift()
            if (!item) break
            yield item.event
            item.delivered.resolve()
          }
        }
      } finally {
        signal?.removeEventListener("abort", abort)
        subscribers.delete(subscriber)
      }
    })()
  }

  const emit = async (event: TestBusEvent): Promise<void> => {
    const emitted = createEvent(event)
    const deliveries = [...subscribers]
      .filter((subscriber) => matches(subscriber, event.type))
      .map((subscriber) => push(subscriber, emitted))
    if (deliveries.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(deliveries),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`event ${event.type} was not processed`)), timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    event: unsafeTestValue<Plugin.Context["event"]>({ subscribe }),
    subscribe,
    requestedTypes,
    emit,
    emitAndWait: (event: TestBusEvent, location?: TestBusEvent["location"]) =>
      emit(location ? { ...event, location } : event),
    subscriberCount: () => subscribers.size,
    listenerCount: () => subscribers.size,
    subscriberTypes: () => [...subscribers].map((subscriber) => [...(subscriber.types ?? [])]),
  }
}
