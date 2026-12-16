import { createOpencode as createOpencodeSdk, createOpencodeClient as createOpencodeClientSdk } from "@opencode-ai/sdk"
import { randomBytes } from "node:crypto"
import { createPaneAuthDirectory } from "@oh-my-opencode/tmux-core"
import pc from "picocolors"
import type { ServerConnection } from "./types"
import { getServerBasicAuthHeader, injectServerAuthIntoClient } from "../../shared/opencode-server-auth"
import { getAvailableServerPort, isPortAvailable, DEFAULT_SERVER_PORT } from "../../shared/port-utils"
import { withWorkingOpencodePath, type WorkingOpencodeBinary } from "./opencode-binary-resolver"
import { readV2ServerPid, isV2Version, V2RunClient } from "./v2-http"
import { startV2Server, V2PortCollisionError } from "./v2-server-connection"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"])
const ATTACH_PROBE_TIMEOUT_MS = 2_000

export type ServerConnectionOptions = {
  port?: number
  attach?: string
  signal: AbortSignal
  json?: boolean
}

type OpencodeServer<TClient> = {
  client: TClient
  server: {
    url: string
    close: () => void | Promise<void>
  }
}

export type ServerConnectionDeps<TClient> = {
  createOpencode: (
    options: { signal: AbortSignal; port: number; hostname: string },
    binary?: WorkingOpencodeBinary,
  ) => Promise<OpencodeServer<TClient>>
  createOpencodeClient: (options: { baseUrl: string }) => TClient
  probeAttach?: (baseUrl: string, signal: AbortSignal) => Promise<TClient | undefined>
  injectServerAuthIntoClient: (client: TClient) => void
  isPortAvailable: (port: number, hostname?: string) => Promise<boolean>
  getAvailableServerPort: (
    preferredPort?: number,
    hostname?: string,
  ) => Promise<{ port: number; wasAutoSelected: boolean }>
  withWorkingOpencodePath: (
    startServer: (binary?: WorkingOpencodeBinary) => Promise<OpencodeServer<TClient>>,
    signal: AbortSignal,
  ) => Promise<OpencodeServer<TClient>>
}

const defaultDeps: ServerConnectionDeps<ServerConnection["client"]> = {
  async createOpencode(options, binary) {
    if (binary && isV2Version(binary.version)) {
      return startV2Server(binary.path, options)
    }
    options.signal.throwIfAborted()
    return createOpencodeSdk(options)
  },
  createOpencodeClient: createOpencodeClientSdk,
  async probeAttach(baseUrl, signal) {
    const client = new V2RunClient(baseUrl, isLoopbackAttachUrl(baseUrl) ? getServerBasicAuthHeader() : undefined)
    const probeSignal = () => AbortSignal.any([signal, AbortSignal.timeout(ATTACH_PROBE_TIMEOUT_MS)])
    let v2Error: unknown
    try {
      const pid = await readV2ServerPid(client, probeSignal())
      signal.throwIfAborted()
      if (pid !== undefined) return client
    } catch (error) {
      signal.throwIfAborted()
      v2Error = error
    }
    const legacy = await client.hasLegacyHealth(probeSignal()).catch(() => false)
    signal.throwIfAborted()
    if (legacy) return undefined
    throw v2Error ?? new Error("Could not identify an OpenCode V1 or V2 server at the attach URL")
  },
  injectServerAuthIntoClient(client) {
    if (!(client instanceof V2RunClient)) injectServerAuthIntoClient(client)
  },
  isPortAvailable,
  getAvailableServerPort,
  withWorkingOpencodePath,
}

function isLoopbackAttachUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return LOOPBACK_HOSTS.has(parsed.hostname)
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error
    }
    return false
  }
}

function isPortStartFailure(error: unknown, port: number): boolean {
  if (error instanceof V2PortCollisionError) return error.port === port
  if (!(error instanceof Error)) {
    return false
  }

  return error.message.includes(`Failed to start server on port ${port}`)
}

function isPortRangeExhausted(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }

  return error.message.includes("No available port found in range")
}

async function startServer<TClient>(
  options: { signal: AbortSignal; port: number; log: typeof console.log },
  deps: ServerConnectionDeps<TClient>,
): Promise<{ client: TClient; cleanup: () => void | Promise<void> }> {
  const { signal, port } = options
  signal.throwIfAborted()
  // Without a password the spawned server accepts any local caller, including a web page on another
  // localhost port or a DNS-rebound name (its origin check allows both). A per-run random password,
  // inherited by the spawned server through process.env, closes that (omo#11367). A user-set value
  // is never replaced.
  const previousPassword = process.env.OPENCODE_SERVER_PASSWORD
  const generated = previousPassword === undefined || previousPassword === ""
  if (generated) {
    process.env.OPENCODE_SERVER_PASSWORD = randomBytes(32).toString("base64url")
  }
  const restorePassword = (): void => {
    if (!generated) return
    if (previousPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
    else process.env.OPENCODE_SERVER_PASSWORD = previousPassword
  }

  let started: OpencodeServer<TClient>
  let cleanupAuthDirectory: (() => void) | undefined
  try {
    cleanupAuthDirectory = createPaneAuthDirectory()
    started = await deps.withWorkingOpencodePath((binary) => {
      signal.throwIfAborted()
      const serverOptions = { signal, port, hostname: "127.0.0.1" }
      return binary ? deps.createOpencode(serverOptions, binary) : deps.createOpencode(serverOptions)
    }, signal)
  } catch (error) {
    try {
      cleanupAuthDirectory?.()
    } catch {
      // Preserve the startup error even if removing the channel also fails.
    } finally {
      restorePassword()
    }
    throw error
  }
  const { client, server } = started
  const releaseAuth = (serverFailed = false): void => {
    try {
      cleanupAuthDirectory?.()
    } catch (error) {
      if (!serverFailed) throw error
    } finally {
      restorePassword()
    }
  }
  const releaseServer = (): void | Promise<void> => {
    let closed: void | Promise<void>
    try {
      closed = server.close()
    } catch (error) {
      releaseAuth(true)
      throw error
    }
    if (closed) return closed.then(() => releaseAuth(), (error) => {
      releaseAuth(true)
      throw error
    })
    releaseAuth()
  }

  try {
    deps.injectServerAuthIntoClient(client)
  } catch (error) {
    try {
      await releaseServer()
    } catch {
      // The injection failure is the error the caller needs; release already ran every step.
    }
    throw error
  }
  options.log(pc.dim("Server listening at"), pc.cyan(server.url))
  return {
    client,
    cleanup: releaseServer,
  }
}

export async function createServerConnectionWithDeps<TClient>(
  options: ServerConnectionOptions,
  deps: ServerConnectionDeps<TClient>,
): Promise<{ client: TClient; cleanup: () => void | Promise<void> }> {
  const { port, attach, signal } = options
  const log = options.json ? console.error : console.log

  async function attachClient(baseUrl: string) {
    signal.throwIfAborted()
    const v2 = await deps.probeAttach?.(baseUrl, signal)
    if (v2 !== undefined) return { client: v2, cleanup: () => {} }
    const client = deps.createOpencodeClient({ baseUrl })
    if (isLoopbackAttachUrl(baseUrl)) deps.injectServerAuthIntoClient(client)
    return { client, cleanup: () => {} }
  }

  if (attach !== undefined) {
    log(pc.dim("Attaching to existing server at"), pc.cyan(attach))
    return attachClient(attach)
  }

  if (port !== undefined) {
    if (port < 1 || port > 65535) {
      throw new Error("Port must be between 1 and 65535")
    }

    const available = await deps.isPortAvailable(port, "127.0.0.1")

    if (available) {
      log(pc.dim("Starting server on port"), pc.cyan(port.toString()))
      try {
        return await startServer({ signal, port, log }, deps)
      } catch (error) {
        if (!isPortStartFailure(error, port)) {
          throw error
        }

        const stillAvailable = await deps.isPortAvailable(port, "127.0.0.1")
        if (stillAvailable) {
          throw error
        }

        log(pc.dim("Port"), pc.cyan(port.toString()), pc.dim("became occupied, attaching to existing server"))
        return attachClient(`http://127.0.0.1:${port}`)
      }
    }

    log(pc.dim("Port"), pc.cyan(port.toString()), pc.dim("is occupied, attaching to existing server"))
    return attachClient(`http://127.0.0.1:${port}`)
  }

  let selectedPort: number
  let wasAutoSelected: boolean
  try {
    const selected = await deps.getAvailableServerPort(DEFAULT_SERVER_PORT, "127.0.0.1")
    selectedPort = selected.port
    wasAutoSelected = selected.wasAutoSelected
  } catch (error) {
    if (!isPortRangeExhausted(error)) {
      throw error
    }

    const defaultPortIsAvailable = await deps.isPortAvailable(DEFAULT_SERVER_PORT, "127.0.0.1")
    if (defaultPortIsAvailable) {
      throw error
    }

    log(
      pc.dim("Port range exhausted, attaching to existing server on"),
      pc.cyan(DEFAULT_SERVER_PORT.toString()),
    )
    return attachClient(`http://127.0.0.1:${DEFAULT_SERVER_PORT}`)
  }

  if (wasAutoSelected) {
    log(pc.dim("Auto-selected port"), pc.cyan(selectedPort.toString()))
  } else {
    log(pc.dim("Starting server on port"), pc.cyan(selectedPort.toString()))
  }

  try {
    return await startServer({ signal, port: selectedPort, log }, deps)
  } catch (error) {
    if (!isPortStartFailure(error, selectedPort)) {
      throw error
    }

    const { port: retryPort } = await deps.getAvailableServerPort(selectedPort + 1, "127.0.0.1")
    log(pc.dim("Retrying server start on port"), pc.cyan(retryPort.toString()))
    return await startServer({ signal, port: retryPort, log }, deps)
  }
}

export async function createServerConnection(options: ServerConnectionOptions): Promise<ServerConnection> {
  return await createServerConnectionWithDeps(options, defaultDeps)
}
