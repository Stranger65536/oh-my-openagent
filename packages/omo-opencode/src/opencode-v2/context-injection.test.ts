import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, Error as ToolError, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { registerContextInjection } from "./context-injection"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>

const invocation = {
  agent: Agent.ID.make("build"),
  sessionID: "session-a" as AfterEvent["sessionID"],
  messageID: "message-a" as AfterEvent["messageID"],
  id: CallID.make("call-a"),
  codemode: false,
}
const readOutput = { type: "text", offset: 1, content: "const value = 1" }

interface EmittedEvent {
  type: string
  data: { sessionID: string; [key: string]: unknown }
  location?: { directory: string; workspaceID?: string }
}

function createEventHost(directory: string) {
  type Subscriber = {
    types: readonly string[]
    queue: Array<{ event: EmittedEvent; delivered: PromiseWithResolvers<void> }>
    wake?: () => void
    closed: boolean
  }
  const subscribers = new Set<Subscriber>()
  const wake = (subscriber: Subscriber) => {
    const resolve = subscriber.wake
    subscriber.wake = undefined
    resolve?.()
  }
  return {
    subscribe({ types, signal }: { types?: readonly string[]; signal?: AbortSignal }): AsyncIterable<unknown> {
      const subscriber: Subscriber = { types: types ?? [], queue: [], closed: false }
      subscribers.add(subscriber)
      const abort = () => {
        subscriber.closed = true
        wake(subscriber)
      }
      if (signal?.aborted) subscriber.closed = true
      else signal?.addEventListener("abort", abort, { once: true })
      return (async function* () {
        try {
          while (!subscriber.closed) {
            if (subscriber.queue.length === 0) {
              await new Promise<void>((resolve) => {
                subscriber.wake = resolve
                if (subscriber.closed) resolve()
              })
            }
            while (subscriber.queue.length > 0 && !subscriber.closed) {
              const item = subscriber.queue.shift()
              if (!item) break
              yield item.event
              item.delivered.resolve()
            }
          }
        } finally {
          signal?.removeEventListener("abort", abort)
          subscribers.delete(subscriber)
        }
      })()
    },
    async emitAndWait(event: EmittedEvent) {
      const deliveries: Promise<void>[] = []
      for (const subscriber of subscribers) {
        if (!subscriber.types.includes(event.type)) continue
        const delivered = Promise.withResolvers<void>()
        subscriber.queue.push({
          event: { id: `evt_${event.type}`, location: { directory, workspaceID: undefined }, ...event },
          delivered,
        })
        wake(subscriber)
        deliveries.push(delivered.promise)
      }
      if (deliveries.length === 0) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all(deliveries),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`event ${event.type} was not processed`)), 2_000)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

function projectFixture() {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-context-"))
  const project = join(root, "project")
  const home = join(root, "home")
  mkdirSync(join(project, ".git"), { recursive: true })
  mkdirSync(home, { recursive: true })
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const write = (path: string, content: string) => {
    const file = join(project, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    return file
  }
  const writeHome = (path: string, content: string) => {
    const file = join(home, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    return file
  }
  return { project, home, write, writeHome }
}

function completed(tool: string, input: unknown, content: Result["content"] = "native output"): Completed {
  return {
    ...invocation,
    tool,
    input,
    status: "completed",
    result: { content, output: tool === "read" ? readOutput : content, metadata: {} },
  }
}

async function setup(
  fixture: ReturnType<typeof projectFixture>,
  config: OhMyOpenCodeConfig = {},
  options: { maxInjectedTokens?: number; workspaceID?: string } = {},
) {
  const tools = createToolHookTestHost()
  const events = createEventHost(fixture.project)
  const ctx = {
    tool: tools.tool,
    event: events,
    location: { directory: fixture.project, workspaceID: options.workspaceID },
  } as unknown as Plugin.Context
  const cleanup = await registerContextInjection(ctx, config, {
    homedir: () => fixture.home,
    ...(options.maxInjectedTokens === undefined ? {} : { maxInjectedTokens: options.maxInjectedTokens }),
  })
  onTestFinished(async () => {
    await cleanup?.()
  })
  return { tools, events, cleanup }
}

describe("OpenCode 2 read-context injection", () => {
  test("injects a matching rule once per session and clears dedupe after compaction or deletion", async () => {
    const fixture = projectFixture()
    fixture.write("src/app.ts", "export const value = 1\n")
    fixture.write("src/app.test.ts", "export const test = 1\n")
    fixture.write(".omo/rules/typescript.md", "---\nglobs: \"**/*.ts\"\n---\nTS_RULE_BODY\n")
    const { tools, events } = await setup(fixture)

    const first = completed("read", { path: "src/app.ts" })
    await tools.dispatch("execute.after", first)
    expect(first.result.content).toBe(
      "native output\n\n[Rule: .omo/rules/typescript.md]\n[Match: glob: **/*.ts]\nTS_RULE_BODY\n",
    )

    const second = completed("read", { path: "src/app.ts" })
    await tools.dispatch("execute.after", second)
    expect(second.result.content).toBe("native output")

    const unmatched = completed("read", { path: "src/readme.txt" })
    await tools.dispatch("execute.after", unmatched)
    expect(unmatched.result.content).toBe("native output")

    const otherSession = {
      ...completed("read", { path: "src/app.ts" }),
      sessionID: "session-b" as AfterEvent["sessionID"],
    }
    await tools.dispatch("execute.after", otherSession)
    expect(otherSession.result.content).toContain("[Rule: .omo/rules/typescript.md]")

    await events.emitAndWait({ type: "session.compaction.ended", data: { sessionID: invocation.sessionID, reason: "auto" } })
    const afterCompaction = completed("read", { path: "src/app.ts" })
    await tools.dispatch("execute.after", afterCompaction)
    expect(afterCompaction.result.content).toContain("[Rule: .omo/rules/typescript.md]")

    await events.emitAndWait({ type: "session.deleted", data: { sessionID: invocation.sessionID } })
    const afterDeletion = completed("read", { path: "src/app.ts" })
    await tools.dispatch("execute.after", afterDeletion)
    expect(afterDeletion.result.content).toContain("[Rule: .omo/rules/typescript.md]")
  })

  test("covers stock patch and edit/write paths, content arrays, and ignores errors, codemode, and untracked tools", async () => {
    const fixture = projectFixture()
    fixture.write("src/a.ts", "a\n")
    fixture.write("src/b.ts", "b\n")
    fixture.write("src/c.ts", "c\n")
    fixture.write(".omo/rules/all.md", "---\nalwaysApply: true\n---\nALWAYS_RULE\n")
    const { tools } = await setup(fixture)

    const patch: Completed = {
      ...completed("patch", {
        patchText: [
          "*** Begin Patch",
          "*** Update File: src/a.ts",
          "@@",
          "-a",
          "+a2",
          "*** Add File: src/b.ts",
          "+b",
          "*** End Patch",
        ].join("\n"),
      }),
    }
    await tools.dispatch("execute.after", patch)
    expect(patch.result.content).toContain("[Rule: .omo/rules/all.md]")
    expect(patch.result.content).toContain("ALWAYS_RULE")

    const edit = {
      ...completed("edit", { path: "src/b.ts" }),
      sessionID: "session-edit" as AfterEvent["sessionID"],
    }
    await tools.dispatch("execute.after", edit)
    expect(edit.result.content).toContain("ALWAYS_RULE")

    const filePart = { type: "file", uri: "file:///fixture.png", mime: "image/png" } as const
    const arrayEvent = {
      ...completed("read", { path: "src/c.ts" }, [filePart, { type: "text", text: "read body" }]),
      sessionID: "session-array" as AfterEvent["sessionID"],
    }
    await tools.dispatch("execute.after", arrayEvent)
    expect(arrayEvent.result.content).toEqual([
      filePart,
      { type: "text", text: "read body\n\n[Rule: .omo/rules/all.md]\n[Match: alwaysApply]\nALWAYS_RULE\n" },
    ])

    const errorEvent: AfterEvent = {
      ...invocation,
      tool: "read",
      input: { path: "src/a.ts" },
      status: "error",
      error: new ToolError({ message: "denied" }),
    }
    await tools.dispatch("execute.after", errorEvent)
    expect("result" in errorEvent).toBe(false)

    const codemode = {
      ...completed("read", { path: "src/a.ts" }),
      sessionID: "session-codemode" as AfterEvent["sessionID"],
      codemode: true,
    }
    await tools.dispatch("execute.after", codemode)
    expect(codemode.result.content).toBe("native output")

    const glob = completed("glob", { path: "src/a.ts" })
    await tools.dispatch("execute.after", glob)
    expect(glob.result.content).toBe("native output")

    const outputFallback: AfterEvent = {
      ...invocation,
      sessionID: "session-output-fallback" as AfterEvent["sessionID"],
      tool: "edit",
      input: { path: "src/a.ts" },
      status: "completed",
      result: { output: "edited" },
    }
    await tools.dispatch("execute.after", outputFallback)
    expect(outputFallback.status === "completed" && outputFallback.result.content).toBe(
      "edited\n\n[Rule: .omo/rules/all.md]\n[Match: alwaysApply]\nALWAYS_RULE\n",
    )
  })

  test("preserves V1 rule-file formats and matching reasons", async () => {
    const fixture = projectFixture()
    fixture.write("src/app.ts", "ts\n")
    fixture.write("src/app.mdc.txt", "not matched\n")
    fixture.write(".omo/rules/omo.md", "---\npaths: [\"src/**/*.ts\"]\n---\nOMO_RULE\n")
    fixture.write(".claude/rules/claude.md", "---\nalwaysApply: true\n---\nCLAUDE_RULE\n")
    fixture.write(".cursor/rules/cursor.mdc", "---\nglobs: \"src/**/*.ts\"\n---\nCURSOR_RULE\n")
    fixture.write(
      ".github/instructions/ts.instructions.md",
      "---\napplyTo: \"**/*.ts\"\n---\nGH_INSTRUCTION\n",
    )
    fixture.write(".github/instructions/ignored.md", "IGNORED_GH\n")
    fixture.write(".github/copilot-instructions.md", "COPILOT_RULE\n")
    const { tools } = await setup(fixture)

    const event = completed("read", { path: "src/app.ts" })
    await tools.dispatch("execute.after", event)

    const content = String(event.result.content)
    expect(content).toContain("[Rule: .omo/rules/omo.md]\n[Match: glob: src/**/*.ts]\nOMO_RULE")
    expect(content).toContain("[Rule: .claude/rules/claude.md]\n[Match: alwaysApply]\nCLAUDE_RULE")
    expect(content).toContain("[Rule: .cursor/rules/cursor.mdc]\n[Match: glob: src/**/*.ts]\nCURSOR_RULE")
    expect(content).toContain(
      "[Rule: .github/instructions/ts.instructions.md]\n[Match: glob: **/*.ts]\nGH_INSTRUCTION",
    )
    expect(content).toContain(
      "[Rule: .github/copilot-instructions.md]\n[Match: copilot-instructions (always apply)]\nCOPILOT_RULE",
    )
    expect(content).not.toContain("IGNORED_GH")
  })

  test("honors user rules and the claude_code hooks opt-out", async () => {
    const fixture = projectFixture()
    fixture.write("src/app.ts", "ts\n")
    fixture.writeHome(".omo/rules/user.md", "---\nalwaysApply: true\n---\nUSER_OMO_RULE\n")
    fixture.writeHome(".claude/rules/user-claude.md", "---\nalwaysApply: true\n---\nUSER_CLAUDE_RULE\n")

    const enabled = await setup(fixture)
    const enabledEvent = completed("read", { path: "src/app.ts" })
    await enabled.tools.dispatch("execute.after", enabledEvent)
    expect(enabledEvent.result.content).toContain("USER_OMO_RULE")
    expect(enabledEvent.result.content).toContain("USER_CLAUDE_RULE")
    await enabled.cleanup?.()

    const skipped = await setup(fixture, { claude_code: { hooks: false } })
    const skippedEvent = completed("read", { path: "src/app.ts" })
    await skipped.tools.dispatch("execute.after", skippedEvent)
    expect(skippedEvent.result.content).toContain("USER_OMO_RULE")
    expect(skippedEvent.result.content).not.toContain("USER_CLAUDE_RULE")
  })

  test("injects directory READMEs on read only, in root-to-child order, once per session", async () => {
    const fixture = projectFixture()
    fixture.write("README.md", "# ROOT_README\n")
    fixture.write("src/README.md", "# SRC_README\n")
    fixture.write("src/components/README.md", "# COMPONENT_README\n")
    fixture.write("src/components/button.ts", "button\n")
    const { tools, events } = await setup(fixture)

    const read = completed("read", { path: "src/components/button.ts" })
    await tools.dispatch("execute.after", read)
    const content = String(read.result.content)
    expect(content).toContain("[Project README: ")
    expect(content).toContain("# ROOT_README")
    expect(content).toContain("# SRC_README")
    expect(content).toContain("# COMPONENT_README")
    expect(content.indexOf("# ROOT_README")).toBeLessThan(content.indexOf("# SRC_README"))
    expect(content.indexOf("# SRC_README")).toBeLessThan(content.indexOf("# COMPONENT_README"))

    const write = completed("write", { path: "src/components/button.ts", content: "button2" })
    await tools.dispatch("execute.after", write)
    expect(write.result.content).not.toContain("[Project README:")

    const readAgain = completed("read", { path: "src/components/other.ts" })
    await tools.dispatch("execute.after", readAgain)
    expect(readAgain.result.content).not.toContain("[Project README:")

    await events.emitAndWait({ type: "session.compaction.ended", data: { sessionID: invocation.sessionID, reason: "manual" } })
    const readAfterCompaction = completed("read", { path: "src/components/other.ts" })
    await tools.dispatch("execute.after", readAfterCompaction)
    expect(readAfterCompaction.result.content).toContain("# COMPONENT_README")
  })

  test("does not inject native AGENTS.md or CLAUDE.md into tool results", async () => {
    const fixture = projectFixture()
    fixture.write("AGENTS.md", "ROOT_AGENTS_BODY\n")
    fixture.write("CLAUDE.md", "ROOT_CLAUDE_BODY\n")
    fixture.write("src/AGENTS.md", "SUB_AGENTS_BODY\n")
    fixture.write("src/file.ts", "file\n")
    const { tools } = await setup(fixture)

    const event = completed("read", { path: "src/file.ts" })
    await tools.dispatch("execute.after", event)
    expect(event.result.content).toBe("native output")
  })

  test("sanitizes control characters and bounds/truncates injected content", async () => {
    const fixture = projectFixture()
    fixture.write("src/app.ts", "ts\n")
    fixture.write(
      ".omo/rules/unsafe.md",
      "---\nalwaysApply: true\n---\nline1\r\nline2\t\u001b[31mred\u001b[0m\u202eRTL\n",
    )
    const longBody = `${"x".repeat(400)}\n`.repeat(40)
    fixture.write(".omo/rules/long.md", `---\nalwaysApply: true\n---\n${longBody}`)
    fixture.write("README.md", "# README\r\n\u001b[2Jclear\n")
    const { tools } = await setup(fixture, {}, { maxInjectedTokens: 200 })

    const event = completed("read", { path: "src/app.ts" })
    await tools.dispatch("execute.after", event)
    const content = String(event.result.content)

    expect(content).toContain("line1\nline2\t\\u001b[31mred\\u001b[0m\\u202eRTL\n")
    expect(content).not.toContain("\u001b[31m")
    expect(content).not.toContain("\u202eRTL")
    expect(content).toContain("[Note: Content was truncated to save context window space.")
    expect(content).toContain("[Project README:")
    expect(content).toContain("# README\n\\u001b[2Jclear")
    expect(content.length).toBeLessThan(5000)
  })

  test("respects disabled_hooks independently for rules and README injection", async () => {
    const fixture = projectFixture()
    fixture.write("src/app.ts", "ts\n")
    fixture.write(".omo/rules/all.md", "---\nalwaysApply: true\n---\nRULE_BODY\n")
    fixture.write("README.md", "# README_BODY\n")

    const rulesOnly = await setup(fixture, { disabled_hooks: ["directory-readme-injector"] })
    const rulesEvent = completed("read", { path: "src/app.ts" })
    await rulesOnly.tools.dispatch("execute.after", rulesEvent)
    expect(rulesEvent.result.content).toContain("RULE_BODY")
    expect(rulesEvent.result.content).not.toContain("README_BODY")
    await rulesOnly.cleanup?.()

    const readmeOnly = await setup(fixture, { disabled_hooks: ["rules-injector"] })
    const readmeEvent = completed("read", { path: "src/app.ts" })
    await readmeOnly.tools.dispatch("execute.after", readmeEvent)
    expect(readmeEvent.result.content).not.toContain("RULE_BODY")
    expect(readmeEvent.result.content).toContain("README_BODY")
    await readmeOnly.cleanup?.()

    const disabled = await setup(fixture, {
      disabled_hooks: ["rules-injector", "directory-readme-injector"],
    })
    const disabledEvent = completed("read", { path: "src/app.ts" })
    await disabled.tools.dispatch("execute.after", disabledEvent)
    expect(disabledEvent.result.content).toBe("native output")
    expect(disabled.cleanup).toBeUndefined()
  })

  test("does not modify results after cleanup", async () => {
    const fixture = projectFixture()
    fixture.write("src/app.ts", "ts\n")
    fixture.write(".omo/rules/all.md", "---\nalwaysApply: true\n---\nRULE_BODY\n")
    const { tools, cleanup } = await setup(fixture)

    await cleanup?.()
    const event = completed("read", { path: "src/app.ts" })
    await tools.dispatch("execute.after", event)
    expect(event.result.content).toBe("native output")
    expect(tools.registered("execute.after")).toBe(0)
  })

  test("skips rules and README injections for paths outside the workspace", async () => {
    const fixture = projectFixture()
    const outside = join(fixture.home, "outside")
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, "README.md"), "OUTSIDE_README\n")
    writeFileSync(join(outside, "secret.ts"), "export const secret = 1\n")
    const { tools } = await setup(fixture)

    const absolute = completed("read", { path: join(outside, "secret.ts") })
    await tools.dispatch("execute.after", absolute)
    expect(absolute.result.content).toBe("native output")

    const traversal = completed("read", { path: "../home/outside/secret.ts" })
    await tools.dispatch("execute.after", traversal)
    expect(traversal.result.content).toBe("native output")

    const linkedTarget = join(fixture.home, "linked-outside")
    mkdirSync(linkedTarget, { recursive: true })
    writeFileSync(join(linkedTarget, "README.md"), "OUTSIDE_LINKED_README\n")
    writeFileSync(join(linkedTarget, "linked.ts"), "export const linked = 1\n")
    symlinkSync(linkedTarget, join(fixture.project, "linked"), process.platform === "win32" ? "junction" : "dir")
    const linked = completed("read", { path: "linked/linked.ts" })
    await tools.dispatch("execute.after", linked)
    expect(linked.result.content).toBe("native output")
  })

  test("does not register for non-local workspaces", async () => {
    const fixture = projectFixture()
    fixture.write("src/app.ts", "export const value = 1\n")
    fixture.write(".omo/rules/all.md", "---\nalwaysApply: true\n---\nSERVER_RULE\n")
    const { tools, cleanup } = await setup(fixture, {}, { workspaceID: "wrk_fixture" })
    expect(cleanup).toBeUndefined()
    expect(tools.registered("execute.after")).toBe(0)
  })

  test.each([
    { label: "preview enabled", options: { experimentalV2: true }, config: {}, active: true },
    { label: "preview off", options: { experimentalV2: false }, config: {}, active: false },
    { label: "preview unset", options: {}, config: {}, active: false },
    { label: "disabled hooks", options: { experimentalV2: true }, config: {
      disabled_hooks: ["rules-injector", "directory-readme-injector"],
    }, active: false },
    { label: "invalid config", options: { experimentalV2: true }, config: { disabled_hooks: "invalid" }, active: false },
  ])("wires registration through server-entry: $label", async ({ options, config, active }) => {
    const fixture = projectFixture()
    fixture.write("src/app.ts", "ts\n")
    fixture.write(".omo/rules/all.md", "---\nalwaysApply: true\n---\nSERVER_RULE\n")
    writeFileSync(join(fixture.project, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))

    const tools = createToolHookTestHost()
    const events = createEventHost(fixture.project)
    const delivery = createSessionHookTestHost()
    const context = {
      app: { version: "2.5.1" },
      options,
      location: { directory: fixture.project, workspaceID: undefined },
      tool: tools.tool,
      session: delivery.session,
      mcp: createMcpTestHost().mcp,
      agent: { async transform() { return { async dispose() {} } } },
      model: {
        async list() { return { data: [] } },
        async default() { return { data: undefined } },
      },
      event: events,
    } as unknown as Plugin.Context
    const cleanup = await opencodeV2Server.setup(context)
    onTestFinished(async () => {
      await cleanup?.()
    })

    const event = completed("read", { path: "src/app.ts" })
    await tools.dispatch("execute.after", event)
    expect(String(event.result.content).includes("SERVER_RULE")).toBe(active)
  })
})
