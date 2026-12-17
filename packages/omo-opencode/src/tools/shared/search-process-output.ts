import type { SpawnedProcess } from "../../shared/bun-spawn-shim"
import { readProcessStream } from "../../shared/process-stream-reader"

export interface SearchProcessOutput {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new Error("Search aborted")
}

export async function collectSearchProcessOutput(
  proc: SpawnedProcess,
  timeoutMs: number,
  timeoutMessage: string,
  signal?: AbortSignal,
): Promise<SearchProcessOutput> {
  if (signal?.aborted) {
    proc.kill()
    throw abortReason(signal)
  }

  let cleanup = () => {}
  const interrupted = new Promise<never>((_, reject) => {
    const abort = () => {
      proc.kill()
      reject(abortReason(signal))
    }
    const id = setTimeout(() => {
      proc.kill()
      reject(new Error(timeoutMessage))
    }, timeoutMs)
    signal?.addEventListener("abort", abort, { once: true })
    cleanup = () => {
      clearTimeout(id)
      signal?.removeEventListener("abort", abort)
    }
    // #3919: Handle rejected exits here so timeout/abort cleanup cannot leak unhandled rejections.
    void proc.exited.then(cleanup, cleanup)
  })

  try {
    const output = (async () => {
      const stderrPromise = readProcessStream(proc.stderr).catch(getErrorMessage)
      const stdout = await readProcessStream(proc.stdout)
      const [exitCode, stderr] = await Promise.all([proc.exited, stderrPromise])
      return { stdout, stderr, exitCode }
    })()
    return await Promise.race([output, interrupted])
  } finally {
    cleanup()
  }
}
