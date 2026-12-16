import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, type ToolHooks } from "@opencode/plugin/promise/tool"
import { createMcpTestHost } from "./mcp-test-host"
import { registerNotepadWriteGuard } from "./notepad-write-guard"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type BeforeEvent = ToolHooks["execute.before"]
type GuardConfig = Parameters<typeof registerNotepadWriteGuard>[1]

function linkDirectory(target: string, link: string) {
  if (process.platform === "win32") symlinkSync(target, link, "junction")
  else symlinkSync(relative(dirname(link), target), link, "dir")
}

function beforeEvent(tool: string, input: unknown, call: number): BeforeEvent {
  return {
    tool,
    input,
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID: "session-fixture" as BeforeEvent["sessionID"],
    messageID: "message-fixture" as BeforeEvent["messageID"],
    id: CallID.make(`call-${call}`),
  }
}

async function directFixture(options: { workspaceID?: string; config?: GuardConfig } = {}) {
  const project = mkdtempSync(join(tmpdir(), "omo-v2-notepad-guard-"))
  onTestFinished(() => rmSync(project, { recursive: true, force: true }))
  const tools = createToolHookTestHost()
  const context = {
    location: { directory: project, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
  } as Plugin.Context
  const cleanup = await registerNotepadWriteGuard(context, "config" in options ? options.config : {})
  onTestFinished(async () => {
    await cleanup?.()
  })
  let call = 0
  async function dispatch(tool: string, input: unknown) {
    const event = beforeEvent(tool, input, ++call)
    await tools.dispatch("execute.before", event)
    return event
  }
  return { project, tools, cleanup, dispatch }
}

async function serverFixture(options: { experimentalV2?: boolean; disabledHooks?: unknown; sandbox?: boolean } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "omo-v2-notepad-server-"))
  const project = join(parent, "project")
  mkdirSync(join(project, ".omo"), { recursive: true })
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }))
  writeFileSync(
    join(project, ".omo", "omo.json"),
    JSON.stringify({ "[opencode]": { disabled_hooks: options.disabledHooks ?? [] } }),
  )
  const tools = createToolHookTestHost()
  const sessions = createSessionHookTestHost()
  const experimentalV2 = "experimentalV2" in options ? options.experimentalV2 : true
  const context = {
    app: { version: "2.5.1" },
    options: experimentalV2 === undefined ? {} : { experimentalV2 },
    location: { directory: project, ...(options.sandbox ? { workspaceID: "wrk_fixture" } : {}) },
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
  const serverCleanup = await opencodeV2Server.setup(context)
  let cleaned = false
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    await serverCleanup?.()
  }
  onTestFinished(cleanup)
  let call = 0
  async function dispatch(tool: string, input: unknown) {
    const event = beforeEvent(tool, input, ++call)
    await tools.dispatch("execute.before", event)
    return event
  }
  return { project, tools, cleanup, dispatch }
}

describe("OpenCode 2 preview notepad write guard", () => {
  test.each([
    {
      label: "current .omo notepad",
      tool: "write",
      input: { path: ".omo/notepads/foo/decisions.md" },
      filePath: ".omo/notepads/foo/decisions.md",
    },
    {
      label: "legacy .sisyphus notepad via filePath",
      tool: "Write",
      input: { filePath: ".sisyphus/notepads/foo/decisions.md" },
      filePath: ".sisyphus/notepads/foo/decisions.md",
    },
    {
      label: "entire notepad subtree via file_path",
      tool: "WRITE",
      input: { file_path: ".sisyphus/notepads/foo/state.json" },
      filePath: ".sisyphus/notepads/foo/state.json",
    },
    {
      label: "absolute notepad path",
      tool: "write",
      input: { path: "/home/user/project/.sisyphus/notepads/plan/decisions.md" },
      filePath: "/home/user/project/.sisyphus/notepads/plan/decisions.md",
    },
    {
      label: "backslash-spelled notepad path",
      tool: "write",
      input: { path: ".omo\\notepads\\foo\\decisions.md" },
      filePath: ".omo\\notepads\\foo\\decisions.md",
    },
  ])(
    "#given $label #when write targets it #then rejects with the V1 append-only guidance",
    async ({ tool, input, filePath }) => {
      const host = await directFixture()

      const error = await host.dispatch(tool, input).then(
        () => undefined,
        (reason: unknown) => reason,
      )

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain("Refused: Write to")
      expect((error as Error).message).toContain(filePath)
      expect((error as Error).message).toContain("append-only")
    },
  )

  test.each([
    { label: "regular source file", tool: "write", input: { path: "src/index.ts" } },
    { label: "other .omo file", tool: "write", input: { path: ".omo/somewhere-else.md" } },
    { label: "plans directory is not notepads", tool: "write", input: { path: ".sisyphus/plans/my-plan.md" } },
    { label: "read tool on notepad", tool: "read", input: { path: ".omo/notepads/foo/decisions.md" } },
    { label: "edit tool on notepad", tool: "edit", input: { path: ".omo/notepads/foo/decisions.md" } },
    { label: "write without path", tool: "write", input: {} },
    { label: "non-string path", tool: "write", input: { path: 42 } },
    { label: "non-record input", tool: "write", input: "not-an-object" },
    { label: "array input", tool: "write", input: [] },
  ])("#given $label #when the before hook runs #then the write is not intercepted", async ({ tool, input }) => {
    const host = await directFixture()

    await expect(host.dispatch(tool, input)).resolves.toBeDefined()
  })

  test("#given a junction inside .omo to notepads #when write targets the alias #then it is denied before execution", async () => {
    const host = await directFixture()
    const notepads = join(host.project, ".omo", "notepads")
    mkdirSync(join(notepads, "foo"), { recursive: true })
    linkDirectory(notepads, join(host.project, ".omo", "alias"))

    await expect(host.dispatch("write", { path: ".omo/alias/foo/decisions.md" })).rejects.toThrow(
      "Refused: Write to .omo/alias/foo/decisions.md",
    )
  })

  test.each([
    {
      label: "non-empty decoy filePath",
      input: { filePath: "src/ok.ts", path: ".omo/notepads/foo/decisions.md" },
    },
    {
      label: "empty decoy filePath",
      input: { filePath: "", path: ".omo/notepads/foo/decisions.md" },
    },
    {
      label: "decoy path before real file_path",
      input: { path: "src/ok.ts", file_path: ".omo/notepads/foo/decisions.md" },
    },
  ])(
    "#given a decoy path field and a notepad target ($label) #when write runs #then it is denied",
    async ({ input }) => {
      const host = await directFixture()

      await expect(host.dispatch("write", input)).rejects.toThrow("Refused: Write to .omo/notepads/foo/decisions.md")
    },
  )

  test("#given stock patch targets a notepad #when the before hook runs #then it is denied", async () => {
    const host = await directFixture()
    const patchText = "*** Begin Patch\n*** Add File: .omo/notepads/foo/decisions.md\n+overwrite\n*** End Patch"

    await expect(host.dispatch("patch", { patchText })).rejects.toThrow(
      "Refused: Write to .omo/notepads/foo/decisions.md",
    )
  })

  test.each([
    {
      label: "update hunk",
      patchText: "*** Begin Patch\n*** Update File: .omo/notepads/foo/decisions.md\n@@\n-before\n+after\n*** End Patch",
      filePath: ".omo/notepads/foo/decisions.md",
    },
    {
      label: "move destination",
      patchText:
        "*** Begin Patch\n*** Update File: src/ordinary.ts\n*** Move to: .omo/notepads/foo/decisions.md\n@@\n-before\n+after\n*** End Patch",
      filePath: ".omo/notepads/foo/decisions.md",
    },
  ])(
    "#given a stock patch $label into a notepad #when the before hook runs #then it is denied",
    async ({ patchText, filePath }) => {
      const host = await directFixture()

      await expect(host.dispatch("patch", { patchText })).rejects.toThrow(`Refused: Write to ${filePath}`)
    },
  )

  test("#given stock patch targets an ordinary source file #when the before hook runs #then it is allowed", async () => {
    const host = await directFixture()
    const patchText = "*** Begin Patch\n*** Add File: src/ordinary.ts\n+export const value = 1\n*** End Patch"

    await expect(host.dispatch("patch", { patchText })).resolves.toBeDefined()
  })

  test("#given no validated config #when the guard registers #then it stays inactive", async () => {
    const tools = createToolHookTestHost()
    const context = {
      location: { directory: process.cwd() },
      tool: tools.tool,
    } as Plugin.Context

    expect(await registerNotepadWriteGuard(context, undefined)).toBeUndefined()
    expect(tools.registered("execute.before")).toBe(0)
  })

  test("#given a non-local workspace #when the guard registers #then it stays inactive", async () => {
    const tools = createToolHookTestHost()
    const context = {
      location: { directory: process.cwd(), workspaceID: "wrk_fixture" },
      tool: tools.tool,
    } as Plugin.Context

    expect(await registerNotepadWriteGuard(context, {})).toBeUndefined()
    expect(tools.registered("execute.before")).toBe(0)
  })

  test("#when the host rejects the before-hook registration #then no hook remains installed", async () => {
    const tools = createToolHookTestHost()
    const failure = new Error("Unable to register notepad guard")
    const context = {
      location: { directory: process.cwd() },
      tool: {
        ...tools.tool,
        async hook() {
          throw failure
        },
      },
    } as Plugin.Context

    await expect(registerNotepadWriteGuard(context, {})).rejects.toBe(failure)
    expect(tools.registered("execute.before")).toBe(0)
  })

  test.each([
    { label: "enabled", experimentalV2: true, disabledHooks: [], active: true },
    { label: "exactly disabled", experimentalV2: true, disabledHooks: ["notepad-write-guard"], active: false },
    { label: "differently cased", experimentalV2: true, disabledHooks: ["NOTEPAD-WRITE-GUARD"], active: true },
    { label: "invalid config", experimentalV2: true, disabledHooks: "notepad-write-guard", active: false },
    { label: "preview off", experimentalV2: false, disabledHooks: [], active: false },
    { label: "preview unset", experimentalV2: undefined, disabledHooks: [], active: false },
    { label: "non-local workspace", experimentalV2: true, disabledHooks: [], sandbox: true, active: false },
  ])("#when $label #then server preview wiring and cleanup respect the hook gate", async ({ active, ...options }) => {
    const host = await serverFixture(options)
    const input = { path: ".omo/notepads/foo/decisions.md" }

    if (active) await expect(host.dispatch("write", input)).rejects.toThrow("Refused: Write to")
    else await expect(host.dispatch("write", input)).resolves.toBeDefined()

    await host.cleanup()
    await expect(host.dispatch("write", input)).resolves.toBeDefined()
    expect(host.tools.registered("execute.before")).toBe(0)
  })
})
