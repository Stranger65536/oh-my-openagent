import { delimiter, dirname, posix, win32 } from "node:path"
import { bunWhich } from "../../shared/bun-which-shim"
import { spawnOwnedOpencode, terminateOpencodeTree } from "./opencode-process"

const OPENCODE_COMMANDS = ["opencode", "opencode-desktop"] as const
const WINDOWS_SUFFIXES = ["", ".exe", ".cmd", ".bat", ".ps1"] as const
type PathTools = Pick<typeof posix, "delimiter" | "join">

function getCommandCandidates(platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return [...OPENCODE_COMMANDS]

  return OPENCODE_COMMANDS.flatMap((command) => WINDOWS_SUFFIXES.map((suffix) => `${command}${suffix}`))
}

function getPathTools(platform: NodeJS.Platform): PathTools {
  if (platform === "win32") return win32
  return posix
}

export function collectCandidateBinaryPaths(
  pathEnv: string | undefined,
  which: (command: string) => string | null | undefined = bunWhich,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const seen = new Set<string>()
  const candidates: string[] = []
  const commandCandidates = getCommandCandidates(platform)
  const pathTools = getPathTools(platform)

  const addCandidate = (binaryPath: string | undefined | null): void => {
    if (!binaryPath || seen.has(binaryPath)) return
    seen.add(binaryPath)
    candidates.push(binaryPath)
  }

  for (const command of commandCandidates) {
    addCandidate(which(command))
  }

  for (const entry of (pathEnv ?? "").split(pathTools.delimiter).filter(Boolean)) {
    for (const command of commandCandidates) {
      addCandidate(pathTools.join(entry, command))
    }
  }

  return candidates
}

export interface WorkingOpencodeBinary {
  path: string
  version: string
}

async function probeVersion(binaryPath: string, signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted()
  const child = spawnOwnedOpencode(binaryPath, ["--version"], { stdout: "pipe", stderr: "ignore" })
  const completed = Promise.all([child.exited, new Response(child.stdout).text()]).catch(() => undefined)
  const aborted = Promise.withResolvers<undefined>()
  const interrupt = () => aborted.resolve(undefined)
  signal?.addEventListener("abort", interrupt, { once: true })
  try {
    const result = await Promise.race([completed, aborted.promise])
    if (signal?.aborted) {
      if (child.pid !== undefined) {
        await terminateOpencodeTree(child.pid)
        await child.exited
      }
      signal.throwIfAborted()
    }
    if (result?.[0] === 0) return result[1].trim().replace(/^opencode v/, "")
  } finally {
    signal?.removeEventListener("abort", interrupt)
  }
}

interface BinarySearchOptions {
  signal?: AbortSignal
  probe?: typeof probeVersion
  which?: Parameters<typeof collectCandidateBinaryPaths>[1]
  platform?: NodeJS.Platform
}

export async function findWorkingOpencodeBinary(
  pathEnv: string | undefined = process.env.PATH,
  { signal, probe = probeVersion, which = bunWhich, platform = process.platform }: BinarySearchOptions = {},
): Promise<WorkingOpencodeBinary | undefined> {
  signal?.throwIfAborted()
  const candidates = collectCandidateBinaryPaths(pathEnv, which, platform)
  for (const candidate of candidates) {
    const version = await probe(candidate, signal)
    signal?.throwIfAborted()
    if (version !== undefined) return { path: candidate, version }
  }
}

export function buildPathWithBinaryFirst(pathEnv: string | undefined, binaryPath: string): string {
  const preferredDir = dirname(binaryPath)
  const existing = (pathEnv ?? "").split(delimiter).filter((entry) => entry.length > 0 && entry !== preferredDir)
  return [preferredDir, ...existing].join(delimiter)
}

export async function withWorkingOpencodePath<T>(
  startServer: (binary?: WorkingOpencodeBinary) => Promise<T>,
  signal?: AbortSignal,
  finder = findWorkingOpencodeBinary,
): Promise<T> {
  const originalPath = process.env.PATH
  const binary = await finder(originalPath, { signal })
  signal?.throwIfAborted()

  if (!binary) {
    return startServer()
  }

  process.env.PATH = buildPathWithBinaryFirst(originalPath, binary.path)
  try {
    return await startServer(binary)
  } finally {
    process.env.PATH = originalPath
  }
}
