import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import type { ShellCreateBefore } from "@opencode/plugin/promise/shell"
import { CallID, Error as ToolError, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { createBashFileReadGuardHook } from "../hooks/bash-file-read-guard"
import { createNonInteractiveEnvHook } from "../hooks/non-interactive-env"
import type { ShellType } from "../shared/shell-env"
import { registerBashToolGuards } from "./bash-tool-guards"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type BeforeEvent = ToolHooks["execute.before"]
type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>
type Errored = Extract<AfterEvent, { status: "error" }>

const sessionID = "session-fixture" as BeforeEvent["sessionID"]
const messageID = "message-fixture" as BeforeEvent["messageID"]
const agent = Agent.ID.make("build")
const fileReadWarning =
  "Prefer the Read tool over `cat`/`head`/`tail` for reading file contents. The Read tool provides line numbers and hash anchors for precise editing."

function beforeEvent(tool: string, input: unknown, id = "call-1"): BeforeEvent {
  return {
    tool,
    input,
    codemode: false,
    agent,
    sessionID,
    messageID,
    id: CallID.make(id),
  }
}

function completedEvent(tool: string, result: Result, id = "call-1"): Completed {
  return {
    tool,
    input: {},
    codemode: false,
    agent,
    sessionID,
    messageID,
    id: CallID.make(id),
    status: "completed",
    result,
  }
}

function erroredEvent(tool: string, message: string, id = "call-1"): Errored {
  return {
    tool,
    input: {},
    codemode: false,
    agent,
    sessionID,
    messageID,
    id: CallID.make(id),
    status: "error",
    error: new ToolError({ message }),
  }
}

async function direct(config: OhMyOpenCodeConfig = {}, shellType: ShellType = "unix") {
  const host = createToolHookTestHost()
  const cleanup = await registerBashToolGuards(
    { location: { directory: process.cwd() } as Plugin.Context["location"], tool: host.tool },
    config,
    { resolveShellType: () => shellType },
  )
  return { host, cleanup }
}

function createShellHookHost() {
  const handlers = new Set<(event: ShellCreateBefore) => void | Promise<void>>()
  const shell = {
    async hook(name: string, handler: (event: ShellCreateBefore) => void | Promise<void>) {
      if (name !== "create.before") throw new Error(`Unexpected shell hook: ${name}`)
      handlers.add(handler)
      return {
        async dispose() {
          handlers.delete(handler)
        },
      }
    },
  }
  return {
    shell: unsafeTestValue<Plugin.Context["shell"]>(shell),
    async dispatch(event: ShellCreateBefore) {
      for (const handler of [...handlers]) await handler(event)
    },
    registered() {
      return handlers.size
    },
  }
}

async function v1NonInteractive(command: string, shellType: ShellType = "unix", tool = "bash") {
  const hook = createNonInteractiveEnvHook({} as Parameters<typeof createNonInteractiveEnvHook>[0], {
    resolveShellType: () => shellType,
  })
  const output: { args: Record<string, unknown>; message?: string } = { args: { command } }
  await hook["tool.execute.before"]({ tool, sessionID: "v1-session", callID: "v1-call" }, output)
  return output
}

async function v1FileRead(command: string, tool = "bash") {
  const hook = createBashFileReadGuardHook()
  const output: { args: Record<string, unknown>; message?: string } = { args: { command } }
  await hook["tool.execute.before"]?.({ tool, sessionID: "v1-session", callID: "v1-call" }, output)
  return output
}

async function shellCall(
  host: ReturnType<typeof createToolHookTestHost>,
  tool: string,
  command: string,
  id = "call-1",
  result: Result = { content: [{ type: "text", text: "out" }] },
) {
  const before = beforeEvent(tool, { command }, id)
  await host.dispatch("execute.before", before)
  const after = completedEvent(tool, result, id)
  await host.dispatch("execute.after", after)
  const text = after.result.content
  return {
    before,
    after,
    command: (before.input as { command?: string }).command,
    text:
      typeof text === "string"
        ? text
        : Array.isArray(text)
          ? text.map((part) => (part.type === "text" ? part.text : "")).join("")
          : undefined,
  }
}

describe("OpenCode 2 preview non-interactive-env guard", () => {
  test.each([
    { label: "unix", shellType: "unix" as const, command: "git commit -m 'test'", prefix: "export " },
    { label: "powershell", shellType: "powershell" as const, command: "git status", prefix: "$env:" },
    { label: "cmd", shellType: "cmd" as const, command: "git log", prefix: "set " },
    { label: "csh", shellType: "csh" as const, command: "git rebase --continue", prefix: "setenv " },
    { label: "banned git", shellType: "unix" as const, command: "git add -p", prefix: "export " },
  ])("#given $label shell and a git command #then the prefix and warning match V1", async (row) => {
    // given
    const v1 = await v1NonInteractive(row.command, row.shellType)
    const { host, cleanup } = await direct({}, row.shellType)

    // when
    const result = await shellCall(host, "bash", row.command)

    // then
    expect(result.command).toBe(v1.args.command)
    expect(result.command).toStartWith(row.prefix)
    expect(result.command).toEndWith(row.command)
    expect(result.text).toBe(v1.message ? `out\n${v1.message}` : "out")
    await cleanup?.()
  })

  test("#given a command whose git prefix is already applied #then it is not stacked", async () => {
    // given
    const { host, cleanup } = await direct({}, "unix")
    const first = beforeEvent("bash", { command: "git status" }, "call-1")
    await host.dispatch("execute.before", first)
    const prefixed = (first.input as { command: string }).command

    // when
    const second = beforeEvent("bash", { command: prefixed }, "call-2")
    await host.dispatch("execute.before", second)

    // then
    expect((second.input as { command: string }).command).toBe(prefixed)
    await cleanup?.()
  })

  test.each([
    { label: "non-git command", tool: "bash", input: { command: "ls -la" } },
    { label: "non-git word prefix", tool: "bash", input: { command: "echo github" } },
    { label: "non-shell tool", tool: "read", input: { command: "git status" } },
    { label: "missing command", tool: "bash", input: {} },
    { label: "empty command", tool: "bash", input: { command: "" } },
    { label: "non-record input", tool: "bash", input: null },
  ])("#given $label #then the input and result stay unchanged", async ({ tool, input }) => {
    // given
    const { host, cleanup } = await direct({}, "unix")
    const before = beforeEvent(tool, input, "call-1")
    const originalInput = before.input

    // when
    await host.dispatch("execute.before", before)
    const result = { content: [{ type: "text", text: "out" }] }
    const after = completedEvent(tool, result, "call-1")
    await host.dispatch("execute.after", after)

    // then
    expect(before.input).toBe(originalInput)
    expect(after.result).toBe(result)
    await cleanup?.()
  })

  test("#given frozen stock-style input with extra shell fields #then it replaces input without losing fields", async () => {
    // given
    const v1 = await v1NonInteractive("git status", "unix")
    const input = Object.freeze({ command: "git status", workdir: "sub", timeout: 5000, background: false })
    const { host, cleanup } = await direct({}, "unix")

    // when
    const before = beforeEvent("bash", input, "call-1")
    await host.dispatch("execute.before", before)

    // then
    expect(input.command).toBe("git status")
    expect(before.input).not.toBe(input)
    expect(before.input).toEqual({ ...input, command: v1.args.command })
    await cleanup?.()
  })

  test.each(["bash", "BASH", "Bash", "shell", "SHELL", "Shell"])(
    "#given tool name %s #then the guard still matches case-insensitively",
    async (tool) => {
      // given
      const { host, cleanup } = await direct({}, "unix")

      // when
      const result = await shellCall(host, tool, "git status")

      // then
      expect(result.command).toStartWith("export ")
      await cleanup?.()
    },
  )

  test.each(["read", "webfetch", "execute", "shell-exec"])(
    "#given non-shell tool name %s #then git commands are not rewritten",
    async (tool) => {
      // given
      const { host, cleanup } = await direct({}, "unix")
      const before = beforeEvent(tool, { command: "git status" }, "call-1")

      // when
      await host.dispatch("execute.before", before)

      // then
      expect(before.input).toEqual({ command: "git status" })
      await cleanup?.()
    },
  )

  test.each([
    "vim file.txt",
    "nano file.txt",
    "vi file.txt",
    "emacs file.txt",
    "less file.txt",
    "more file.txt",
    "man ls",
    "git add -p",
    "git rebase -i HEAD~2",
  ])("#given banned command %s #then the exact V1 warning is appended to the shell result", async (command) => {
    // given
    const v1 = await v1NonInteractive(command)
    const { host, cleanup } = await direct({}, "unix")

    // when
    const result = await shellCall(host, "bash", command)

    // then
    expect(result.command).toBe(v1.args.command)
    expect(v1.message).toMatch(
      /^Warning: '.*' is an interactive command that may hang in non-interactive environments\.$/,
    )
    expect(result.text).toBe(`out\n${v1.message}`)
    await cleanup?.()
  })

  test("#given a safe command #then no banned warning is added", async () => {
    // given
    const { host, cleanup } = await direct({}, "unix")
    const result = await shellCall(host, "bash", "ls -la")
    expect(result.text).toBe("out")
    await cleanup?.()
  })

  test.each([
    ["git add -p", "git add -p"],
    ["git rebase -i HEAD~2", "git rebase -i"],
  ])("#given interactive git command %s #then the warning names %s", async (command, expectedName) => {
    // given
    const { host, cleanup } = await direct({}, "unix")

    // when
    const result = await shellCall(host, "bash", command)

    // then
    expect(result.text).toBe(
      `out\nWarning: '${expectedName}' is an interactive command that may hang in non-interactive environments.`,
    )
    await cleanup?.()
  })

  test.each([
    { label: "bash", shell: "C:\\Program Files\\Git\\bin\\bash.exe", prefix: "export " },
    { label: "cmd", shell: "C:\\Windows\\System32\\cmd.exe", prefix: "set " },
    { label: "pwsh", shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", prefix: "$env:" },
  ])("#given host shell $label #then the shell create hook applies the matching prefix and env", async (row) => {
    // given
    const tools = createToolHookTestHost()
    const shellHost = createShellHookHost()
    const cleanup = await registerBashToolGuards(
      {
        location: { directory: process.cwd() } as Plugin.Context["location"],
        tool: tools.tool,
        shell: shellHost.shell,
      },
      {},
      { resolveShellType: () => "unix" },
    )
    const before = beforeEvent("shell", { command: "git status" }, "call-1")

    // when
    await tools.dispatch("execute.before", before)
    const shellEvent: ShellCreateBefore = {
      command: (before.input as { command: string }).command,
      cwd: process.cwd(),
      timeout: 1_000,
      shell: row.shell,
      env: { KEEP: "1" },
    }
    await shellHost.dispatch(shellEvent)

    // then
    expect((before.input as { command: string }).command).toBe("git status")
    expect(shellEvent.command).toStartWith(row.prefix)
    expect(shellEvent.command).toEndWith("git status")
    expect(shellEvent.env).toMatchObject({ KEEP: "1", GIT_EDITOR: ":", PAGER: "cat" })
    await cleanup?.()
    expect(shellHost.registered()).toBe(0)
  })
})

describe("OpenCode 2 preview bash-file-read-guard", () => {
  test.each([
    "cat file.txt",
    "  cat ./src/a.ts  ",
    "head file.txt",
    "head -n 20 file.txt",
    "tail file.txt",
    "tail -n 5 file.txt",
  ])("#given simple file read %j #then the exact V1 warning is appended", async (command) => {
    // given
    const v1 = await v1FileRead(command)
    const { host, cleanup } = await direct({}, "unix")

    // when
    const result = await shellCall(host, "bash", command)

    // then
    expect(v1.message).toBe(fileReadWarning)
    expect(result.command).toBe(command)
    expect(result.text).toBe(`out\n${fileReadWarning}`)
    await cleanup?.()
  })

  test.each([
    "cat -n file.txt",
    "cat a b",
    "cat a | head",
    "cat a; echo b",
    "cat",
    "head -20 file.txt",
    "tail -n x file.txt",
    "echo cat file.txt",
    "ls file.txt",
  ])("#given non-simple or compound command %j #then no warning is added", async (command) => {
    // given
    const v1 = await v1FileRead(command)
    const { host, cleanup } = await direct({}, "unix")
    const result = { content: [{ type: "text", text: "out" }] }

    // when
    const outcome = await shellCall(host, "bash", command, "call-1", result)

    // then
    expect(v1.message).toBeUndefined()
    expect(outcome.text).toBe("out")
    expect(outcome.after.result).toBe(result)
    await cleanup?.()
  })

  test.each(["bash", "BASH", "shell", "SHELL"])(
    "#given tool name %s #then file read detection is case-insensitive",
    async (tool) => {
      // given
      const { host, cleanup } = await direct({}, "unix")

      // when
      const result = await shellCall(host, tool, "cat file.txt")

      // then
      expect(result.text).toBe(`out\n${fileReadWarning}`)
      await cleanup?.()
    },
  )
})

describe("OpenCode 2 preview bash tool guard gates and lifecycle", () => {
  test.each([
    {
      label: "both enabled",
      disabled: [] as string[],
      gitPrefixed: true,
      warning: true,
      banned: true,
    },
    {
      label: "non-interactive-env disabled",
      disabled: ["non-interactive-env"],
      gitPrefixed: false,
      warning: true,
      banned: false,
    },
    {
      label: "bash-file-read-guard disabled",
      disabled: ["bash-file-read-guard"],
      gitPrefixed: true,
      warning: false,
      banned: true,
    },
    {
      label: "differently cased names",
      disabled: ["NON-INTERACTIVE-ENV", "BASH-FILE-READ-GUARD"],
      gitPrefixed: true,
      warning: true,
      banned: true,
    },
  ])("#when $label #then disabled_hooks gates each guard independently", async (row) => {
    // given
    const { host, cleanup } = await direct({ disabled_hooks: row.disabled as OhMyOpenCodeConfig["disabled_hooks"] })
    expect(host.registered("execute.before")).toBe(1)
    expect(host.registered("execute.after")).toBe(1)

    // when
    const git = await shellCall(host, "shell", "git status", "call-git")
    const read = await shellCall(host, "shell", "cat file.txt", "call-cat")
    const banned = await shellCall(host, "shell", "vim file.txt", "call-vim")

    // then
    expect(git.command !== "git status").toBe(row.gitPrefixed)
    expect(read.text).toBe(row.warning ? `out\n${fileReadWarning}` : "out")
    expect(banned.text).toBe(
      row.banned
        ? "out\nWarning: 'vim' is an interactive command that may hang in non-interactive environments."
        : "out",
    )
    await cleanup?.()
  })

  test.each([
    { label: "both disabled", config: { disabled_hooks: ["non-interactive-env", "bash-file-read-guard"] } },
    { label: "no config", config: undefined },
  ])("#when $label #then registration returns undefined without hooks", async ({ config }) => {
    // given
    const host = createToolHookTestHost()

    // when
    const cleanup = await registerBashToolGuards(
      { location: { directory: process.cwd() } as Plugin.Context["location"], tool: host.tool },
      config,
    )

    // then
    expect(cleanup).toBeUndefined()
    expect(host.registered("execute.before")).toBe(0)
    expect(host.registered("execute.after")).toBe(0)
  })

  test("#when the workspace is non-local #then registration returns undefined without hooks", async () => {
    // given
    const host = createToolHookTestHost()

    // when
    const cleanup = await registerBashToolGuards(
      {
        location: {
          directory: process.cwd(),
          workspaceID: "wrk_fixture",
        } as Plugin.Context["location"],
        tool: host.tool,
      },
      {},
    )

    // then
    expect(cleanup).toBeUndefined()
    expect(host.registered("execute.before")).toBe(0)
    expect(host.registered("execute.after")).toBe(0)
  })

  test("#when cleanup runs #then pending warnings are cleared and hooks are removed", async () => {
    // given
    const { host, cleanup } = await direct({}, "unix")
    const pendingBefore = beforeEvent("shell", { command: "cat file.txt" }, "call-pending")
    await host.dispatch("execute.before", pendingBefore)

    // when
    await cleanup?.()
    const pendingAfter = completedEvent("shell", { content: [{ type: "text", text: "out" }] }, "call-pending")
    await host.dispatch("execute.after", pendingAfter)
    const laterBefore = beforeEvent("shell", { command: "git status" }, "call-later")
    await host.dispatch("execute.before", laterBefore)
    await cleanup?.()

    // then
    expect(pendingAfter.result.content).toEqual([{ type: "text", text: "out" }])
    expect(laterBefore.input).toEqual({ command: "git status" })
    expect(host.registered("execute.before")).toBe(0)
    expect(host.registered("execute.after")).toBe(0)
  })

  test("#when the after hook registration fails #then the before hook is disposed before rethrowing", async () => {
    // given
    const error = new Error("Unable to register after hook")
    const disposed: string[] = []
    const ctx = {
      location: { directory: process.cwd() },
      tool: {
        async hook(name: "execute.before" | "execute.after") {
          if (name === "execute.after") throw error
          return {
            async dispose() {
              disposed.push(name)
            },
          }
        },
      },
    } as unknown as Pick<Plugin.Context, "location" | "tool">

    // when
    const registration = registerBashToolGuards(ctx, {})

    // then
    await expect(registration).rejects.toBe(error)
    expect(disposed).toEqual(["execute.before"])
  })

  test("#when rollback disposal fails #then setup throws an aggregate error", async () => {
    // given
    const setupError = new Error("after registration failed")
    const disposeError = new Error("before disposal failed")
    const ctx = {
      location: { directory: process.cwd() },
      tool: {
        async hook(name: "execute.before" | "execute.after") {
          if (name === "execute.after") throw setupError
          return {
            async dispose() {
              throw disposeError
            },
          }
        },
      },
    } as unknown as Pick<Plugin.Context, "location" | "tool">

    // when
    const setup = registerBashToolGuards(ctx, {})

    // then
    const failure = await setup.catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AggregateError)
    const errors = (failure as AggregateError).errors
    expect(errors[0]).toBe(setupError)
    expect(errors[1]).toBeInstanceOf(AggregateError)
    expect((errors[1] as AggregateError).errors).toEqual([disposeError])
  })

  test.each([
    {
      label: "completed string content",
      result: { content: "out" } as Result,
      expected: `out\n${fileReadWarning}`,
    },
    {
      label: "completed array content",
      result: { content: [{ type: "text", text: "out" }] } as Result,
      expected: `out\n${fileReadWarning}`,
    },
    {
      label: "completed empty array content",
      result: { content: [] } as Result,
      expected: fileReadWarning,
    },
    {
      label: "completed missing content with string output",
      result: { output: "raw" } as Result,
      expected: `raw\n${fileReadWarning}`,
    },
    {
      label: "completed missing content with nested shell output",
      result: { output: { exitCode: 0, output: "raw" } } as Result,
      expected: `raw\n${fileReadWarning}`,
    },
    {
      label: "completed missing content and output",
      result: {} as Result,
      expected: fileReadWarning,
    },
  ])("#given $label #then the warning is appended in execute.after", async ({ result, expected }) => {
    // given
    const { host, cleanup } = await direct({}, "unix")
    const before = beforeEvent("shell", { command: "cat file.txt" }, "call-1")
    await host.dispatch("execute.before", before)
    const after = completedEvent("shell", result, "call-1")

    // when
    await host.dispatch("execute.after", after)

    // then
    const content = after.result.content
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((part) => (part.type === "text" ? part.text : "")).join("")
          : undefined
    expect(text).toBe(expected)
    await cleanup?.()
  })

  test("#given an errored shell call #then the queued warning is appended to the error message", async () => {
    // given
    const { host, cleanup } = await direct({}, "unix")
    const before = beforeEvent("shell", { command: "cat file.txt" }, "call-1")
    await host.dispatch("execute.before", before)
    const after = erroredEvent("shell", "boom", "call-1")

    // when
    await host.dispatch("execute.after", after)

    // then
    expect(after.error.message).toBe(`boom\n${fileReadWarning}`)
    await cleanup?.()
  })

  test("#given an errored banned git command #then both V1 behaviors are preserved", async () => {
    // given
    const v1 = await v1NonInteractive("git add -p")
    const { host, cleanup } = await direct({}, "unix")
    const before = beforeEvent("shell", { command: "git add -p" }, "call-1")
    await host.dispatch("execute.before", before)
    expect((before.input as { command: string }).command).toBe(v1.args.command)
    const after = erroredEvent("shell", "boom", "call-1")

    // when
    await host.dispatch("execute.after", after)

    // then
    expect(after.error.message).toBe(`boom\n${v1.message}`)
    await cleanup?.()
  })

  test("#given an unmatched after event #then completed and error results are left untouched", async () => {
    // given
    const { host, cleanup } = await direct({}, "unix")
    const result = { content: [{ type: "text", text: "out" }] }
    const completed = completedEvent("shell", result, "call-unmatched")
    const errored = erroredEvent("shell", "boom", "call-unmatched")

    // when
    await host.dispatch("execute.after", completed)
    await host.dispatch("execute.after", errored)

    // then
    expect(completed.result).toBe(result)
    expect(errored.error.message).toBe("boom")
    await cleanup?.()
  })

  test("#when the after hook runs twice for the same call #then the warning is appended once", async () => {
    // given
    const { host, cleanup } = await direct({}, "unix")
    const before = beforeEvent("shell", { command: "cat file.txt" }, "call-1")
    await host.dispatch("execute.before", before)
    const after = completedEvent("shell", { content: [{ type: "text", text: "out" }] }, "call-1")

    // when
    await host.dispatch("execute.after", after)
    await host.dispatch("execute.after", after)

    // then
    expect(after.result.content).toEqual([{ type: "text", text: `out\n${fileReadWarning}` }])
    await cleanup?.()
  })
})

describe("OpenCode 2 preview bash tool guards server wiring", () => {
  async function fixture(
    options: { experimentalV2?: boolean; config?: unknown; rawConfig?: string; workspaceID?: string } = {},
  ) {
    const parent = mkdtempSync(join(tmpdir(), "omo-v2-bash-guards-"))
    const project = join(parent, "project")
    mkdirSync(join(project, ".omo"), { recursive: true })
    onTestFinished(() => rmSync(parent, { recursive: true, force: true }))
    const configText = options.rawConfig ?? JSON.stringify({ "[opencode]": options.config ?? { disabled_hooks: [] } })
    writeFileSync(join(project, ".omo", "omo.json"), configText)
    const tools = createToolHookTestHost()
    const sessions = createSessionHookTestHost()
    const experimentalV2 = "experimentalV2" in options ? options.experimentalV2 : true
    const context = {
      app: { version: "2.5.1" },
      options: experimentalV2 === undefined ? {} : { experimentalV2 },
      location: {
        directory: project,
        ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}),
      },
      tool: tools.tool,
      session: sessions.session,
      mcp: createMcpTestHost().mcp,
      agent: {
        async transform() {
          return { async dispose() {} }
        },
      },
      model: {
        async list() {
          return { data: [] }
        },
        async default() {
          return { data: undefined }
        },
      },
      event: {
        async *subscribe() {
          yield* []
        },
      },
    } as Plugin.Context
    const cleanup = await opencodeV2Server.setup(context)
    onTestFinished(async () => {
      await cleanup?.()
    })
    return {
      cleanup,
      async shell(command: string, id = "call-1") {
        const before = beforeEvent("shell", { command }, id)
        await tools.dispatch("execute.before", before)
        const after = completedEvent("shell", { content: [{ type: "text", text: "out" }] }, id)
        await tools.dispatch("execute.after", after)
        return { command: (before.input as { command?: string }).command, result: after.result }
      },
      tools,
    }
  }

  test("#when preview is on with a valid config #then both guards run and cleanup removes them", async () => {
    // given
    const host = await fixture()
    expect(host.tools.registered("execute.before")).toBeGreaterThan(0)
    expect(host.tools.registered("execute.after")).toBeGreaterThan(0)

    // when
    const git = await host.shell("git status", "call-git")
    const read = await host.shell("cat file.txt", "call-cat")

    // then
    expect(git.command).toContain("GIT_EDITOR=")
    expect(git.command).toEndWith("git status")
    expect(read.result.content).toEqual([{ type: "text", text: `out\n${fileReadWarning}` }])

    await host.cleanup?.()
    const afterCleanupGit = await host.shell("git status", "call-git-2")
    const afterCleanupRead = await host.shell("cat file.txt", "call-cat-2")
    expect(afterCleanupGit.command).toBe("git status")
    expect(afterCleanupRead.result.content).toEqual([{ type: "text", text: "out" }])
    expect(host.tools.registered("execute.before")).toBe(0)
    expect(host.tools.registered("execute.after")).toBe(0)
  })

  test.each([
    { label: "preview off", options: { experimentalV2: false } },
    { label: "preview unset", options: { experimentalV2: undefined } },
    {
      label: "invalid config",
      options: { rawConfig: JSON.stringify({ "[opencode]": { disabled_hooks: "non-interactive-env" } }) },
    },
    { label: "non-local workspace", options: { workspaceID: "wrk_fixture" } },
  ])("#when $label #then both guards stay inactive", async ({ options }) => {
    // given
    const host = await fixture(options)

    // when
    const git = await host.shell("git status", "call-git")
    const read = await host.shell("cat file.txt", "call-cat")

    // then
    expect(git.command).toBe("git status")
    expect(read.result.content).toEqual([{ type: "text", text: "out" }])
  })

  test.each([
    { label: "no disabled hooks", disabled: [] as string[], git: true, warning: true },
    { label: "non-interactive-env disabled", disabled: ["non-interactive-env"], git: false, warning: true },
    { label: "bash-file-read-guard disabled", disabled: ["bash-file-read-guard"], git: true, warning: false },
    {
      label: "both disabled",
      disabled: ["non-interactive-env", "bash-file-read-guard"],
      git: false,
      warning: false,
    },
    {
      label: "differently cased names",
      disabled: ["NON-INTERACTIVE-ENV", "BASH-FILE-READ-GUARD"],
      git: true,
      warning: true,
    },
  ])("#when $label #then server wiring gates each guard independently", async ({ disabled, git, warning }) => {
    // given
    const host = await fixture({ config: { disabled_hooks: disabled } })

    // when
    const gitCall = await host.shell("git status", "call-git")
    const readCall = await host.shell("cat file.txt", "call-cat")

    // then
    expect(gitCall.command !== "git status").toBe(git)
    expect(readCall.result.content).toEqual([{ type: "text", text: warning ? `out\n${fileReadWarning}` : "out" }])
  })
})
