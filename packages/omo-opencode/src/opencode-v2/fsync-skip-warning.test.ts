import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, Error as ToolError, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { classifyPathEnvironment } from "../shared/classify-path-environment"
import { clearAllSkips, recordFsyncSkip, type FsyncSkipEntry } from "../shared/fsync-skip-tracker"
import { formatFsyncSkipWarning } from "../shared/fsync-skip-warning-formatter"
import {
  FSYNC_SKIP_MAX_PENDING_STARTS,
  registerFsyncSkipWarning,
  type FsyncSkipWarningDeps,
} from "./fsync-skip-warning"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type BeforeEvent = ToolHooks["execute.before"]
type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>
type Errored = Extract<AfterEvent, { status: "error" }>
type CallKey = { sessionID?: string; messageID?: string; id?: string }

const originalNow = Date.now
let nowValue = 1_700_000_000_000

function advanceClock(ms = 1): void {
  nowValue += ms
}

function makeConfig(overrides: { disabled_hooks?: string[] } = {}): OhMyOpenCodeConfig {
  return unsafeTestValue<OhMyOpenCodeConfig>({ ...overrides })
}

function callInput(overrides: CallKey & { tool?: string } = {}): BeforeEvent {
  return {
    tool: overrides.tool ?? "write",
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID: (overrides.sessionID ?? "ses_fsync") as BeforeEvent["sessionID"],
    messageID: (overrides.messageID ?? "msg_fsync") as BeforeEvent["messageID"],
    id: CallID.make(overrides.id ?? "call_fixture"),
    input: {},
  }
}

function completedAfter(overrides: CallKey & { tool?: string; result?: Result } = {}): Completed {
  return { ...callInput(overrides), status: "completed", result: overrides.result ?? { content: "base" } }
}

function erroredAfter(overrides: CallKey & { tool?: string; message?: string } = {}): Errored {
  return {
    ...callInput(overrides),
    status: "error",
    error: new ToolError({ message: overrides.message ?? "boom" }),
  }
}

function recordSkip(filePath = "/Users/x/OneDrive/a"): FsyncSkipEntry {
  const entry = {
    filePath,
    contextLabel: `atomicWrite:${filePath}`,
    errorCode: "EPERM",
    message: "operation not permitted",
    pathClassification: classifyPathEnvironment(filePath),
  }
  recordFsyncSkip(entry)
  return { ...entry, timestamp: nowValue }
}

async function armAndSkip(tools: ReturnType<typeof createToolHookTestHost>, key: CallKey = {}, filePath?: string) {
  await tools.dispatch("execute.before", callInput(key))
  advanceClock()
  const entry = recordSkip(filePath)
  return { key, entry, warning: formatFsyncSkipWarning([entry]) }
}

type ToolCtx = Pick<Plugin.Context, "location" | "tool">

function createFixture(
  options: { config?: OhMyOpenCodeConfig; workspaceID?: string; deps?: FsyncSkipWarningDeps } = {},
) {
  const tools = createToolHookTestHost()
  const ctx = unsafeTestValue<ToolCtx>({
    location: { directory: "/workspace", ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
  })
  return {
    tools,
    ctx,
    config: "config" in options ? options.config : makeConfig(),
    deps: options.deps,
  }
}

async function setup(options: { config?: OhMyOpenCodeConfig; workspaceID?: string; deps?: FsyncSkipWarningDeps } = {}) {
  const fixture = createFixture(options)
  const cleanup = await registerFsyncSkipWarning(fixture.ctx, fixture.config, options.deps)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { ...fixture, cleanup }
}

async function serverFixture(options: { experimentalV2?: boolean; config?: unknown; workspaceID?: string } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "omo-v2-fsync-skip-warning-"))
  const project = join(parent, "project")
  mkdirSync(join(project, ".omo"), { recursive: true })
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }))
  writeFileSync(join(project, ".omo", "omo.json"), JSON.stringify({ "[opencode]": options.config ?? {} }))
  const tools = createToolHookTestHost()
  const events = {
    subscribe: () =>
      (async function* () {
        yield* []
      })(),
  }
  const storage = {
    async get() {
      return undefined
    },
    async set() {},
    async remove() {},
    async scan() {
      return { entries: [] }
    },
  }
  const sessions = createSessionHookTestHost()
  const experimentalV2 = "experimentalV2" in options ? options.experimentalV2 : true
  const context = unsafeTestValue<Plugin.Context>({
    app: { version: "2.5.1" },
    options: experimentalV2 === undefined ? {} : { experimentalV2 },
    location: { directory: project, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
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
    event: events,
    storage,
  })
  const cleanup = await opencodeV2Server.setup(context)
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { cleanup, tools }
}

describe("OpenCode 2 preview fsync skip warning", () => {
  beforeEach(() => {
    clearAllSkips()
    nowValue = 1_700_000_000_000
    Date.now = () => nowValue
  })

  afterEach(() => {
    clearAllSkips()
    Date.now = originalNow
  })

  test.each([
    { label: "missing config", value: undefined as OhMyOpenCodeConfig | undefined, active: false },
    {
      label: "disabled hook",
      value: makeConfig({ disabled_hooks: ["fsync-skip-warning"] }),
      active: false,
    },
    {
      label: "differently cased disabled hook name",
      value: makeConfig({ disabled_hooks: ["FSYNC-SKIP-WARNING"] }),
      active: true,
    },
    { label: "valid config", value: makeConfig(), active: true },
  ])(
    "#given $label #when registered #then hooks follow the gate and cleanup is idempotent",
    async ({ value, active }) => {
      // given
      const fixture = createFixture({ config: value })

      // when
      const cleanup = await registerFsyncSkipWarning(fixture.ctx, value, fixture.deps)

      // then
      expect(Boolean(cleanup)).toBe(active)
      expect(fixture.tools.registered("execute.before")).toBe(active ? 1 : 0)
      expect(fixture.tools.registered("execute.after")).toBe(active ? 1 : 0)
      await cleanup?.()
      await cleanup?.()
      expect(fixture.tools.registered("execute.before")).toBe(0)
      expect(fixture.tools.registered("execute.after")).toBe(0)
    },
  )

  test("#given a non-local workspace #when registered #then no hooks are registered", async () => {
    // given
    const fixture = createFixture({ workspaceID: "wrk_remote" })

    // when
    const cleanup = await registerFsyncSkipWarning(fixture.ctx, fixture.config, fixture.deps)

    // then
    expect(cleanup).toBeUndefined()
    expect(fixture.tools.registered("execute.before")).toBe(0)
    expect(fixture.tools.registered("execute.after")).toBe(0)
  })

  test("#given a call start and a recorded skip after it #when the call completes #then the exact warning is appended and drained", async () => {
    // given
    const { tools } = await setup()
    const key = { id: "call_string" }
    const { warning } = await armAndSkip(tools, key)

    // when
    const event = completedAfter({ ...key, result: { content: "base" } })
    await tools.dispatch("execute.after", event)

    // then
    expect(warning).toContain("---")
    expect(warning).toContain("[fsync-skipped] 1 write(s) bypassed fsync")
    expect(warning).toContain("Detected environment: OneDrive")
    expect(warning).toContain("/Users/x/OneDrive/a")
    expect(event.result.content).toBe(`base\n\n${warning}`)

    // when: a later call completes without new skips
    const later = completedAfter({ id: "call_later", result: { content: "base" } })
    await tools.dispatch("execute.after", later)

    // then: the warning was drained and is not repeated
    expect(later.result.content).toBe("base")
  })

  test("#given no skips happen during a call #when it completes #then the result object and output stay untouched", async () => {
    // given
    const { tools } = await setup()
    await tools.dispatch("execute.before", callInput({ id: "call_clean" }))
    advanceClock()

    // when
    const event = completedAfter({ id: "call_clean", result: { content: "base" } })
    const original = event.result
    await tools.dispatch("execute.after", event)

    // then
    expect(event.result).toBe(original)
    expect(event.result.content).toBe("base")
  })

  test("#given a skip before the call start and a skip during the call #when it completes #then only the later skip is reported and the earlier one stays queued", async () => {
    // given
    const { tools } = await setup()
    const early = recordSkip("/tmp/early")
    advanceClock(10)
    await tools.dispatch("execute.before", callInput({ id: "call_window" }))
    advanceClock(10)
    const during = recordSkip("/tmp/during")

    // when
    const event = completedAfter({ id: "call_window", result: { content: "base" } })
    await tools.dispatch("execute.after", event)

    // then
    expect(event.result.content).toContain("/tmp/during")
    expect(event.result.content).not.toContain("/tmp/early")
    expect(event.result.content).toContain(formatFsyncSkipWarning([during]))

    // when: an unmatched after hook runs for another call
    const unmatched = completedAfter({ id: "call_unmatched", result: { content: "other" } })
    await tools.dispatch("execute.after", unmatched)

    // then: queued earlier skip is drained with a zero start watermark
    expect(unmatched.result.content).toBe(`other\n\n${formatFsyncSkipWarning([early])}`)
  })

  test("#given parallel calls #when both complete after a skip #then the call whose watermark precedes the skip reports it once", async () => {
    // given
    const { tools } = await setup()
    await tools.dispatch("execute.before", callInput({ id: "call_a" }))
    advanceClock()
    await tools.dispatch("execute.before", callInput({ id: "call_b" }))
    advanceClock()
    const skip = recordSkip("/tmp/parallel")

    // when
    const first = completedAfter({ id: "call_a", result: { content: "A" } })
    const second = completedAfter({ id: "call_b", result: { content: "B" } })
    await tools.dispatch("execute.after", first)
    await tools.dispatch("execute.after", second)

    // then
    expect(first.result.content).toBe(`A\n\n${formatFsyncSkipWarning([skip])}`)
    expect(second.result.content).toBe("B")
  })

  test("#given a completed call with media and text parts #when the warning is appended #then only the last text part changes", async () => {
    // given
    const { tools } = await setup()
    const { warning } = await armAndSkip(tools, { id: "call_parts" })
    const filePart = Object.freeze({ type: "file", uri: "file:///fixture.png", mime: "image/png" } as const)
    const firstText = Object.freeze({ type: "text", text: "first" } as const)
    const lastText = Object.freeze({ type: "text", text: "last" } as const)
    const trailingFile = Object.freeze({ type: "file", uri: "file:///fixture.txt", mime: "text/plain" } as const)

    // when
    const event = completedAfter({
      id: "call_parts",
      result: { content: Object.freeze([filePart, firstText, lastText, trailingFile]) },
    })
    await tools.dispatch("execute.after", event)

    // then
    expect(event.result.content).toEqual([
      filePart,
      firstText,
      { type: "text", text: `last\n\n${warning}` },
      trailingFile,
    ])
  })

  test("#given media-only or empty or missing content #when the warning is appended #then a text warning part is added", async () => {
    // given
    const { tools } = await setup()
    const filePart = Object.freeze({ type: "file", uri: "file:///fixture.png", mime: "image/png" } as const)

    // when: media-only parts
    const mediaOnly = await armAndSkip(tools, { id: "call_media" })
    const mediaEvent = completedAfter({ id: "call_media", result: { content: [filePart] } })
    await tools.dispatch("execute.after", mediaEvent)

    // when: empty parts
    const empty = await armAndSkip(tools, { id: "call_empty_parts" })
    const emptyEvent = completedAfter({ id: "call_empty_parts", result: { content: [] } })
    await tools.dispatch("execute.after", emptyEvent)

    // when: no content or output
    const missing = await armAndSkip(tools, { id: "call_missing" })
    const missingEvent = completedAfter({ id: "call_missing", result: {} })
    await tools.dispatch("execute.after", missingEvent)

    // then
    expect(mediaEvent.result.content).toEqual([filePart, { type: "text", text: mediaOnly.warning }])
    expect(emptyEvent.result.content).toEqual([{ type: "text", text: empty.warning }])
    expect(missingEvent.result.content).toBe(missing.warning)
  })

  test("#given output and structured output result forms #when the warning is appended #then the output field is updated and metadata is preserved", async () => {
    // given
    const { tools } = await setup()
    const metadata = Object.freeze({ source: "fixture" })

    // when: legacy output string
    const outputSkip = await armAndSkip(tools, { id: "call_output" })
    const outputEvent = completedAfter({
      id: "call_output",
      result: { output: "raw output", metadata },
    })
    await tools.dispatch("execute.after", outputEvent)

    // when: nested output record
    const nested = Object.freeze({ output: "nested output", extra: 7 })
    const nestedSkip = await armAndSkip(tools, { id: "call_nested" })
    const nestedEvent = completedAfter({
      id: "call_nested",
      result: { output: nested },
    })
    await tools.dispatch("execute.after", nestedEvent)

    // then
    expect(outputEvent.result).toEqual({ output: `raw output\n\n${outputSkip.warning}`, metadata })
    expect(outputEvent.result.metadata).toBe(metadata)
    expect(nestedEvent.result).toEqual({ output: { output: `nested output\n\n${nestedSkip.warning}`, extra: 7 } })
  })

  test("#given a call errors after a skip #when execute.after runs #then the warning is appended to the error message", async () => {
    // given
    const { tools } = await setup()
    const { warning } = await armAndSkip(tools, { id: "call_error" })

    // when
    const event = erroredAfter({ id: "call_error", message: "boom" })
    await tools.dispatch("execute.after", event)

    // then
    expect(event.error.message).toBe(`boom\n\n${warning}`)
    expect(event.error).toBeInstanceOf(ToolError)
  })

  test("#given same call id under different session and message IDs #when each completes #then each drains with its own start timestamp", async () => {
    // given
    const timestamps: number[] = []
    const { tools } = await setup({
      deps: {
        now: () => nowValue,
        drainSkipsAfter: (timestampMs) => {
          timestamps.push(timestampMs)
          return []
        },
      },
    })
    const keyA = { sessionID: "ses_a", messageID: "msg_a", id: "call_shared" }
    const keyB = { sessionID: "ses_b", messageID: "msg_a", id: "call_shared" }
    const keyC = { sessionID: "ses_a", messageID: "msg_b", id: "call_shared" }
    const startA = nowValue
    await tools.dispatch("execute.before", callInput(keyA))
    advanceClock(10)
    const startB = nowValue
    await tools.dispatch("execute.before", callInput(keyB))
    advanceClock(10)
    const startC = nowValue
    await tools.dispatch("execute.before", callInput(keyC))

    // when
    await tools.dispatch("execute.after", completedAfter({ ...keyA, result: { content: "A" } }))
    await tools.dispatch("execute.after", completedAfter({ ...keyB, result: { content: "B" } }))
    await tools.dispatch("execute.after", completedAfter({ ...keyC, result: { content: "C" } }))
    const unmatched = completedAfter({ id: "call_other", result: { content: "other" } })
    await tools.dispatch("execute.after", unmatched)

    // then
    expect(timestamps).toEqual([startA, startB, startC, 0])
    expect(unmatched.result.content).toBe("other")
  })

  test("#given more than the pending map bound #when starts are tracked #then only the newest entries remain", async () => {
    // given
    expect(FSYNC_SKIP_MAX_PENDING_STARTS).toBe(1024)
    const timestamps: number[] = []
    const { tools } = await setup({
      deps: {
        now: () => nowValue,
        drainSkipsAfter: (timestampMs) => {
          timestamps.push(timestampMs)
          return []
        },
      },
    })
    const starts: number[] = []

    // when
    for (let index = 0; index <= FSYNC_SKIP_MAX_PENDING_STARTS; index += 1) {
      starts.push(nowValue)
      await tools.dispatch("execute.before", callInput({ id: `call_${index}` }))
      advanceClock()
    }
    await tools.dispatch("execute.after", completedAfter({ id: "call_0", result: { content: "oldest" } }))
    await tools.dispatch("execute.after", completedAfter({ id: "call_1", result: { content: "kept" } }))
    await tools.dispatch(
      "execute.after",
      completedAfter({ id: `call_${FSYNC_SKIP_MAX_PENDING_STARTS}`, result: { content: "newest" } }),
    )

    // then
    expect(timestamps).toEqual([0, starts[1], starts[FSYNC_SKIP_MAX_PENDING_STARTS]])
  })

  test("#given pending starts #when cleanup runs twice #then hooks are removed, idempotent, and late dispatches are ignored", async () => {
    // given
    const { tools, cleanup } = await setup()
    await tools.dispatch("execute.before", callInput({ id: "call_cleanup" }))

    // when
    await cleanup?.()
    await cleanup?.()

    // then
    expect(tools.registered("execute.before")).toBe(0)
    expect(tools.registered("execute.after")).toBe(0)
    const event = completedAfter({ id: "call_cleanup", result: { content: "base" } })
    await tools.dispatch("execute.after", event)
    expect(event.result.content).toBe("base")
  })

  test("#given retained handler references #when cleanup runs #then late calls stay inactive and do not drain skips", async () => {
    // given
    const handlers = new Map<string, (event: unknown) => void>()
    let drainCalls = 0
    const ctx = unsafeTestValue<ToolCtx>({
      location: { directory: "/workspace" },
      tool: {
        async hook(name, handler) {
          handlers.set(name, unsafeTestValue<(event: unknown) => void>(handler))
          return { async dispose() {} }
        },
      },
    })
    const cleanup = await registerFsyncSkipWarning(ctx, makeConfig(), {
      now: () => nowValue,
      drainSkipsAfter: () => {
        drainCalls += 1
        return []
      },
    })
    const before = handlers.get("execute.before")
    const after = handlers.get("execute.after")
    if (!before || !after) throw new Error("expected handlers")
    before(callInput({ id: "call_retained" }))

    // when
    await cleanup?.()
    const event = completedAfter({ id: "call_retained", result: { content: "base" } })
    after(event)

    // then
    expect(drainCalls).toBe(0)
    expect(event.result.content).toBe("base")
  })

  test("#given the second hook registration fails #when registering #then the first hook is rolled back", async () => {
    // given
    const tools = createToolHookTestHost()
    const failure = new Error("hook registration failed")
    const ctx = unsafeTestValue<ToolCtx>({
      location: { directory: "/workspace" },
      tool: {
        ...tools.tool,
        async hook(name, handler) {
          if (name === "execute.after") throw failure
          return tools.tool.hook(name, handler)
        },
      },
    })

    // when / then
    await expect(registerFsyncSkipWarning(ctx, makeConfig())).rejects.toBe(failure)
    expect(tools.registered("execute.before")).toBe(0)
  })

  test("#given cleanup disposals reject #when cleanup runs #then errors are aggregated and a repeat call resolves", async () => {
    // given
    const tools = createToolHookTestHost()
    const failure = new Error("dispose failed")
    let disposeCalls = 0
    const ctx = unsafeTestValue<ToolCtx>({
      location: { directory: "/workspace" },
      tool: {
        ...tools.tool,
        async hook(name, handler) {
          const registration = await tools.tool.hook(name, handler)
          return {
            async dispose() {
              disposeCalls += 1
              await registration.dispose()
              throw failure
            },
          }
        },
      },
    })
    const cleanup = await registerFsyncSkipWarning(ctx, makeConfig())
    if (!cleanup) throw new Error("expected cleanup")

    // when / then
    await expect(cleanup()).rejects.toBeInstanceOf(AggregateError)
    await expect(cleanup()).resolves.toBeUndefined()
    expect(disposeCalls).toBe(2)
    expect(tools.registered("execute.before")).toBe(0)
    expect(tools.registered("execute.after")).toBe(0)
  })

  test.each([
    { label: "preview off", experimentalV2: false, config: {}, active: false },
    { label: "preview unset", experimentalV2: undefined, config: {}, active: false },
    { label: "invalid config", config: { disabled_hooks: "fsync-skip-warning" }, active: false },
    {
      label: "disabled hook",
      config: { disabled_hooks: ["fsync-skip-warning"] },
      active: false,
    },
    { label: "non-local workspace", config: {}, workspaceID: "wrk_remote", active: false },
    { label: "enabled", config: {}, active: true },
  ])(
    "#when $label #then the warning hook is active only for a valid local preview with the hook enabled",
    async ({ active, ...options }) => {
      // given
      const host = await serverFixture(options)
      await host.tools.dispatch("execute.before", callInput({ tool: "fixture_tool", id: "call_server" }))
      advanceClock()
      const entry = recordSkip("/tmp/server")

      // when
      const event = completedAfter({ tool: "fixture_tool", id: "call_server", result: { content: "base" } })
      await host.tools.dispatch("execute.after", event)

      // then
      expect(event.result.content).toBe(active ? `base\n\n${formatFsyncSkipWarning([entry])}` : "base")
      await host.cleanup?.()
      expect(host.tools.registered("execute.before")).toBe(0)
      expect(host.tools.registered("execute.after")).toBe(0)
    },
  )
})
