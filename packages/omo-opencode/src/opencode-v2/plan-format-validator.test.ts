import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, Error as ToolError, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { createMcpTestHost } from "./mcp-test-host"
import { registerPlanFormatValidator } from "./plan-format-validator"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type AfterEvent = ToolHooks["execute.after"]
type CompletedEvent = Extract<AfterEvent, { status: "completed" }>
type ErroredEvent = Extract<AfterEvent, { status: "error" }>

const WARNING = "<plan-format-warning>"
const OUTPUT = "write complete"
const EFFORT_PLAN = `# Plan

**Effort:** 200 hours

## TODOs
- [ ] 1. Implement the change

## Final Verification Wave
- [ ] F1. Verify the change
`
const MALFORMED_PLAN = `# Plan

## TODOs
- [ ] missing a numeric task label
`
const MIXED_MALFORMED_PLAN = `# Plan

## TODOs
- [ ] 1. Implement the change
- [ ] missing a numeric task label
`
const PROSE_ONLY_PLAN = `# Plan

## Todos
Describe the implementation work here.
`
const VALID_PLAN = `# Plan

## TODOs
- [ ] 1. Implement the change

## Final Verification Wave
- [ ] F1. Verify the change
`

function resultText(result: Result): string {
  if (typeof result.content === "string") return result.content
  if (Array.isArray(result.content)) {
    return result.content.map((part) => (part.type === "text" ? part.text : "")).join("")
  }
  if (typeof result.output === "string") return result.output
  return ""
}

function linkDirectory(target: string, link: string) {
  if (process.platform === "win32") symlinkSync(target, link, "junction")
  else symlinkSync(relative(dirname(link), target), link, "dir")
}

function completedEvent(tool: string, input: unknown, result: Result, call: number): CompletedEvent {
  return {
    tool,
    input,
    codemode: false,
    agent: Agent.ID.make("build"),
    sessionID: "session-fixture" as AfterEvent["sessionID"],
    messageID: "message-fixture" as AfterEvent["messageID"],
    id: CallID.make(`call-${call}`),
    status: "completed",
    result,
  }
}

async function directFixture(options: { workspaceID?: string; config?: OhMyOpenCodeConfig | undefined } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "omo-v2-plan-validator-"))
  const project = join(parent, "project")
  mkdirSync(join(project, ".omo", "plans"), { recursive: true })
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }))
  const tools = createToolHookTestHost()
  const context = {
    location: { directory: project, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
  } as Plugin.Context
  const cleanup = await registerPlanFormatValidator(context, "config" in options ? options.config : {})
  onTestFinished(async () => {
    await cleanup?.()
  })
  let call = 0
  async function dispatch(tool: string, input: unknown, result: Result = { content: OUTPUT }) {
    const event = completedEvent(tool, input, result, ++call)
    await tools.dispatch("execute.after", event)
    return event
  }
  async function dispatchError(tool: string, input: unknown, message = "write failed") {
    const event: ErroredEvent = {
      tool,
      input,
      codemode: false,
      agent: Agent.ID.make("build"),
      sessionID: "session-fixture" as AfterEvent["sessionID"],
      messageID: "message-fixture" as AfterEvent["messageID"],
      id: CallID.make(`call-${++call}`),
      status: "error",
      error: new ToolError({ message }),
    }
    await tools.dispatch("execute.after", event)
    return event
  }
  function planPath(relativePath = ".omo/plans/plan.md") {
    const path = join(project, relativePath)
    mkdirSync(dirname(path), { recursive: true })
    return path
  }
  return { parent, project, tools, cleanup, dispatch, dispatchError, planPath }
}

async function serverFixture(options: { experimentalV2?: boolean; disabledHooks?: unknown; sandbox?: boolean } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "omo-v2-plan-server-"))
  const project = join(parent, "project")
  mkdirSync(join(project, ".omo", "plans"), { recursive: true })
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
  async function dispatch(tool: string, input: unknown, result: Result = { content: OUTPUT }) {
    const event = completedEvent(tool, input, result, ++call)
    await tools.dispatch("execute.after", event)
    return event
  }
  return { project, tools, cleanup, dispatch }
}

describe("OpenCode 2 preview plan format validator", () => {
  test("#given an effort duration on a plan write #when the after hook runs #then it normalizes the file and appends the warning", async () => {
    const host = await directFixture()
    const file = host.planPath()
    writeFileSync(file, EFFORT_PLAN)

    const event = await host.dispatch("write", { path: ".omo/plans/plan.md" })

    const written = readFileSync(file, "utf8")
    expect(written).not.toContain("200 hours")
    expect(written).toContain("**Effort:** XL")
    expect(resultText(event.result)).toStartWith(OUTPUT)
    expect(resultText(event.result)).toContain(WARNING)
    expect(resultText(event.result)).toContain("Effort")
  })

  test("#given a day duration on a plan edit #when the after hook runs #then it maps to the matching band", async () => {
    const host = await directFixture()
    const file = host.planPath()
    writeFileSync(file, VALID_PLAN.replace("## TODOs", "**Effort:** 3 days\n\n## TODOs"))

    const event = await host.dispatch("edit", { path: ".omo/plans/plan.md" })

    expect(readFileSync(file, "utf8")).toContain("**Effort:** Large")
    expect(resultText(event.result)).toContain(WARNING)
  })

  test("#given a band-valued effort on a valid structured plan #when the after hook runs #then the file and output stay untouched", async () => {
    const host = await directFixture()
    const content = VALID_PLAN.replace("## TODOs", "**Effort:** Medium\n\n## TODOs")
    const file = host.planPath()
    writeFileSync(file, content)

    const event = await host.dispatch("write", { path: ".omo/plans/plan.md" })

    expect(readFileSync(file, "utf8")).toBe(content)
    expect(resultText(event.result)).toBe(OUTPUT)
  })

  test("#given a prose-only TODOs section #when the after hook runs #then it appends the structured-section warning", async () => {
    const host = await directFixture()
    const file = host.planPath()
    writeFileSync(file, PROSE_ONLY_PLAN)

    const event = await host.dispatch("write", { path: ".omo/plans/plan.md" })

    expect(resultText(event.result)).toStartWith(OUTPUT)
    expect(resultText(event.result)).toContain(WARNING)
  })

  test("#given malformed checkboxes and an array content result #when the after hook runs #then the warning is appended to the text content", async () => {
    const host = await directFixture()
    const file = host.planPath()
    writeFileSync(file, MALFORMED_PLAN)

    const event = await host.dispatch(
      "edit",
      { path: ".omo/plans/plan.md" },
      { content: [{ type: "text", text: "edit complete" }] },
    )

    expect(resultText(event.result)).toStartWith("edit complete")
    expect(resultText(event.result)).toContain(WARNING)
  })

  test.each([
    { label: "string content", make: (): Result => ({ content: OUTPUT }) },
    { label: "array content", make: (): Result => ({ content: [{ type: "text", text: OUTPUT }] }) },
    { label: "string output", make: (): Result => ({ output: OUTPUT }) },
  ])(
    "#given a $label result #when a malformed plan is written #then the warning reaches that result field",
    async ({ make }) => {
      const host = await directFixture()
      const file = host.planPath()
      writeFileSync(file, MALFORMED_PLAN)

      const event = await host.dispatch("write", { path: ".omo/plans/plan.md" }, make())

      expect(resultText(event.result)).toStartWith(OUTPUT)
      expect(resultText(event.result)).toContain(WARNING)
    },
  )

  test("#given a duplicate warning marker #when the after hook runs #then it does not warn or rewrite again", async () => {
    const host = await directFixture()
    const file = host.planPath()
    writeFileSync(file, EFFORT_PLAN)
    const initialOutput = `${OUTPUT}\n${WARNING}already emitted</plan-format-warning>`

    const event = await host.dispatch("write", { path: ".omo/plans/plan.md" }, { content: initialOutput })

    expect(resultText(event.result)).toBe(initialOutput)
    expect(readFileSync(file, "utf8")).toContain("200 hours")
  })

  test("#given a backslash plan spelling #when the after hook runs #then the plan is recognized", async () => {
    const host = await directFixture()
    const file = host.planPath()
    writeFileSync(file, MALFORMED_PLAN)

    const event = await host.dispatch("write", { path: ".omo\\plans\\plan.md" })

    expect(resultText(event.result)).toContain(WARNING)
  })

  test("#given mixed valid and malformed task checkboxes #when the after hook runs #then it appends the malformed-row warning", async () => {
    const host = await directFixture()
    const file = host.planPath()
    writeFileSync(file, MIXED_MALFORMED_PLAN)

    const event = await host.dispatch("write", { path: ".omo/plans/plan.md" })

    expect(resultText(event.result)).toStartWith(OUTPUT)
    expect(resultText(event.result)).toContain(WARNING)
    expect(resultText(event.result)).toContain("task checkbox(es)")
    expect(resultText(event.result)).toContain("only parsed **1**")
    expect(resultText(event.result)).not.toContain("no valid task rows")
  })

  test.each([
    {
      label: "empty decoy filePath",
      input: { filePath: "", path: ".omo/plans/plan.md" },
    },
    {
      label: "non-empty decoy filePath",
      input: { filePath: "src/ok.ts", path: ".omo/plans/plan.md" },
    },
  ])(
    "#given a decoy path field ($label) #when a malformed plan write runs #then the real plan is validated",
    async ({ input }) => {
      const host = await directFixture()
      const file = host.planPath()
      writeFileSync(file, `# Plan\n\n**Effort:** 200 hours\n\n## TODOs\n- [ ] missing a numeric task label\n`)

      const event = await host.dispatch("write", input)

      expect(readFileSync(file, "utf8")).toContain("**Effort:** XL")
      expect(resultText(event.result)).toContain(WARNING)
    },
  )

  test("#given a stock patch adds a malformed plan #when the after hook runs #then the warning and normalization apply", async () => {
    const host = await directFixture()
    const file = host.planPath()
    writeFileSync(file, `# Plan\n\n**Effort:** 200 hours\n\n## TODOs\n- [ ] missing a numeric task label\n`)
    const patchText = "*** Begin Patch\n*** Add File: .omo/plans/plan.md\n+# Plan\n*** End Patch"

    const event = await host.dispatch("patch", { patchText })

    expect(readFileSync(file, "utf8")).toContain("**Effort:** XL")
    expect(resultText(event.result)).toContain(WARNING)
  })

  test("#given a stock patch updates a malformed plan #when the after hook runs #then the warning and normalization apply", async () => {
    const host = await directFixture()
    const file = host.planPath()
    writeFileSync(file, `# Plan\n\n**Effort:** 200 hours\n\n## TODOs\n- [ ] missing a numeric task label\n`)
    const patchText =
      "*** Begin Patch\n*** Update File: .omo/plans/plan.md\n@@\n-# Plan\n+# Plan updated\n*** End Patch"

    const event = await host.dispatch("patch", { patchText })

    expect(readFileSync(file, "utf8")).toContain("**Effort:** XL")
    expect(resultText(event.result)).toContain(WARNING)
  })

  test("#given a stock patch moves a plan #when the after hook runs #then the moved plan is validated", async () => {
    const host = await directFixture()
    const source = host.planPath(".omo/plans/source.md")
    writeFileSync(source, VALID_PLAN)
    const moved = host.planPath(".omo/plans/moved.md")
    writeFileSync(moved, `# Plan\n\n**Effort:** 200 hours\n\n## TODOs\n- [ ] missing a numeric task label\n`)
    const patchText =
      "*** Begin Patch\n*** Update File: .omo/plans/source.md\n*** Move to: .omo/plans/moved.md\n@@\n-# Plan\n+# Plan\n*** End Patch"

    const event = await host.dispatch("patch", { patchText })

    expect(readFileSync(moved, "utf8")).toContain("**Effort:** XL")
    expect(resultText(event.result)).toContain(WARNING)
  })

  test("#given a stock patch deletes a plan #when the after hook runs #then the result stays untouched", async () => {
    const host = await directFixture()
    const file = host.planPath()
    const content = `# Plan\n\n**Effort:** 200 hours\n\n## TODOs\n- [ ] missing a numeric task label\n`
    writeFileSync(file, content)
    const patchText = "*** Begin Patch\n*** Delete File: .omo/plans/plan.md\n*** End Patch"

    const event = await host.dispatch("patch", { patchText })

    expect(resultText(event.result)).toBe(OUTPUT)
    expect(readFileSync(file, "utf8")).toBe(content)
  })

  test.each([
    { label: "non-plan file", tool: "write", path: "notes.md" },
    { label: "legacy plans directory", tool: "write", path: ".sisyphus/plans/plan.md" },
    { label: "read tool", tool: "read", path: ".omo/plans/plan.md" },
    { label: "unsupported tool", tool: "bash", path: ".omo/plans/plan.md" },
    { label: "missing path", tool: "write", path: undefined },
    { label: "non-string path", tool: "write", path: 42 },
  ])("#given $label #when the after hook runs #then it leaves output and files untouched", async ({ tool, path }) => {
    const host = await directFixture()
    const file = typeof path === "string" ? join(host.project, path) : undefined
    if (file) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, EFFORT_PLAN)
    }
    const input = path === undefined ? {} : { path }

    const event = await host.dispatch(tool, input)

    expect(resultText(event.result)).toBe(OUTPUT)
    if (file) expect(readFileSync(file, "utf8")).toBe(EFFORT_PLAN)
  })

  test("#given a missing plan file #when the after hook runs #then it leaves the result untouched", async () => {
    const host = await directFixture()

    const event = await host.dispatch("write", { path: ".omo/plans/missing.md" })

    expect(resultText(event.result)).toBe(OUTPUT)
  })

  test("#given a non-record input #when the after hook runs #then it leaves the result untouched", async () => {
    const host = await directFixture()
    writeFileSync(host.planPath(), MALFORMED_PLAN)

    const event = await host.dispatch("write", "not-an-object")

    expect(resultText(event.result)).toBe(OUTPUT)
  })

  test("#given a failed write #when the error after hook runs #then the plan is not normalized or warned", async () => {
    const host = await directFixture()
    const file = host.planPath()
    writeFileSync(file, EFFORT_PLAN)

    const event = await host.dispatchError("write", { path: ".omo/plans/plan.md" }, "write failed")

    expect(event.error.message).toBe("write failed")
    expect(readFileSync(file, "utf8")).toContain("200 hours")
  })

  test("#given a relative path outside the workspace #when the after hook runs #then the outside plan is not rewritten", async () => {
    const host = await directFixture()
    const outside = join(host.parent, "outside", ".omo", "plans")
    mkdirSync(outside, { recursive: true })
    const outsideFile = join(outside, "plan.md")
    writeFileSync(outsideFile, EFFORT_PLAN)

    const event = await host.dispatch("write", { path: "../outside/.omo/plans/plan.md" })

    expect(resultText(event.result)).toBe(OUTPUT)
    expect(readFileSync(outsideFile, "utf8")).toBe(EFFORT_PLAN)
  })

  test("#given an absolute path outside the workspace #when the after hook runs #then the outside plan is not rewritten", async () => {
    const host = await directFixture()
    const outside = join(host.parent, "outside", ".omo", "plans")
    mkdirSync(outside, { recursive: true })
    const outsideFile = join(outside, "plan.md")
    writeFileSync(outsideFile, EFFORT_PLAN)

    const event = await host.dispatch("write", { path: outsideFile })

    expect(resultText(event.result)).toBe(OUTPUT)
    expect(readFileSync(outsideFile, "utf8")).toBe(EFFORT_PLAN)
  })

  test("#given .omo links outside the workspace #when the plan path is written #then the outside plan is not rewritten", async () => {
    const host = await directFixture()
    const outside = join(host.parent, "outside")
    mkdirSync(join(outside, "plans"), { recursive: true })
    const outsideFile = join(outside, "plans", "plan.md")
    writeFileSync(outsideFile, EFFORT_PLAN)
    rmSync(join(host.project, ".omo"), { recursive: true, force: true })
    linkDirectory(outside, join(host.project, ".omo"))

    const event = await host.dispatch("write", { path: ".omo/plans/plan.md" })

    expect(resultText(event.result)).toBe(OUTPUT)
    expect(readFileSync(outsideFile, "utf8")).toBe(EFFORT_PLAN)
  })

  test("#given .omo/plans links into the source tree #when the plan path is written #then the source file is not rewritten", async () => {
    const host = await directFixture()
    const sourceFile = join(host.project, "src", "plan.md")
    mkdirSync(dirname(sourceFile), { recursive: true })
    writeFileSync(sourceFile, EFFORT_PLAN)
    rmSync(join(host.project, ".omo", "plans"), { recursive: true, force: true })
    linkDirectory(join(host.project, "src"), join(host.project, ".omo", "plans"))

    const event = await host.dispatch("write", { path: ".omo/plans/plan.md" })

    expect(resultText(event.result)).toBe(OUTPUT)
    expect(readFileSync(sourceFile, "utf8")).toBe(EFFORT_PLAN)
  })

  test("#given a traversal out of the plans directory #when the after hook runs #then the other .omo file is not rewritten", async () => {
    const host = await directFixture()
    const otherFile = join(host.project, ".omo", "other.md")
    writeFileSync(otherFile, EFFORT_PLAN)

    const event = await host.dispatch("write", { path: ".omo/plans/../other.md" })

    expect(resultText(event.result)).toBe(OUTPUT)
    expect(readFileSync(otherFile, "utf8")).toBe(EFFORT_PLAN)
  })

  test("#given no validated config #when the validator registers #then it stays inactive", async () => {
    const tools = createToolHookTestHost()
    const context = {
      location: { directory: process.cwd() },
      tool: tools.tool,
    } as Plugin.Context

    expect(await registerPlanFormatValidator(context, undefined)).toBeUndefined()
    expect(tools.registered("execute.after")).toBe(0)
  })

  test("#given a non-local workspace #when the validator registers #then it stays inactive", async () => {
    const tools = createToolHookTestHost()
    const context = {
      location: { directory: process.cwd(), workspaceID: "wrk_fixture" },
      tool: tools.tool,
    } as Plugin.Context

    expect(await registerPlanFormatValidator(context, {})).toBeUndefined()
    expect(tools.registered("execute.after")).toBe(0)
  })

  test("#when the host rejects the after-hook registration #then no hook remains installed", async () => {
    const tools = createToolHookTestHost()
    const failure = new Error("Unable to register plan format validator")
    const context = {
      location: { directory: process.cwd() },
      tool: {
        ...tools.tool,
        async hook() {
          throw failure
        },
      },
    } as Plugin.Context

    await expect(registerPlanFormatValidator(context, {})).rejects.toBe(failure)
    expect(tools.registered("execute.after")).toBe(0)
  })

  test.each([
    { label: "enabled", experimentalV2: true, disabledHooks: [], active: true },
    { label: "exactly disabled", experimentalV2: true, disabledHooks: ["plan-format-validator"], active: false },
    { label: "differently cased", experimentalV2: true, disabledHooks: ["PLAN-FORMAT-VALIDATOR"], active: true },
    { label: "invalid config", experimentalV2: true, disabledHooks: "plan-format-validator", active: false },
    { label: "preview off", experimentalV2: false, disabledHooks: [], active: false },
    { label: "preview unset", experimentalV2: undefined, disabledHooks: [], active: false },
    { label: "non-local workspace", experimentalV2: true, disabledHooks: [], sandbox: true, active: false },
  ])("#when $label #then server preview wiring and cleanup respect the hook gate", async ({ active, ...options }) => {
    const host = await serverFixture(options)
    const file = join(host.project, ".omo", "plans", "plan.md")
    writeFileSync(file, MALFORMED_PLAN)

    const first = await host.dispatch("write", { path: ".omo/plans/plan.md" })
    if (active) expect(resultText(first.result)).toContain(WARNING)
    else expect(resultText(first.result)).toBe(OUTPUT)

    await host.cleanup()
    const second = await host.dispatch("write", { path: ".omo/plans/plan.md" })
    expect(resultText(second.result)).toBe(OUTPUT)
    expect(host.tools.registered("execute.after")).toBe(0)
  })
})
