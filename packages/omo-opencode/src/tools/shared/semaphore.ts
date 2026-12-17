/**
 * Simple counting semaphore to limit concurrent process execution.
 * Used to prevent multiple ripgrep processes from saturating CPU.
 */
export class Semaphore {
  private queue: (() => void)[] = []
  private running = 0

  constructor(private readonly max: number) {}

  async acquire(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.running < this.max) {
      this.running++
      return
    }
    return new Promise<void>((resolve, reject) => {
      const entry = () => {
        signal?.removeEventListener("abort", onAbort)
        this.running++
        resolve()
      }
      const onAbort = () => {
        const index = this.queue.indexOf(entry)
        if (index !== -1) this.queue.splice(index, 1)
        reject(signal?.reason)
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      this.queue.push(entry)
    })
  }

  release(): void {
    this.running--
    const next = this.queue.shift()
    if (next) next()
  }
}

/** Global semaphore limiting concurrent ripgrep processes to 2 */
export const rgSemaphore = new Semaphore(2)
