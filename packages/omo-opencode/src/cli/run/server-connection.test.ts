import { describe, it, expect, mock, beforeEach, afterEach } from "bun:test"
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { buildPaneAuthEnvironmentArgs } from "../../../../tmux-core/src/tmux-utils/pane-command"
import {
  createServerConnection as connect,
  createServerConnectionWithDeps,
  type ServerConnectionDeps,
  type ServerConnectionOptions,
} from "./server-connection"
import { startV2Server } from "./v2-server-connection"
import { V2HttpError } from "./v2-http"

const originalConsole = globalThis.console
type TestClient = { session: Record<string, unknown>; baseUrl?: string }

const mockServerClose = mock(() => {})
const mockCreateOpencode = mock(() =>
  Promise.resolve({
    client: { session: {} },
    server: { url: "http://127.0.0.1:4096", close: mockServerClose },
  }),
)
const mockCreateOpencodeClient = mock((options?: { baseUrl?: string }) => ({
  session: {},
  baseUrl: options?.baseUrl,
}))
const mockIsPortAvailable = mock(() => Promise.resolve(true))
const mockGetAvailableServerPort = mock(() => Promise.resolve({ port: 4096, wasAutoSelected: false }))
const mockConsoleLog = mock(() => {})
const mockWithWorkingOpencodePath = mock((startServer: () => Promise<unknown>) => startServer())
const mockInjectServerAuthIntoClient = mock(() => {})

function createDeps(): ServerConnectionDeps<TestClient> {
  return {
    createOpencode: mockCreateOpencode,
    createOpencodeClient: mockCreateOpencodeClient,
    isPortAvailable: mockIsPortAvailable,
    getAvailableServerPort: mockGetAvailableServerPort,
    withWorkingOpencodePath: mockWithWorkingOpencodePath,
    injectServerAuthIntoClient: mockInjectServerAuthIntoClient,
  }
}

async function createServerConnection(options: ServerConnectionOptions) {
  return await createServerConnectionWithDeps(options, createDeps())
}

describe("public host discovery", () => {
  const cases = [403, 404, 405, "empty 401", "malformed 401", "stalled 401", "invalid identity", "timeout"] as const
  it.each([
    ...cases.flatMap((probe) => [
      { probe, version: "1.19.3", legacy: true, callerCancels: false },
      { probe, version: "2.5.1", legacy: false, callerCancels: false },
    ]),
    { probe: "stalled 401", version: "1.19.3", legacy: false, callerCancels: true },
  ] as const)("handles $probe with $version health (caller abort: $callerCancels)", async ({ probe, version, legacy, callerCancels }) => {
    // given
    const requests: string[] = []
    const releaseProbe = Promise.withResolvers<void>()
    const caller = new AbortController()
    const abortReason = new Error("Discovery cancelled by caller")
    const proxy = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const route = new URL(request.url).pathname
        requests.push(route)
        if (route === "/proxy/api/info") {
          if (typeof probe === "number") return new Response(null, { status: probe })
          if (probe === "empty 401" || probe === "malformed 401") {
            return new Response(probe === "empty 401" ? null : '{"broken":', {
              status: 401,
              headers: { "Content-Type": "application/json" },
            })
          }
          if (probe === "stalled 401") {
            return new Response(new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("{"))
              },
              async pull(controller) {
                await releaseProbe.promise
                controller.close()
              },
            }), { status: 401, headers: { "Content-Type": "application/json" } })
          }
          if (probe === "timeout") await releaseProbe.promise
          return Response.json({ version: "2.5.1" })
        }
        if (route === "/proxy/global/health") {
          if (callerCancels) caller.abort(abortReason)
          releaseProbe.resolve()
          return Response.json({ healthy: true, version })
        }
        if (route === "/proxy/session/ses_test") return Response.json({ id: "ses_test" })
        return new Response(null, { status: 404 })
      },
    })
    try {
      // when
      const signal = AbortSignal.any([caller.signal, AbortSignal.timeout(6000)])
      const connection = connect({ attach: new URL("/proxy", proxy.url).href, signal })

      // then
      if (callerCancels) {
        await expect(connection).rejects.toBe(abortReason)
      } else if (legacy) {
        const { client, cleanup } = await connection
        try {
          if (!("session" in client)) throw new Error("Expected the V1 SDK")
          expect((await client.session.get({ path: { id: "ses_test" } })).data?.id).toBe("ses_test")
        } finally {
          await cleanup()
        }
      } else if (probe === 403) {
        await expect(connection).rejects.toThrow("HTTP 403")
      } else if (probe === "empty 401" || probe === "malformed 401" || probe === "stalled 401") {
        await expect(connection).rejects.toBeInstanceOf(V2HttpError)
        await expect(connection).rejects.toMatchObject({
          status: 401,
          method: "GET",
          path: "info",
          message: expect.stringContaining("GET info returned HTTP 401"),
        })
      } else {
        await expect(connection).rejects.toThrow()
      }
      expect(requests.slice(0, 2)).toEqual(["/proxy/api/info", "/proxy/global/health"])
    } finally {
      releaseProbe.resolve()
      await proxy.stop(true)
    }
  }, 8000)
})

function makeV2Launcher(directory: string, listen: boolean, controlUrl?: string, firstInfoStatus = 200): string {
  const script = join(directory, "fixture.ts")
  writeFileSync(script, `
    if (process.argv.includes("--version")) {
      console.log("opencode v2.5.1")
      process.exit(0)
    }
    const port = Number(process.argv.at(-1))
    const controlUrl = ${JSON.stringify(controlUrl)}
    const listen = controlUrl
      ? await fetch(new URL("?port=" + port + "&pid=" + process.pid, controlUrl)).then(response => response.json())
      : ${listen}
    if (listen === "exit") process.exit(1)
    if (listen) {
      let infoStatus = ${firstInfoStatus}
      const server = Bun.serve({
        port, hostname: "127.0.0.1",
        fetch(request) {
          if (new URL(request.url).pathname === "/stop") setImmediate(() => process.exit(0))
          const status = infoStatus
          infoStatus = 200
          return Response.json({ version: "2.5.1", pid: process.pid, urls: [server.url.href] }, { status })
        },
      })
    }
    setTimeout(() => process.exit(1), 10000)
  `)
  const windows = process.platform === "win32"
  const launcher = join(directory, windows ? "opencode.cmd" : "opencode")
  const exec = `"${process.execPath}" "${script}"`
  writeFileSync(launcher, windows ? `@echo off\r\n${exec} %*\r\n` : `#!/bin/sh\nexec ${exec} "$@"\n`, { mode: 0o755 })
  return launcher
}

it("waits for an owned V2 listener that first returns HTTP 503", async () => {
  // given
  const home = mkdtempSync(join(tmpdir(), "omo-cli-readiness-"))
  const reserved = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = reserved.port!
  await reserved.stop(true)
  const launcher = makeV2Launcher(home, true, undefined, 503)
  let owned: Awaited<ReturnType<typeof startV2Server>> | undefined
  try {
    // when
    owned = await startV2Server(launcher, { port, signal: AbortSignal.timeout(5000) })

    // then
    expect(await owned.client.request("info")).toMatchObject({ version: "2.5.1" })
    await owned.server.close()
    await expect(fetch(`http://127.0.0.1:${port}/api/info`)).rejects.toThrow()
  } finally {
    await owned?.server.close()
    rmSync(home, { recursive: true, force: true })
  }
}, 9000)

it("refuses owned readiness when a different process answers the port", async () => {
  // given
  const home = mkdtempSync(join(tmpdir(), "omo-cli-foreign-"))
  const foreign = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => Response.json({ version: "2.5.1", pid: process.pid, urls: [] }),
  })
  const launcher = makeV2Launcher(home, false)
  let owned: Awaited<ReturnType<typeof startV2Server>> | undefined
  try {
    // when/then
    await expect(startV2Server(launcher, { port: foreign.port!, signal: AbortSignal.timeout(5000) }).then((value) => {
      owned = value
    })).rejects.toThrow("different process")
    expect((await fetch(new URL("/api/info", foreign.url))).ok).toBe(true)
  } finally {
    await owned?.server.close()
    await foreign.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}, 9000)

it.each([
  { mode: "automatic", protectedListener: false },
  { mode: "automatic", protectedListener: true },
  { mode: "explicit", protectedListener: true },
])("recovers a lost $mode port bind (protected listener: $protectedListener)", async ({ mode, protectedListener }) => {
  // given
  const home = mkdtempSync(join(tmpdir(), "omo-cli-port-race-"))
  const claimedPorts: number[] = []
  const reservation = mode === "explicit"
    ? Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
    : undefined
  const explicitPort = reservation?.port
  await reservation?.stop(true)
  const password = mode === "explicit" ? "fixture-current-run" : "fixture-other-run"
  const foreignAuth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  let stopForeign: (() => Promise<void>) | undefined
  const control = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const query = new URL(request.url).searchParams
      const port = Number(query.get("port"))
      const contenderPid = Number(query.get("pid"))
      claimedPorts.push(port)
      if (claimedPorts.length === 1) {
        const foreign = Bun.serve({
          hostname: "127.0.0.1", port,
          fetch(request) {
            if (protectedListener && request.headers.get("authorization") !== foreignAuth) {
              return new Response(null, { status: 401 })
            }
            if (mode === "explicit") {
              try {
                process.kill(contenderPid, 0)
                return new Promise<Response>(() => undefined)
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
              }
            }
            return Response.json({ version: "2.5.1", pid: process.pid, urls: [] })
          },
        })
        stopForeign = () => foreign.stop(true)
        return Response.json(mode === "explicit" ? "exit" : false)
      }
      return Response.json(true)
    },
  })
  makeV2Launcher(home, true, control.url.href)
  const module = fileURLToPath(new URL("./server-connection.ts", import.meta.url))
  const child = Bun.spawn({
    cmd: [process.execPath, "-e", `
      import { createServerConnection } from ${JSON.stringify(module)}
      const connection = await createServerConnection({
        signal: AbortSignal.timeout(10000), json: true, port: ${explicitPort},
      })
      try {
        if (!("request" in connection.client)) throw new Error("Expected a V2 client")
        const info = await connection.client.request("info")
        console.log(JSON.stringify({ pid: info.pid }))
      } finally {
        await connection.cleanup()
      }
    `],
    env: {
      ...process.env,
      OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_SERVER_PASSWORD: "fixture-current-run",
      PATH: `${home}${delimiter}${process.env.PATH ?? ""}`,
      TMPDIR: home,
      TMP: home,
      TEMP: home,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const deadline = setTimeout(() => child.kill("SIGKILL"), 10_500)
  try {
    // when
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])

    // then
    expect(exitCode, stderr).toBe(0)
    const connectedPid = JSON.parse(stdout).pid
    if (mode === "explicit") {
      expect(claimedPorts).toEqual([explicitPort])
      expect(connectedPid).toBe(process.pid)
    } else {
      expect(claimedPorts).toHaveLength(2)
      expect(claimedPorts[1]).toBeGreaterThan(claimedPorts[0]!)
      expect(connectedPid).not.toBe(process.pid)
      await expect(fetch(`http://127.0.0.1:${claimedPorts[1]}/api/info`)).rejects.toThrow()
    }
    const foreign = await fetch(`http://127.0.0.1:${claimedPorts[0]}/api/info`, { headers: { authorization: foreignAuth } })
    expect(await foreign.json()).toMatchObject({ pid: process.pid })
  } finally {
    clearTimeout(deadline)
    await stopForeign?.()
    await control.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}, 12_000)

it.skipIf(process.platform !== "win32")("closes the actual server behind a Windows cmd launcher", async () => {
  // given
  const home = mkdtempSync(join(tmpdir(), "omo cli wrapper "))
  const launcher = makeV2Launcher(home, true)
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = reservation.port!
  await reservation.stop(true)
  const url = `http://127.0.0.1:${port}`
  let owned: Awaited<ReturnType<typeof startV2Server>> | undefined
  try {
    owned = await startV2Server(launcher, { port, signal: AbortSignal.timeout(5000) })

    // when
    await owned.server.close()

    // then
    await expect(fetch(`${url}/api/info`, { signal: AbortSignal.timeout(1000) })).rejects.toThrow()
  } finally {
    await owned?.server.close()
    await fetch(`${url}/stop`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined)
    rmSync(home, { recursive: true, force: true })
  }
}, 9000)

describe("createServerConnection", () => {
  beforeEach(() => {
    mockCreateOpencode.mockClear()
    mockCreateOpencodeClient.mockClear()
    mockIsPortAvailable.mockClear()
    mockGetAvailableServerPort.mockClear()
    mockServerClose.mockClear()
    mockConsoleLog.mockClear()
    mockWithWorkingOpencodePath.mockClear()
    mockInjectServerAuthIntoClient.mockClear()
    globalThis.console = { ...console, log: mockConsoleLog } as typeof console
  })

  afterEach(() => {
    globalThis.console = originalConsole
  })

  describe("#given no OPENCODE_SERVER_PASSWORD (omo#11367)", () => {
    const savedPassword = process.env.OPENCODE_SERVER_PASSWORD

    beforeEach(() => {
      delete process.env.OPENCODE_SERVER_PASSWORD
    })

    afterEach(() => {
      if (savedPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
      else process.env.OPENCODE_SERVER_PASSWORD = savedPassword
    })

    it("#when omo run starts its own server #then the server is started with a generated password the client also uses", async () => {
      // given
      let passwordAtSpawn: string | undefined
      mockCreateOpencode.mockImplementationOnce(() => {
        passwordAtSpawn = process.env.OPENCODE_SERVER_PASSWORD
        return Promise.resolve({
          client: { session: {} },
          server: { url: "http://127.0.0.1:4096", close: mockServerClose },
        })
      })
      let passwordAtInject: string | undefined
      mockInjectServerAuthIntoClient.mockImplementationOnce(() => {
        passwordAtInject = process.env.OPENCODE_SERVER_PASSWORD
      })

      // when
      const result = await createServerConnection({ signal: new AbortController().signal })

      // then
      expect(passwordAtSpawn?.length ?? 0).toBeGreaterThanOrEqual(32)
      expect(passwordAtInject === passwordAtSpawn).toBe(true)
      const passwordFile = buildPaneAuthEnvironmentArgs()
        .find((arg) => arg.startsWith("OPENCODE_SERVER_PASSWORD_FILE="))
        ?.slice("OPENCODE_SERVER_PASSWORD_FILE=".length)
      expect(passwordFile !== undefined).toBe(true)
      if (!passwordFile) throw new Error("missing private password file")
      if (process.platform !== "win32") {
        expect(statSync(passwordFile).mode & 0o777).toBe(0o600)
        expect(statSync(dirname(passwordFile)).mode & 0o777).toBe(0o700)
      }
      result.cleanup()
      expect(existsSync(passwordFile)).toBe(false)
      expect(existsSync(dirname(passwordFile))).toBe(false)
      expect(process.env.OPENCODE_SERVER_PASSWORD_FILE).toBeUndefined()
    })

    it("#when injecting auth into the client throws #then the server is closed and no generated password is left behind", async () => {
      // given
      let passwordFile: string | undefined
      mockInjectServerAuthIntoClient.mockImplementationOnce(() => {
        passwordFile = buildPaneAuthEnvironmentArgs()
          .find((arg) => arg.startsWith("OPENCODE_SERVER_PASSWORD_FILE="))
          ?.slice("OPENCODE_SERVER_PASSWORD_FILE=".length)
        throw new Error("incompatible client")
      })
      mockServerClose.mockImplementationOnce(() => {
        throw new Error("close also failed")
      })

      // when
      const attempt = createServerConnection({ signal: new AbortController().signal })

      // then
      await expect(attempt).rejects.toThrow("incompatible client")
      expect(mockServerClose).toHaveBeenCalledTimes(1)
      expect(process.env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
      expect(passwordFile !== undefined).toBe(true)
      if (!passwordFile) throw new Error("missing pending password file")
      expect(existsSync(dirname(passwordFile))).toBe(false)
    })

    it("#when closing the server throws during cleanup #then the generated password is still restored and the close error is rethrown", async () => {
      // given
      const result = await createServerConnection({ signal: new AbortController().signal })
      const passwordFile = buildPaneAuthEnvironmentArgs()
        .find((arg) => arg.startsWith("OPENCODE_SERVER_PASSWORD_FILE="))
        ?.slice("OPENCODE_SERVER_PASSWORD_FILE=".length)
      expect(process.env.OPENCODE_SERVER_PASSWORD).toBeDefined()
      mockServerClose.mockImplementationOnce(() => {
        throw new Error("close failed")
      })

      // when
      const cleanup = () => result.cleanup()

      // then
      expect(cleanup).toThrow("close failed")
      expect(process.env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
      expect(passwordFile !== undefined).toBe(true)
      if (!passwordFile) throw new Error("missing pending password file")
      expect(existsSync(dirname(passwordFile))).toBe(false)
    })

    it("#when the own server fails to start and omo attaches instead #then no generated password is left behind", async () => {
      // given
      mockIsPortAvailable
        .mockImplementationOnce(() => Promise.resolve(true))
        .mockImplementationOnce(() => Promise.resolve(false))
      mockCreateOpencode.mockImplementationOnce(() => Promise.reject(new Error("Failed to start server on port 4100")))

      // when
      const result = await createServerConnection({ port: 4100, signal: new AbortController().signal })

      // then
      expect(mockCreateOpencodeClient).toHaveBeenCalledWith({ baseUrl: "http://127.0.0.1:4100" })
      expect(process.env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
      result.cleanup()
    })
  })

  it("#given a user-set OPENCODE_SERVER_PASSWORD #when omo run starts its own server #then that password is kept (omo#11367)", async () => {
    // given
    const savedPassword = process.env.OPENCODE_SERVER_PASSWORD
    process.env.OPENCODE_SERVER_PASSWORD = "user-chosen"
    let passwordAtSpawn: string | undefined
    mockCreateOpencode.mockImplementationOnce(() => {
      passwordAtSpawn = process.env.OPENCODE_SERVER_PASSWORD
      return Promise.resolve({
        client: { session: {} },
        server: { url: "http://127.0.0.1:4096", close: mockServerClose },
      })
    })

    try {
      // when
      const result = await createServerConnection({ signal: new AbortController().signal })

      // then
      expect(passwordAtSpawn).toBe("user-chosen")
      result.cleanup()
    } finally {
      if (savedPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
      else process.env.OPENCODE_SERVER_PASSWORD = savedPassword
    }
  })

  it("attach mode injects auth only for loopback URLs", async () => {
    // given
    const signal = new AbortController().signal

    // when
    const localhostResult = await createServerConnection({ attach: "http://localhost:8080", signal })
    const loopbackResult = await createServerConnection({ attach: "http://127.0.0.1:8080", signal })
    const anyBindResult = await createServerConnection({ attach: "http://0.0.0.0:8080", signal })
    const remoteResult = await createServerConnection({ attach: "https://example.com", signal })

    // then
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith({ baseUrl: "http://localhost:8080" })
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith({ baseUrl: "http://127.0.0.1:8080" })
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith({ baseUrl: "http://0.0.0.0:8080" })
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith({ baseUrl: "https://example.com" })
    expect(mockInjectServerAuthIntoClient).toHaveBeenCalledTimes(3)
    expect(mockInjectServerAuthIntoClient).toHaveBeenNthCalledWith(1, localhostResult.client)
    expect(mockInjectServerAuthIntoClient).toHaveBeenNthCalledWith(2, loopbackResult.client)
    expect(mockInjectServerAuthIntoClient).toHaveBeenNthCalledWith(3, anyBindResult.client)
    expect(mockInjectServerAuthIntoClient).not.toHaveBeenCalledWith(remoteResult.client)
    expect(mockWithWorkingOpencodePath).not.toHaveBeenCalled()
    localhostResult.cleanup()
    loopbackResult.cleanup()
    anyBindResult.cleanup()
    remoteResult.cleanup()
    expect(mockServerClose).not.toHaveBeenCalled()
  })

  it("attach mode skips auth injection for invalid attach URLs", async () => {
    // given
    const signal = new AbortController().signal
    const attachUrl = "not-a-url"

    // when
    const result = await createServerConnection({ attach: attachUrl, signal })

    // then
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith({ baseUrl: attachUrl })
    expect(mockInjectServerAuthIntoClient).not.toHaveBeenCalled()
    result.cleanup()
    expect(mockServerClose).not.toHaveBeenCalled()
  })

  it("attach mode returns client with no-op cleanup", async () => {
    // given
    const signal = new AbortController().signal
    const attachUrl = "http://localhost:8080"

    // when
    const result = await createServerConnection({ attach: attachUrl, signal })

    // then
    expect(result.client).toBeDefined()
    expect(result.cleanup).toBeDefined()
    result.cleanup()
    expect(mockServerClose).not.toHaveBeenCalled()
  })

  it("explicit port starts server when port is available", async () => {
    // given
    const signal = new AbortController().signal
    const port = 8080
    mockIsPortAvailable.mockResolvedValueOnce(true)

    // when
    const result = await createServerConnection({ port, signal })

    // then
    expect(mockIsPortAvailable).toHaveBeenCalledWith(8080, "127.0.0.1")
    expect(mockWithWorkingOpencodePath).toHaveBeenCalledTimes(1)
    expect(mockCreateOpencode).toHaveBeenCalledWith({ signal, port: 8080, hostname: "127.0.0.1" })
    expect(mockCreateOpencodeClient).not.toHaveBeenCalled()
    expect(result.client).toBeDefined()
    expect(result.cleanup).toBeDefined()
    result.cleanup()
    expect(mockServerClose).toHaveBeenCalled()
  })

  it("explicit port attaches when start fails because port became occupied", async () => {
    // given
    const signal = new AbortController().signal
    const port = 8080
    mockIsPortAvailable.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    mockCreateOpencode.mockRejectedValueOnce(new Error("Failed to start server on port 8080"))

    // when
    const result = await createServerConnection({ port, signal })

    // then
    expect(mockIsPortAvailable).toHaveBeenNthCalledWith(1, 8080, "127.0.0.1")
    expect(mockIsPortAvailable).toHaveBeenNthCalledWith(2, 8080, "127.0.0.1")
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith({ baseUrl: "http://127.0.0.1:8080" })
    result.cleanup()
    expect(mockServerClose).not.toHaveBeenCalled()
  })

  it("explicit port attaches when port is occupied", async () => {
    // given
    const signal = new AbortController().signal
    const port = 8080
    mockIsPortAvailable.mockResolvedValueOnce(false)

    // when
    const result = await createServerConnection({ port, signal })

    // then
    expect(mockIsPortAvailable).toHaveBeenCalledWith(8080, "127.0.0.1")
    expect(mockCreateOpencode).not.toHaveBeenCalled()
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith({ baseUrl: "http://127.0.0.1:8080" })
    expect(result.client).toBeDefined()
    expect(result.cleanup).toBeDefined()
    result.cleanup()
    expect(mockServerClose).not.toHaveBeenCalled()
  })

  it("auto mode uses getAvailableServerPort", async () => {
    // given
    const signal = new AbortController().signal
    mockGetAvailableServerPort.mockResolvedValueOnce({ port: 4100, wasAutoSelected: true })

    // when
    const result = await createServerConnection({ signal })

    // then
    expect(mockGetAvailableServerPort).toHaveBeenCalledWith(4096, "127.0.0.1")
    expect(mockWithWorkingOpencodePath).toHaveBeenCalledTimes(1)
    expect(mockCreateOpencode).toHaveBeenCalledWith({ signal, port: 4100, hostname: "127.0.0.1" })
    expect(mockCreateOpencodeClient).not.toHaveBeenCalled()
    expect(result.client).toBeDefined()
    expect(result.cleanup).toBeDefined()
    result.cleanup()
    expect(mockServerClose).toHaveBeenCalled()
  })

  it("auto mode retries on next port when initial start fails", async () => {
    // given
    const signal = new AbortController().signal
    mockGetAvailableServerPort
      .mockResolvedValueOnce({ port: 4096, wasAutoSelected: false })
      .mockResolvedValueOnce({ port: 4097, wasAutoSelected: true })

    mockCreateOpencode.mockRejectedValueOnce(new Error("Failed to start server on port 4096")).mockResolvedValueOnce({
      client: { session: {} },
      server: { url: "http://127.0.0.1:4097", close: mockServerClose },
    })

    // when
    const result = await createServerConnection({ signal })

    // then
    expect(mockGetAvailableServerPort).toHaveBeenNthCalledWith(1, 4096, "127.0.0.1")
    expect(mockGetAvailableServerPort).toHaveBeenNthCalledWith(2, 4097, "127.0.0.1")
    expect(mockCreateOpencode).toHaveBeenNthCalledWith(1, { signal, port: 4096, hostname: "127.0.0.1" })
    expect(mockCreateOpencode).toHaveBeenNthCalledWith(2, { signal, port: 4097, hostname: "127.0.0.1" })
    result.cleanup()
    expect(mockServerClose).toHaveBeenCalledTimes(1)
  })

  it("auto mode attaches to default server when port range is exhausted", async () => {
    // given
    const signal = new AbortController().signal
    mockGetAvailableServerPort.mockRejectedValueOnce(new Error("No available port found in range 4097-4116"))
    mockIsPortAvailable.mockResolvedValueOnce(false)

    // when
    const result = await createServerConnection({ signal })

    // then
    expect(mockGetAvailableServerPort).toHaveBeenCalledWith(4096, "127.0.0.1")
    expect(mockIsPortAvailable).toHaveBeenCalledWith(4096, "127.0.0.1")
    expect(mockCreateOpencodeClient).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:4096",
    })
    expect(mockCreateOpencode).not.toHaveBeenCalled()
    result.cleanup()
    expect(mockServerClose).not.toHaveBeenCalled()
  })

  it("invalid port throws error", async () => {
    // given
    const signal = new AbortController().signal

    // when & then
    await expect(createServerConnection({ port: 0, signal })).rejects.toThrow("Port must be between 1 and 65535")
    await expect(createServerConnection({ port: -1, signal })).rejects.toThrow("Port must be between 1 and 65535")
    await expect(createServerConnection({ port: 99999, signal })).rejects.toThrow("Port must be between 1 and 65535")
  })

  it("cleanup calls server.close for owned server", async () => {
    // given
    const signal = new AbortController().signal
    mockIsPortAvailable.mockResolvedValueOnce(true)

    // when
    const result = await createServerConnection({ port: 8080, signal })
    result.cleanup()

    // then
    expect(mockServerClose).toHaveBeenCalledTimes(1)
  })

  it("cleanup is no-op for attached server", async () => {
    // given
    const signal = new AbortController().signal
    const attachUrl = "http://localhost:8080"

    // when
    const result = await createServerConnection({ attach: attachUrl, signal })
    result.cleanup()

    // then
    expect(mockServerClose).not.toHaveBeenCalled()
  })

  it("fresh server start injects auth into client", async () => {
    // given
    const signal = new AbortController().signal
    mockIsPortAvailable.mockResolvedValueOnce(true)

    // when
    const result = await createServerConnection({ port: 8080, signal })

    // then
    expect(mockInjectServerAuthIntoClient).toHaveBeenCalledTimes(1)
    expect(mockInjectServerAuthIntoClient).toHaveBeenCalledWith(result.client)
    result.cleanup()
    expect(mockServerClose).toHaveBeenCalled()
  })
})
