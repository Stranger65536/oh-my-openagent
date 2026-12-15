// Repro-only diagnostic (never merged): a Windows process snapshot for flake root-causing.
import { spawn, spawnSync } from "node:child_process"
import { readdirSync } from "node:fs"
import { join } from "node:path"

export function procSnapshot(filter: string): string {
  if (process.platform !== "win32") return "[]"
  const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.Name -match '${filter}' } | Select-Object ProcessId,ParentProcessId,Name,CreationDate,ExecutablePath,CommandLine | ConvertTo-Json -Compress -Depth 3`
  const result = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  })
  return `${result.stdout ?? ""}${result.stderr ? ` STDERR ${result.stderr}` : ""}${result.error ? ` ERROR ${result.error}` : ""}`.trim()
}

export function tree(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      out.push(path)
      if (entry.isDirectory()) walk(path)
    }
  }
  try {
    walk(root)
  } catch (error) {
    out.push(`walk error ${String(error)}`)
  }
  return out
}

export function procSnapshotAsync(filter: string): Promise<string> {
  if (process.platform !== "win32") return Promise.resolve("[]")
  const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.Name -match '${filter}' } | Select-Object ProcessId,ParentProcessId,Name,CreationDate,CommandLine | ConvertTo-Json -Compress -Depth 3`
  return new Promise((resolve) => {
    const child = spawn(ps, ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true })
    let out = ""
    child.stdout.on("data", (chunk) => (out += String(chunk)))
    child.on("error", (error) => resolve(`ERROR ${error}`))
    child.on("close", () => resolve(out.trim()))
  })
}
