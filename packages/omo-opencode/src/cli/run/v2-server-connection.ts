import { execFile } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { getServerBasicAuthHeader } from "../../shared/opencode-server-auth"
import { isPortAvailable } from "../../shared/port-utils"
import { spawnOwnedOpencode, terminateOpencodeTree, windowsSystemPath } from "./opencode-process"
import { readV2ServerPid, V2HttpError, V2RunClient } from "./v2-http"

const STARTUP_TIMEOUT_MS = 15_000
const exec = promisify(execFile)
const windows = process.platform === "win32"

export class V2PortCollisionError extends Error {
  constructor(readonly port: number) {
    super(`A different process is listening on OpenCode port ${port}`)
  }
}

async function belongsToLauncher(pid: number, launcher: number, signal: AbortSignal): Promise<boolean> {
  if (pid === launcher) return true
  if (windows) {
    const powershell = windowsSystemPath("WindowsPowerShell/v1.0/powershell.exe")
    const command = `
      $ErrorActionPreference = 'Stop'
      $candidate = ${pid}
      while ($candidate -gt 0 -and $candidate -ne ${launcher}) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $candidate"
        if (!$proc -or $proc.ParentProcessId -eq $candidate) { exit 0 }
        $candidate = $proc.ParentProcessId
      }
      if ($candidate -eq ${launcher}) { 'owned' }
    `
    const { stdout } = await exec(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], {
      signal, windowsHide: true,
    })
    return stdout.trim() === "owned"
  }
  const { stdout } = await exec("ps", ["-o", "pgid=", "-p", String(pid)], { signal })
  return stdout.trim() === String(launcher)
}

export async function startV2Server(binary: string, options: { port: number; signal: AbortSignal }) {
  const { port, signal } = options
  const url = `http://127.0.0.1:${port}`
  const client = new V2RunClient(url, getServerBasicAuthHeader())
  signal.throwIfAborted()
  const child = spawnOwnedOpencode(binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    stdout: "ignore", stderr: "inherit",
  })
  const launcher = child.pid
  const probe = new AbortController()
  const startup = AbortSignal.any([signal, probe.signal, AbortSignal.timeout(STARTUP_TIMEOUT_MS)])
  let serverPid: number | undefined
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    const treePid = windows && child.exitCode !== null ? serverPid : launcher
    if (treePid !== undefined) await terminateOpencodeTree(treePid)
    await child.exited
  })()
  async function waitForOwnedListener() {
    for (;;) {
      let pid: number | undefined
      try {
        pid = await readV2ServerPid(client, startup)
      } catch (error) {
        startup.throwIfAborted()
        // Stock binds before it is ready and reports that window with HTTP 503.
        if ((error instanceof V2HttpError && error.status !== 503) || error instanceof SyntaxError) throw error
      }
      if (pid !== undefined && launcher !== undefined) {
        if (!(await belongsToLauncher(pid, launcher, startup)) || child.exitCode !== null) {
          throw new V2PortCollisionError(port)
        }
        serverPid = pid
        return
      }
      await delay(50, undefined, { signal: startup })
    }
  }
  try {
    await Promise.race([
      child.exited.then((code) => {
        throw new Error(`Failed to start server on port ${port}: OpenCode exited with code ${code}`)
      }),
      waitForOwnedListener(),
    ])
    return { client, server: { url, close } }
  } catch (error) {
    try {
      await close()
    } catch (closeError) {
      throw new AggregateError([error, closeError], `Failed to clean up OpenCode on port ${port}`, { cause: error })
    }
    signal.throwIfAborted()
    if (error instanceof V2PortCollisionError) throw error
    // A protected competing listener can reject discovery before giving us its PID.
    const portAvailable = await isPortAvailable(port, "127.0.0.1")
    signal.throwIfAborted()
    if (!portAvailable) throw new V2PortCollisionError(port)
    if (startup.aborted) throw new Error(`Timed out waiting for OpenCode V2 on port ${port}`, { cause: error })
    throw error
  } finally {
    probe.abort()
  }
}
