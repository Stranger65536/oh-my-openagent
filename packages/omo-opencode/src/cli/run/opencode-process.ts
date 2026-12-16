import { execFile, spawn } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"
import { wrapNodeProcess } from "../../shared/spawn-with-windows-hide"

const windows = process.platform === "win32"
const exec = promisify(execFile)

export const windowsSystemPath = (tool: string) => join(process.env.SystemRoot ?? "C:\\Windows", "System32", tool)

export function spawnOwnedOpencode(
  binary: string,
  args: string[],
  output: { stdout: "ignore" | "pipe"; stderr: "inherit" | "ignore" },
) {
  const batch = windows && /\.(cmd|bat)$/i.test(binary)
  const child = spawn(
    batch ? windowsSystemPath("cmd.exe") : binary,
    batch ? ["/d", "/s", "/c", `""${binary}" ${args.join(" ")}"`] : args,
    {
      stdio: ["ignore", output.stdout, output.stderr],
      windowsHide: true,
      windowsVerbatimArguments: batch,
      detached: !windows,
    },
  )
  return Object.assign(wrapNodeProcess(child), { pid: child.pid })
}

export async function terminateOpencodeTree(pid: number): Promise<void> {
  try {
    if (windows) await exec(windowsSystemPath("taskkill.exe"), ["/pid", String(pid), "/t", "/f"], { windowsHide: true })
    else process.kill(-pid, "SIGKILL")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return
    if (windows) {
      try {
        process.kill(pid, 0)
      } catch (lookupError) {
        if ((lookupError as NodeJS.ErrnoException).code === "ESRCH") return
      }
    }
    throw error
  }
}
