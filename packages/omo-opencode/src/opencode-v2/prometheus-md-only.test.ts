import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, sep } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, type ToolHooks } from "@opencode/plugin/promise/tool"
import type { AgentConfig } from "@opencode-ai/sdk"
import { PLANNING_CONSULT_WARNING, PLANNING_CONTEXT_OPEN } from "../hooks/prometheus-md-only/constants"
import { parsePatch } from "../hooks/prometheus-md-only/vendor/opencode-patch-parser"
import { createMcpTestHost } from "./mcp-test-host"
import { registerPrometheusMdOnlyGuard } from "./prometheus-md-only"
import { applyAgentPermissions } from "./roster-permissions"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type BeforeEvent = ToolHooks["execute.before"]
const RESTRICTION = "File operations restricted to .omo/*.md plan files only"

function patch(...lines: string[]): string {
  return ["*** Begin Patch", ...lines, "*** End Patch"].join("\n")
}

async function fixture(options: { experimentalV2?: boolean; disabledHooks?: unknown; agent?: string } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "omo-v2-planner-guard-"))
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
    location: { directory: project },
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
  let call = 0
  async function dispatch(tool: string, input: unknown, agent = options.agent ?? "prometheus") {
    const event: BeforeEvent = {
      tool,
      input,
      codemode: false,
      agent: Agent.ID.make(agent),
      sessionID: "session-fixture" as BeforeEvent["sessionID"],
      messageID: "message-fixture" as BeforeEvent["messageID"],
      id: CallID.make(`call-${++call}`),
    }
    await tools.dispatch("execute.before", event)
    return event
  }
  const restrict = async (tool: string, input: unknown, attempted: string) => {
    const error = await dispatch(tool, input).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(RESTRICTION)
    expect((error as Error).message).toContain(`Attempted to modify: ${attempted}.`)
  }
  return { cleanup, context, project, realRoot: realpathSync.native(project), dispatch, restrict, tools }
}

function linkDirectory(target: string, link: string) {
  if (process.platform === "win32") symlinkSync(target, link, "junction")
  else symlinkSync(relative(dirname(link), target), link, "dir")
}

describe("OpenCode 2 preview Prometheus markdown-only guard", () => {
  test.each([
    { label: "enabled", experimentalV2: true, disabledHooks: [], active: true },
    { label: "exactly disabled", experimentalV2: true, disabledHooks: ["prometheus-md-only"], active: false },
    { label: "differently cased", experimentalV2: true, disabledHooks: ["PROMETHEUS-MD-ONLY"], active: true },
    { label: "invalid config", experimentalV2: true, disabledHooks: "prometheus-md-only", active: false },
    { label: "preview off", experimentalV2: false, disabledHooks: [], active: false },
    { label: "preview unset", experimentalV2: undefined, disabledHooks: [], active: false },
  ])("#when $label #then preview setup, policy and cleanup respect the hook gate", async ({ active, ...options }) => {
    const host = await fixture(options)
    if (active) await expect(host.dispatch("edit", { path: "src/app.ts" })).rejects.toThrow(RESTRICTION)
    else await expect(host.dispatch("edit", { path: "src/app.ts" })).resolves.toBeDefined()

    await host.cleanup?.()
    await expect(host.dispatch("edit", { path: "src/app.ts" })).resolves.toBeDefined()
    expect(host.tools.registered("execute.before")).toBe(0)
  })

  test.each([
    "prometheus",
    "PROMETHEUS",
    "Prometheus - Plan Builder",
    "Prometheus - Planner",
    "Prometheus - OhMyOpenCode",
  ])("#given the preview or display agent name %s #then the guard enforces the plan policy", async (agent) => {
    const host = await fixture({ agent })
    await expect(host.dispatch("edit", { path: "src/app.ts" }, agent)).rejects.toThrow(RESTRICTION)
  })

  test.each(["build", "sisyphus", "plan", "planner", "explore"])(
    "#given the non-Prometheus agent %s #then the guard leaves writes alone",
    async (agent) => {
      const host = await fixture({ agent })
      const input = { path: "src/app.ts" }
      const event = await host.dispatch("edit", input, agent)
      expect(event.input).toBe(input)
    },
  )

  test.each([
    { tool: "Write", input: { filePath: "src/outside.ts" }, attempted: "src/outside.ts" },
    { tool: "Edit", input: { filePath: "src/outside.ts" }, attempted: "src/outside.ts" },
    { tool: "write", input: { path: "src/outside.ts" }, attempted: "src/outside.ts" },
    { tool: "edit", input: { path: "src/outside.ts" }, attempted: "src/outside.ts" },
    { tool: "MultiEdit", input: { file_path: "src/outside.ts" }, attempted: "src/outside.ts" },
    { tool: "multiedit", input: { file: "src/outside.ts" }, attempted: "src/outside.ts" },
    {
      tool: "apply_patch",
      input: { patchText: patch("*** Add File: src/outside.ts", "+x") },
      attempted: "src/outside.ts",
    },
    {
      tool: "patch",
      input: { patchText: patch("*** Add File: src/outside.ts", "+x") },
      attempted: "src/outside.ts",
    },
  ])("#when $tool targets a non-plan file #then it is denied before execution", async ({ tool, input, attempted }) => {
    const host = await fixture()
    await host.restrict(tool, input, attempted)
  })

  test.each([
    ".omo/plans/work-plan.md",
    ".omo\\plans\\work-plan.md",
    ".omo\\plans/work-plan.MD",
    "src/.omo/plans/work-plan.md",
  ])(
    "#given the allowed plan spelling %s #when edited #then the guard allows and canonicalizes it",
    async (spelling) => {
      const host = await fixture()
      const input = Object.freeze({ path: spelling, oldString: "before", newString: "after" })
      const event = await host.dispatch("edit", input)

      expect(event.input).not.toBe(input)
      expect(event.input).toMatchObject({ oldString: "before", newString: "after" })
      expect((event.input as { path: string }).path).toBe(
        join(host.realRoot, spelling.replaceAll("\\", sep).replace(/^src\//, "src/")),
      )
    },
  )

  test.each([
    "work.omo/plans/work-plan.md",
    ".omo-backup/plans/work-plan.md",
    ".omo/../secrets.md",
    ".omo/plans/state.json",
    "../outside.md",
    "/other/project/.omo/plans/x.md",
  ])("#when the planner targets the lookalike or escape %s #then it is denied", async (target) => {
    const host = await fixture()
    await host.restrict("edit", { path: target }, target)
  })

  test("#when a decoy path field hides an outside target #then every path field is validated", async () => {
    const host = await fixture()
    await host.restrict("edit", { filePath: ".omo/plans/work-plan.md", path: "src/outside.ts" }, "src/outside.ts")
  })

  test.each([
    { label: "missing path", input: {} },
    { label: "empty path", input: { path: "" } },
    { label: "non-string path", input: { path: 42 } },
    { label: "non-record input", input: "not-an-object" },
  ])("#given $label #when a file tool is called #then the guard fails closed", async ({ input }) => {
    const host = await fixture()
    await host.restrict("edit", input, "(unrecognized file argument)")
  })

  test("#when a hashline rename leaves .omo #then the guard blocks it", async () => {
    const host = await fixture()
    await host.restrict("edit", { path: ".omo/plans/work-plan.md", rename: "src/outside.ts" }, "src/outside.ts")
  })

  test("#when an allowed delete or rename stays in .omo #then both targets are canonicalized", async () => {
    const host = await fixture()
    const event = await host.dispatch("edit", {
      path: ".omo/plans/work-plan.md",
      rename: ".omo/plans/moved.md",
      delete: true,
    })
    expect(event.input).toMatchObject({
      path: join(host.realRoot, ".omo/plans/work-plan.md"),
      rename: join(host.realRoot, ".omo/plans/moved.md"),
    })
  })

  test.each(["read", "bash", "shell", "grep", "glob"])(
    "#when Prometheus calls the non-file tool %s #then the input is untouched",
    async (tool) => {
      const host = await fixture()
      const input = { path: "src/outside.ts", command: "echo ok", pattern: "x" }
      const event = await host.dispatch(tool, input)
      expect(event.input).toBe(input)
    },
  )

  test.each([
    { tool: "task", idempotentInput: { prompt: "Analyze" } },
    { tool: "call_omo_agent", idempotentInput: { prompt: "Analyze" } },
    { tool: "subagent", idempotentInput: { agent: "general", description: "Probe", prompt: "Analyze" } },
  ])(
    "#given $tool #when Prometheus delegates #then the planning warning is prepended once",
    async ({ tool, idempotentInput }) => {
      const host = await fixture()
      const input = Object.freeze({ ...idempotentInput })
      const event = await host.dispatch(tool, input)

      expect(event.input).not.toBe(input)
      expect((event.input as { prompt: string }).prompt).toBe(PLANNING_CONSULT_WARNING + "Analyze")
      expect((event.input as { prompt: string }).prompt.split(PLANNING_CONTEXT_OPEN).length - 1).toBe(1)

      const marked = { ...idempotentInput, prompt: `Keep ${PLANNING_CONTEXT_OPEN} once` }
      const second = await host.dispatch(tool, marked)
      expect(second.input).toBe(marked)
      expect(second.input).toMatchObject(marked)
    },
  )

  test("#when the planning prompt is missing or another agent delegates #then no warning is injected", async () => {
    const host = await fixture()
    const missing = { agent: "general", description: "Probe" }
    const missingEvent = await host.dispatch("subagent", missing, "prometheus")
    expect(missingEvent.input).toBe(missing)

    const input = { prompt: "Analyze" }
    const buildEvent = await host.dispatch("subagent", input, "build")
    expect(buildEvent.input).toBe(input)
  })

  test("#when a stock write targets a plan #then the frozen decoded input is replaced with the canonical path", async () => {
    const host = await fixture()
    const input = Object.freeze({ path: ".omo/plans/work-plan.md", content: "# Plan" })
    const event = await host.dispatch("write", input)
    expect(event.input).toMatchObject({
      path: join(host.realRoot, ".omo/plans/work-plan.md"),
      content: "# Plan",
    })
  })

  test("#when a patch adds a plan #then the body and hunk are rewritten to the physical path", async () => {
    const host = await fixture()
    const text = patch("*** Add File: .omo/plans/work-plan.md", "+# Plan")
    const event = await host.dispatch("patch", { patchText: text })

    const patched = event.input as { patchText: string }
    const expected = join(host.realRoot, ".omo/plans/work-plan.md")
    expect(patched.patchText).toContain(`*** Add File: ${expected}`)
    expect(patched.patchText).not.toContain(`*** Add File:${expected}`)
    expect(parsePatch(patched.patchText).hunks).toEqual([{ type: "add", path: expected, contents: "# Plan" }])
  })

  test("#when a stock patch header omits the space after the colon #then the rewritten header includes it", async () => {
    const host = await fixture()
    const text = patch("*** Add File:.omo/plans/no-space.md", "+# Plan")
    const event = await host.dispatch("patch", { patchText: text })
    const patched = event.input as { patchText: string }
    const expected = join(host.realRoot, ".omo/plans/no-space.md")
    expect(patched.patchText).toContain(`*** Add File: ${expected}\n`)
    expect(parsePatch(patched.patchText).hunks).toEqual([{ type: "add", path: expected, contents: "# Plan" }])
  })

  test("#given an already canonical path without the stock header space #then the rewrite still normalizes it", async () => {
    const host = await fixture()
    const expected = join(host.realRoot, ".omo/plans/already-canonical.md")
    const text = patch(`*** Add File:${expected}`, "+# Plan")
    const event = await host.dispatch("patch", { patchText: text })
    const patched = event.input as { patchText: string }
    expect(patched.patchText).toContain(`*** Add File: ${expected}\n`)
    expect(parsePatch(patched.patchText).hunks).toEqual([{ type: "add", path: expected, contents: "# Plan" }])
  })

  test("#when a patch moves a plan inside .omo #then both canonical targets round-trip", async () => {
    const host = await fixture()
    const text = patch(
      "*** Update File: .omo/plans/source.md",
      "*** Move to: .omo/plans/moved.md",
      "@@",
      "-before",
      "+after",
    )
    const event = await host.dispatch("patch", { patchText: text })
    const { hunks } = parsePatch((event.input as { patchText: string }).patchText)
    expect(hunks).toHaveLength(1)
    expect(hunks[0]).toMatchObject({
      type: "update",
      path: join(host.realRoot, ".omo", "plans", "source.md"),
      move_path: join(host.realRoot, ".omo", "plans", "moved.md"),
    })
    expect(hunks[0].type === "update" && hunks[0].chunks).toEqual([
      { old_lines: ["before"], new_lines: ["after"], change_context: undefined, is_end_of_file: undefined },
    ])
  })

  test.each([
    { label: "outside add", text: patch("*** Add File: src/outside.ts", "+x"), attempted: "src/outside.ts" },
    {
      label: "outside move",
      text: patch("*** Update File: .omo/plans/a.md", "*** Move to: src/outside.ts", "@@", "-x", "+y"),
      attempted: "src/outside.ts",
    },
    { label: "outside delete", text: patch("*** Delete File: src/outside.ts"), attempted: "src/outside.ts" },
    {
      label: "unknown header",
      text: patch("*** Add File: .omo/plans/a.md", "+# Plan", "*** Rename File: src/outside.ts"),
      attempted: "(unrecognized file argument)",
    },
    { label: "empty header", text: patch("*** Add File: "), attempted: "(unrecognized file argument)" },
    {
      label: "indented header",
      text: patch("   *** Add File: src/outside.ts", "+x"),
      attempted: "(unrecognized file argument)",
    },
    {
      label: "missing body field",
      input: { body: patch("*** Add File: src/outside.ts", "+x") },
      attempted: "(unrecognized file argument)",
    },
    {
      label: "missing end marker",
      text: "*** Begin Patch\n*** Add File: .omo/plans/a.md\n+# Plan",
      attempted: "(unrepresentable patch)",
    },
    {
      label: "header after end marker",
      text: `${patch("*** Add File: .omo/plans/new.md", "+ORIGINAL")}\n*** Delete File: .omo/ignored.md`,
      attempted: "(patch target round trip)",
    },
    {
      label: "standalone move directive",
      text: patch("*** Move to: .omo/plans/new.md"),
      attempted: "(patch target round trip)",
    },
  ])("#given a patch with $label #then it fails closed", async ({ text, input, attempted }) => {
    const host = await fixture()
    await host.restrict("patch", input ?? { patchText: text }, attempted)
  })

  test.each([
    {
      label: "CRLF",
      text: patch("*** Add File: .omo/plans/a.md", "+# Plan").replaceAll("\n", "\r\n"),
      contents: "# Plan\r",
    },
    { label: "U+2028 suffix", text: patch("*** Add File: .omo/plans/a.md\u2028", "+# Plan"), contents: "# Plan" },
    { label: "CR suffix", text: patch("*** Add File: .omo/plans/a.md\r", "+# Plan"), contents: "# Plan" },
  ])("#given a plan patch with $label #then it is allowed and rewritten", async ({ text, contents }) => {
    const host = await fixture()
    const event = await host.dispatch("patch", { patchText: text })
    const path = join(host.realRoot, ".omo/plans/a.md")
    expect(parsePatch((event.input as { patchText: string }).patchText).hunks).toEqual([
      { type: "add", path, contents },
    ])
  })

  test("#when the target appears after a trailing terminator #then an outside patch header still fails closed", async () => {
    const host = await fixture()
    for (const terminator of ["\r ", "\u2028", "\u2029"]) {
      await host.restrict(
        "patch",
        { patchText: patch(`*** Add File: src/outside.ts${terminator}`, "+x") },
        "src/outside.ts",
      )
    }
  })

  test("#given an internal junction #when a plan path traverses it #then the canonical physical path is used", async () => {
    const host = await fixture()
    mkdirSync(join(host.project, ".omo", "inside", "deep"), { recursive: true })
    linkDirectory(join(host.project, ".omo", "inside", "deep"), join(host.project, ".omo", "redirect"))
    const spelling = ".omo/redirect/../plan.md"
    const event = await host.dispatch("edit", { path: spelling, oldString: "a", newString: "b" })
    expect(event.input).toMatchObject({ path: join(host.realRoot, ".omo", "inside", "plan.md") })
  })

  test("#given a junction inside .omo to the source tree #when a plan path traverses it #then it is denied", async () => {
    const host = await fixture()
    mkdirSync(join(host.project, "src", "deep"), { recursive: true })
    linkDirectory(join(host.project, "src", "deep"), join(host.project, ".omo", "escape"))
    const spelling = ".omo/escape/../escaped.md"
    await host.restrict("edit", { path: spelling }, spelling)
  })

  test("#given .omo links to an in-project plans directory #when a plan is written #then the physical destination is used", async () => {
    const host = await fixture()
    rmSync(join(host.project, ".omo"), { recursive: true, force: true })
    mkdirSync(join(host.project, "docs", "plans"), { recursive: true })
    linkDirectory(join(host.project, "docs", "plans"), join(host.project, ".omo"))
    const event = await host.dispatch("edit", { path: ".omo/plans/x.md", oldString: "a", newString: "b" })
    expect(event.input).toMatchObject({ path: join(host.realRoot, "docs", "plans", "plans", "x.md") })
  })

  test("#given .omo links outside the project #then every plan path is denied", async () => {
    const host = await fixture()
    const outside = join(dirname(host.project), "outside-plans")
    rmSync(join(host.project, ".omo"), { recursive: true, force: true })
    mkdirSync(outside, { recursive: true })
    linkDirectory(outside, join(host.project, ".omo"))
    await host.restrict("edit", { path: ".omo/x.md" }, ".omo/x.md")
  })

  test("#given an allowed delete mode #when the final entry is a plan #then the entry path is canonicalized", async () => {
    const host = await fixture()
    const event = await host.dispatch("patch", { patchText: patch("*** Delete File: .omo/plans/a.md") })
    expect(parsePatch((event.input as { patchText: string }).patchText).hunks).toEqual([
      { type: "delete", path: join(host.realRoot, ".omo", "plans", "a.md") },
    ])
  })

  test("#when Prometheus preview permissions are applied #then edit is governed by the guard and shell stays denied", () => {
    const rules: Parameters<typeof applyAgentPermissions>[0] = []
    const config = { permission: { edit: "allow", bash: "allow" } } as AgentConfig
    applyAgentPermissions(rules, "prometheus", config, [], undefined, true)

    expect(rules).not.toContainEqual({ action: "edit", resource: "*", effect: "deny" })
    expect(rules).toContainEqual({ action: "shell", resource: "*", effect: "deny" })
  })

  test("#when the Prometheus guard is inactive #then edit remains denied", () => {
    const rules: Parameters<typeof applyAgentPermissions>[0] = []
    const config = { permission: { edit: "allow", bash: "allow" } } as AgentConfig
    applyAgentPermissions(rules, "prometheus", config, [], undefined, false)

    expect(rules).toContainEqual({ action: "edit", resource: "*", effect: "deny" })
    expect(rules).toContainEqual({ action: "shell", resource: "*", effect: "deny" })
  })

  test("#given a non-local workspace #when the guard registers #then it stays inactive", async () => {
    const tools = createToolHookTestHost()
    const ctx = {
      location: { directory: process.cwd(), workspaceID: "wrk_fixture" },
      tool: tools.tool,
    } as Plugin.Context
    expect(await registerPrometheusMdOnlyGuard(ctx, {})).toBeUndefined()
    expect(tools.registered("execute.before")).toBe(0)
  })

  test("#when the host rejects the before-hook registration #then no hook remains installed", async () => {
    const tools = createToolHookTestHost()
    const failure = new Error("Unable to register Prometheus guard")
    const ctx = {
      location: { directory: process.cwd() },
      tool: {
        ...tools.tool,
        async hook() {
          throw failure
        },
      },
    } as Plugin.Context

    await expect(registerPrometheusMdOnlyGuard(ctx, {})).rejects.toBe(failure)
    expect(tools.registered("execute.before")).toBe(0)
  })
})
