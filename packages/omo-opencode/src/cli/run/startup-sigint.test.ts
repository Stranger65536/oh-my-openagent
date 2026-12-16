import { expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"

const windows = process.platform === "win32"

async function interruptStartup(phase: "readiness" | "version") {
  const home = mkdtempSync(join(tmpdir(), "omo-cli-startup-sigint-"))
  const script = join(home, "serve.ts")
  const cli = fileURLToPath(new URL("../index.ts", import.meta.url))
  const receivedProbe = Promise.withResolvers<number>()
  const control = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      receivedProbe.resolve(Number(new URL(request.url).searchParams.get("port")))
      return new Response(null, { status: 204 })
    },
  })
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const selectedPort = reservation.port!
  await reservation.stop(true)
  writeFileSync(script, `
    const version = process.argv.includes("--version")
    if (version && ${JSON.stringify(phase)} === "readiness") {
      console.log("opencode v2.5.1")
      process.exit(0)
    }
    const port = version ? ${selectedPort} : Number(process.argv.at(-1))
    const reportProbe = () => fetch(${JSON.stringify(control.url.href)} + "?port=" + port)
    Bun.serve({
      port, hostname: "127.0.0.1",
      async fetch(request) {
        const route = new URL(request.url).pathname
        if (route === "/api/info") {
          await reportProbe()
          return await new Promise(() => {})
        }
        if (route === "/stop-fixture") setImmediate(() => process.exit(0))
        return new Response("still listening")
      },
    })
    if (version) await reportProbe()
    setTimeout(() => process.exit(1), 10000)
  `)
  const exec = `"${process.execPath}" "${script}"`
  writeFileSync(join(home, windows ? "opencode.cmd" : "opencode"),
    windows ? `@echo off\r\n${exec} %*\r\n` : `#!/bin/sh\nexec ${exec} "$@"\n`, { mode: 0o755 })
  const args = ["run", "--json", "--port", String(selectedPort), "--directory", home, "Never sent"]
  const child = Bun.spawn({
    cmd: windows
      ? [process.execPath, "-e", `process.on("message", () => process.emit("SIGINT")); await import(${JSON.stringify(cli)})`, ...args]
      : [process.execPath, cli, ...args],
    ipc: windows ? () => undefined : undefined,
    cwd: home,
    env: {
      ...process.env,
      PATH: `${home}${delimiter}${windows ? process.env.PATH ?? "" : "/usr/bin:/bin"}`,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      XDG_STATE_HOME: home,
      XDG_CACHE_HOME: home,
      TMPDIR: home,
      TMP: home,
      TEMP: home,
      OMO_DISABLE_POSTHOG: "1",
    },
    stdout: "ignore",
    stderr: "inherit",
  })
  const deadline = setTimeout(() => {
    receivedProbe.reject(new Error(`CLI did not reach the ${phase} probe`))
    child.kill("SIGKILL")
  }, 15_000)
  let port: number | undefined
  try {
    port = await receivedProbe.promise

    if (windows) child.send("interrupt")
    else child.kill("SIGINT")
    const exitCode = await new Promise<number>((resolve, reject) => {
      const stop = setTimeout(() => reject(new Error(`CLI did not exit after SIGINT during ${phase}`)), 4000)
      void child.exited.then(resolve, reject).finally(() => clearTimeout(stop))
    })

    const response = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(1000) })
      .catch(() => undefined)
    return { exitCode, listenerOpen: response !== undefined }
  } finally {
    clearTimeout(deadline)
    if (child.exitCode === null) child.kill("SIGKILL")
    await child.exited
    if (port) await fetch(`http://127.0.0.1:${port}/stop-fixture`, { signal: AbortSignal.timeout(1000) }).catch(() => null)
    await control.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}

it.skipIf(windows)("closes the detached POSIX server when SIGINT arrives during readiness", async () => {
  // given/when
  const result = await interruptStartup("readiness")
  // then
  expect(result).toEqual({ exitCode: 130, listenerOpen: false })
}, 21_000)

it("terminates a stalled version launcher when the CLI receives SIGINT", async () => {
  // given/when
  const result = await interruptStartup("version")
  // then
  expect(result).toEqual({ exitCode: 130, listenerOpen: false })
}, 21_000)
