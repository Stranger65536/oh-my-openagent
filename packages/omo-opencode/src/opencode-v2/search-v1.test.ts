import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Writable } from "node:stream"
import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import type { SpawnOptions, SpawnedProcess } from "../shared/bun-spawn-shim"
import { runRg } from "../tools/grep/cli"
import { collectSearchProcessOutput } from "../tools/shared/search-process-output"
import { assertSearchPermissions, resolveSearchPath, type SearchPermission } from "./search-permission"
import { runV1Search, type SearchV1Deps } from "./search-v1"

type AssertInput = Parameters<Plugin.Context["permission"]["assert"]>[0]

function createTextStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text.length > 0) controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

function createProcess(options: { exitCode?: number; stdout?: string; stderr?: string } = {}): SpawnedProcess {
  const exitCode = options.exitCode ?? 0
  return {
    exitCode,
    exited: Promise.resolve(exitCode),
    stdout: createTextStream(options.stdout ?? ""),
    stderr: createTextStream(options.stderr ?? ""),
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

function hangingProcess(onKill: () => void): SpawnedProcess {
  return {
    exitCode: null,
    exited: new Promise<number>(() => {}),
    stdout: new ReadableStream<Uint8Array>({}),
    stderr: createTextStream(""),
    stdin: new Writable({
      write(_chunk, _encoding, callback) {
        callback()
      },
    }),
    pid: 3920,
    kill: onKill,
    ref() {},
    unref() {},
  }
}

function context(signal = new AbortController().signal): ToolContext {
  return {
    signal,
    sessionID: "ses_search",
    agent: "build",
    messageID: "msg_search",
    id: "call_search",
    progress: async () => {},
  } as ToolContext
}

function permissionRecorder(deny?: (input: AssertInput) => Error | undefined): {
  permission: SearchPermission
  calls: AssertInput[]
} {
  const calls: AssertInput[] = []
  return {
    calls,
    permission: {
      async assert(input) {
        calls.push(input)
        const denial = deny?.(input)
        if (denial) throw denial
      },
    },
  }
}

const cli = { path: "rg", backend: "rg" as const }

function fakeDeps(
  handler: (command: string[], options?: SpawnOptions) => SpawnedProcess,
  calls: { command: string[]; options?: SpawnOptions }[] = [],
): SearchV1Deps {
  return {
    resolveCli: async () => cli,
    spawner: (command, options) => {
      calls.push({ command, options })
      return handler(command, options)
    },
  }
}

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

describe("search permission parity", () => {
  test("resolves paths with home expansion and platform path rules", () => {
    const home = resolve("/home/search-user")
    expect(resolveSearchPath("/workspace", "~", home)).toBe(home)
    expect(resolveSearchPath("/workspace", "~/notes", home)).toBe(join(home, "notes"))
    expect(resolveSearchPath("/workspace", "samples", home)).toBe(resolve("/workspace", "samples"))
  })

  test("asserts external_directory before the glob/grep action with native metadata and source", async () => {
    const root = tempDir("omo-search-perm-")
    const project = join(root, "project")
    const external = join(root, "external")
    const nested = join(external, "nested")
    const file = join(nested, "match.txt")
    mkdirSync(project, { recursive: true })
    mkdirSync(join(external, ".git"), { recursive: true })
    mkdirSync(nested, { recursive: true })
    writeFileSync(file, "needle\n")
    const { permission, calls } = permissionRecorder()

    await assertSearchPermissions({
      name: "grep",
      pattern: "needle",
      path: file,
      include: "*.txt",
      limit: 100,
      searchPath: file,
      location: { directory: project, projectDirectory: project },
      context: context(),
      permission,
    })

    expect(calls.map((call) => call.action)).toEqual(["external_directory", "grep"])
    const boundary = calls[0]!
    expect(boundary.resources).toEqual([`${nested.replaceAll("\\", "/")}/*`])
    expect(boundary.save).toEqual([`${external.replaceAll("\\", "/")}/*`])
    expect(calls[1]).toMatchObject({
      sessionID: "ses_search",
      agent: "build",
      action: "grep",
      resources: ["needle"],
      save: ["*"],
      metadata: { root: ".", path: file, include: "*.txt", limit: 100 },
      source: { type: "tool", messageID: "msg_search", id: "call_search" },
    })
  })

  test("treats paths inside the working directory or project as internal", async () => {
    const root = tempDir("omo-search-internal-")
    const project = join(root, "project")
    const nested = join(project, "packages", "app")
    mkdirSync(nested, { recursive: true })
    const { permission, calls } = permissionRecorder()

    await assertSearchPermissions({
      name: "glob",
      pattern: "*.ts",
      path: "packages",
      hidden: true,
      limit: 100,
      searchPath: join(project, "packages"),
      location: { directory: nested, projectDirectory: project },
      context: context(),
      permission,
    })

    expect(calls.map((call) => call.action)).toEqual(["glob"])
    expect(calls[0]).toMatchObject({
      resources: ["*.ts"],
      save: ["*"],
      metadata: { root: "packages", path: "packages", hidden: true, limit: 100 },
    })
  })

  test("propagates a permission denial before any search execution", async () => {
    const root = tempDir("omo-search-deny-")
    const denial = new Error("Permission denied: grep")
    const { permission, calls } = permissionRecorder((input) => (input.action === "grep" ? denial : undefined))
    let spawned = false
    await expect(
      runV1Search({
        name: "grep",
        args: { pattern: "needle", path: "." },
        location: { directory: root },
        context: context(),
        permission,
        deps: fakeDeps(() => {
          spawned = true
          return createProcess({ stdout: "never\n" })
        }),
      }),
    ).rejects.toBe(denial)
    expect(spawned).toBe(false)
    expect(calls.map((call) => call.action)).toEqual(["grep"])
  })
})

describe("V1 search execution", () => {
  test("returns more than the native 100 grep matches with V1 flags and formatting", async () => {
    const root = tempDir("omo-search-many-")
    const file = join(root, "dense.txt")
    const lines = Array.from({ length: 130 }, (_, index) => `${file}:${index + 1}: needle ${index + 1}`).join("\n")
    const spawns: { command: string[]; options?: SpawnOptions }[] = []
    const { permission } = permissionRecorder()

    const content = await runV1Search({
      name: "grep",
      args: { pattern: "needle", path: ".", output_mode: "content" },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(() => createProcess({ stdout: lines }), spawns),
    })

    expect(content).toStartWith("Found 130 match(es) in 1 file(s)\n\n")
    expect(content).toContain(`  ${130}: needle 130`)
    expect(spawns).toHaveLength(1)
    const command = spawns[0]!.command
    expect(command).toContain("--no-follow")
    expect(command).toContain("--max-depth=20")
    expect(command).toContain("--max-filesize=10M")
    expect(command).toContain("--max-count=500")
    expect(command).toContain("--max-columns=1000")
    expect(command).toContain("--no-messages")
    expect(command).toContain("--")
    expect(command).toContain("needle")
    expect(command).toContain(root)
  })

  test("applies V1 head_limit, count and files modes", async () => {
    const root = tempDir("omo-search-modes-")
    const first = join(root, "a.txt")
    const second = join(root, "b.txt")
    const { permission } = permissionRecorder()

    const contentSpawns: { command: string[] }[] = []
    const content = await runV1Search({
      name: "grep",
      args: { pattern: "needle", output_mode: "content", head_limit: 2 },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(
        () =>
          createProcess({
            stdout: [`${first}:1:one`, `${first}:2:two`, `${second}:1:three`].join("\n"),
          }),
        contentSpawns,
      ),
    })
    expect(content).toBe(
      `Found 2 match(es) in 1 file(s)\n[Output truncated due to size limit]\n\n${first}\n  1: one\n  2: two\n`,
    )

    const filesSpawns: { command: string[] }[] = []
    const files = await runV1Search({
      name: "grep",
      args: { pattern: "needle", output_mode: "files_with_matches" },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(() => createProcess({ stdout: `${first}\n${second}\n` }), filesSpawns),
    })
    expect(filesSpawns[0]!.command).toContain("--files-with-matches")
    expect(files).toBe(`Found 2 match(es) in 2 file(s)\n\n${first}\n\n${second}\n`)

    const countSpawns: { command: string[] }[] = []
    const count = await runV1Search({
      name: "grep",
      args: { pattern: "needle", output_mode: "count", head_limit: 1 },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(() => createProcess({ stdout: `${first}:3\n${second}:1\n` }), countSpawns),
    })
    expect(countSpawns[0]!.command).toContain("--count")
    expect(count).toBe(`Found 3 match(es) in 1 file(s):\n\n       3: ${first}`)
  })

  test("forwards include as a ripgrep glob without forcing hidden files", async () => {
    const root = tempDir("omo-search-include-")
    const spawns: { command: string[] }[] = []
    const { permission } = permissionRecorder()
    await runV1Search({
      name: "grep",
      args: { pattern: "needle", include: "!*.md" },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(() => createProcess({ exitCode: 1 }), spawns),
    })
    const command = spawns[0]!.command
    expect(command).toContain("--glob=!*.md")
    expect(command).not.toContain("--hidden")
  })

  test("sorts glob results by modification time and respects the V1 100-file cap", async () => {
    const root = tempDir("omo-search-glob-")
    const oldFile = join(root, "old.txt")
    const midFile = join(root, "mid.txt")
    const newFile = join(root, "new.txt")
    writeFileSync(oldFile, "old")
    writeFileSync(midFile, "mid")
    writeFileSync(newFile, "new")
    utimesSync(oldFile, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"))
    utimesSync(midFile, new Date("2021-01-01T00:00:00Z"), new Date("2021-01-01T00:00:00Z"))
    utimesSync(newFile, new Date("2022-01-01T00:00:00Z"), new Date("2022-01-01T00:00:00Z"))
    const spawns: { command: string[]; options?: SpawnOptions }[] = []
    const { permission } = permissionRecorder()

    const content = await runV1Search({
      name: "glob",
      args: { pattern: "*.txt" },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(() => createProcess({ stdout: "./old.txt\n./mid.txt\n./new.txt\n" }), spawns),
    })

    expect(content).toBe(`Found 3 file(s)\n\n${newFile}\n${midFile}\n${oldFile}`)
    expect(spawns[0]!.options?.cwd).toBe(root)
    const command = spawns[0]!.command
    expect(command).toContain("--files")
    expect(command).toContain("--hidden")
    expect(command).toContain("--follow")
    expect(command).toContain("--glob=*.txt")

    const cappedSpawns: { command: string[] }[] = []
    const capped = await runV1Search({
      name: "glob",
      args: { pattern: "*.txt", hidden: false },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(
        () => createProcess({ stdout: Array.from({ length: 101 }, (_, index) => `./f${index}.txt`).join("\n") }),
        cappedSpawns,
      ),
    })
    expect(cappedSpawns[0]!.command).not.toContain("--hidden")
    expect(cappedSpawns[0]!.command).toContain("--glob=!**/.*")
    expect(capped).toContain("Found 100 file(s)")
    expect(capped).toContain("(Results are truncated. Consider using a more specific path or pattern.)")
  })

  test("maps V1 search errors and output budget truncation", async () => {
    const root = tempDir("omo-search-errors-")
    const { permission } = permissionRecorder()

    const invalid = await runV1Search({
      name: "grep",
      args: { pattern: "[", path: "missing" },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(() => createProcess({ exitCode: 2, stderr: "rg: regex parse error: unclosed" })),
    })
    expect(invalid).toBe("Error: rg: regex parse error: unclosed")

    const missing = await runV1Search({
      name: "grep",
      args: { pattern: "needle", path: "missing" },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(() => createProcess({ exitCode: 2 })),
    })
    expect(missing).toBe("No matches found")

    const countError = await runV1Search({
      name: "grep",
      args: { pattern: "needle", output_mode: "count" },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(() => createProcess({ exitCode: 2, stderr: "count broke" })),
    })
    expect(countError).toBe("Error: Count search failed: count broke")

    const globError = await runV1Search({
      name: "glob",
      args: { pattern: "*.txt" },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(() => createProcess({ exitCode: 2, stderr: "glob broke" })),
    })
    expect(globError).toBe("Error: glob broke")

    const file = join(root, "big.txt")
    const huge = Array.from({ length: 6000 }, (_, index) => `${file}:${index + 1}: needle ${"x".repeat(60)}`).join("\n")
    const truncated = await runV1Search({
      name: "grep",
      args: { pattern: "needle", output_mode: "content" },
      location: { directory: root },
      context: context(),
      permission,
      deps: fakeDeps(() => createProcess({ stdout: huge })),
    })
    expect(truncated).toContain("[Output truncated due to size limit]")
  })

  test.each(["grep", "glob"] as const)("kills a running %s process and rejects with the abort reason", async (name) => {
    const root = tempDir("omo-search-abort-")
    const controller = new AbortController()
    const reason = new Error("stopped by host")
    let killed = false
    let spawned = false
    const spawnedReady = Promise.withResolvers<void>()
    const { permission } = permissionRecorder()

    const run = runV1Search({
      name,
      args: name === "glob" ? { pattern: "*.txt" } : { pattern: "needle" },
      location: { directory: root },
      context: context(controller.signal),
      permission,
      deps: fakeDeps(() => {
        spawned = true
        spawnedReady.resolve()
        return hangingProcess(() => {
          killed = true
        })
      }),
    })
    await spawnedReady.promise
    controller.abort(reason)
    await expect(run).rejects.toBe(reason)
    expect(spawned).toBe(true)
    expect(killed).toBe(true)
  })

  test("keeps the V1 search timeout path when a process never exits", async () => {
    let killed = false
    await expect(
      collectSearchProcessOutput(
        hangingProcess(() => {
          killed = true
        }),
        10,
        "Search timeout after 10ms",
      ),
    ).rejects.toThrow("Search timeout after 10ms")
    expect(killed).toBe(true)
  })

  test("V1 runRg returns a structured result on spawn failure when no signal is supplied", async () => {
    const result = await runRg({ pattern: "needle", paths: ["."], timeout: 1000 }, cli, () =>
      createProcess({ exitCode: 2, stderr: "spawn failed" }),
    )
    expect(result).toMatchObject({ matches: [], error: "spawn failed" })
  })
})
