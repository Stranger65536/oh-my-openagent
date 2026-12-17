import { describe, expect, it, mock } from "bun:test"
import { Writable } from "node:stream"
import type { SpawnOptions, SpawnedProcess } from "../../shared/bun-spawn-shim"
import { runRg, runRgCount } from "./cli"

function createTextStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text.length > 0) {
        controller.enqueue(new TextEncoder().encode(text))
      }
      controller.close()
    },
  })
}

function createSpawnedProcess(exited: Promise<number>, stdout = "", stderr = ""): SpawnedProcess {
  return {
    exitCode: null,
    exited,
    stdout: createTextStream(stdout),
    stderr: createTextStream(stderr),
    stdin: new Writable({
      write(_chunk, _encoding, callback) {
        callback()
      },
    }),
    pid: 3919,
    kill() {},
    ref() {},
    unref() {},
  }
}

describe("runRg", () => {
  it("#given mocked spawn rejection #when grep runs #then returns a structured error result", async () => {
    const spawnMock = mock((_command: string[], _options?: SpawnOptions): SpawnedProcess =>
      createSpawnedProcess(Promise.reject(new Error("spawn rejected"))),
    )

    const result = await runRg(
      { pattern: "needle", paths: ["."], timeout: 1000 },
      { path: "rg", backend: "rg" },
      spawnMock,
    )

    expect(result.matches).toEqual([])
    expect(result.totalMatches).toBe(0)
    expect(result.filesSearched).toBe(0)
    expect(result.truncated).toBe(false)
    expect(result.error).toContain("spawn rejected")
  })

  it("#given an aborted signal #when grep runs #then it does not spawn and reports the abort reason", async () => {
    const controller = new AbortController()
    controller.abort(new Error("grep stopped"))
    const spawnMock = mock((_command: string[], _options?: SpawnOptions): SpawnedProcess =>
      createSpawnedProcess(Promise.resolve(0)),
    )

    const result = await runRg(
      { pattern: "needle", paths: ["."], timeout: 1000, signal: controller.signal },
      { path: "rg", backend: "rg" },
      spawnMock,
    )

    expect(spawnMock).not.toHaveBeenCalled()
    expect(result).toMatchObject({ matches: [], error: "grep stopped" })
  })

  it("#given a running process #when the signal aborts #then it kills the process and reports the abort reason", async () => {
    const controller = new AbortController()
    const spawned = Promise.withResolvers<void>()
    let killed = false
    const hanging: SpawnedProcess = {
      exitCode: null,
      exited: new Promise<number>(() => {}),
      stdout: new ReadableStream<Uint8Array>({}),
      stderr: createTextStream(""),
      stdin: new Writable({
        write(_chunk, _encoding, callback) {
          callback()
        },
      }),
      pid: 3919,
      kill() {
        killed = true
      },
      ref() {},
      unref() {},
    }

    const run = runRg(
      { pattern: "needle", paths: ["."], timeout: 1000, signal: controller.signal },
      { path: "rg", backend: "rg" },
      () => {
        spawned.resolve()
        return hanging
      },
    )
    await spawned.promise
    controller.abort(new Error("grep cancelled"))
    const result = await run

    expect(killed).toBe(true)
    expect(result).toMatchObject({ matches: [], error: "grep cancelled" })
  })

  it("#given an aborted signal #when count runs #then it throws the abort reason", async () => {
    const controller = new AbortController()
    controller.abort(new Error("count stopped"))
    const spawnMock = mock((_command: string[], _options?: SpawnOptions): SpawnedProcess =>
      createSpawnedProcess(Promise.resolve(0)),
    )

    await expect(
      runRgCount(
        { pattern: "needle", paths: ["."], timeout: 1000, signal: controller.signal },
        { path: "rg", backend: "rg" },
        spawnMock,
      ),
    ).rejects.toThrow("Count search failed: count stopped")
    expect(spawnMock).not.toHaveBeenCalled()
  })
})
