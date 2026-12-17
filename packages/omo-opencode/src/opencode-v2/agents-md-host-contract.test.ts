import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Agent, Model, Provider, type Plugin } from "@opencode/plugin"
import type { SessionContext, SessionPrompt } from "@opencode/plugin/promise/session"
import { CallID, type ToolHooks } from "@opencode/plugin/promise/tool"
import type { OhMyOpenCodeConfig } from "../config"
import { registerContextInjection } from "./context-injection"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { isolateAgentDiscoveryEnv } from "./test-agent-env"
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

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omo-v2-agents-md-host-"))
  const project = join(root, "project")
  const write = (path: string, content: string) => {
    const file = join(project, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    return file
  }
  write("AGENTS.md", "ROOT_AGENTS_BODY\n")
  write("CLAUDE.md", "ROOT_CLAUDE_BODY\n")
  write("src/AGENTS.md", "SUB_AGENTS_BODY\n")
  write("src/CLAUDE.md", "SUB_CLAUDE_BODY\n")
  write("src/README.md", "# SRC_README_BODY\n")
  write("src/app.ts", "export const value = 1\n")
  write(".omo/rules/all.md", "---\nalwaysApply: true\n---\nRULE_BODY\n")
  const env = isolateAgentDiscoveryEnv()
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true })
    env.cleanup()
  })
  return { project, write }
}

function completed(tool: string, input: unknown, sessionID = invocation.sessionID): Completed {
  return {
    ...invocation,
    sessionID,
    tool,
    input,
    status: "completed",
    result: { content: "native output", output: tool === "read" ? readOutput : "native output", metadata: {} },
  }
}

function eventHost() {
  return {
    subscribe() {
      return (async function* () {
        yield* []
      })()
    },
  }
}

const INSTRUCTION_MARKERS = ["ROOT_AGENTS_BODY", "ROOT_CLAUDE_BODY", "SUB_AGENTS_BODY", "SUB_CLAUDE_BODY"]

describe("OpenCode 2 native AGENTS.md host contract", () => {
  test("#given root and nested AGENTS.md/CLAUDE.md #when read context injection runs #then it injects rules and README only", async () => {
    // given
    const { project } = fixture()
    const tools = createToolHookTestHost()
    const cleanup = await registerContextInjection(
      {
        tool: tools.tool,
        event: eventHost(),
        location: { directory: project, workspaceID: undefined },
      } as unknown as Pick<Plugin.Context, "tool" | "event" | "location">,
      {} satisfies OhMyOpenCodeConfig,
      { homedir: () => project },
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    // when
    const read = completed("read", { path: "src/app.ts" })
    await tools.dispatch("execute.after", read)
    const content = String(read.result.content)

    // then
    expect(content).toContain("RULE_BODY")
    expect(content).toContain("# SRC_README_BODY")
    for (const marker of INSTRUCTION_MARKERS) expect(content).not.toContain(marker)

    const readInstructionFile = completed(
      "read",
      { path: "AGENTS.md" },
      "session-instruction-file" as AfterEvent["sessionID"],
    )
    await tools.dispatch("execute.after", readInstructionFile)
    const instructionFileContent = String(readInstructionFile.result.content)
    expect(instructionFileContent).toContain("RULE_BODY")
    for (const marker of INSTRUCTION_MARKERS) expect(instructionFileContent).not.toContain(marker)
    expect(tools.registered("execute.after")).toBe(1)
  })

  test.each([
    { label: "preview enabled", options: { experimentalV2: true }, config: {} },
    {
      label: "agents hooks disabled",
      options: { experimentalV2: true },
      config: { disabled_hooks: ["hephaestus-agents-md-injector", "directory-agents-injector"] },
    },
    { label: "preview off", options: { experimentalV2: false }, config: {} },
  ])(
    "#given a Hephaestus first message and root AGENTS.md #when preview wires V2 ($label) #then V2 adds no AGENTS.md context block",
    async ({ options, config }) => {
      // given
      const { project } = fixture()
      mkdirSync(join(project, ".omo"), { recursive: true })
      writeFileSync(join(project, ".omo", "omo.json"), JSON.stringify({ "[opencode]": config }))
      const tools = createToolHookTestHost()
      const events = eventHost()
      const delivery = createSessionHookTestHost()
      const context = {
        app: { version: "2.5.1" },
        options,
        location: { directory: project, workspaceID: undefined },
        tool: tools.tool,
        session: delivery.session,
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
      } as unknown as Plugin.Context
      const cleanup = await opencodeV2Server.setup(context)
      onTestFinished(async () => {
        await cleanup?.()
      })
      const promptEvent: SessionPrompt = {
        sessionID: "session-hephaestus" as SessionPrompt["sessionID"],
        messageID: "message-first" as SessionPrompt["messageID"],
        prompt: { text: "Implement the thing" },
        delivery: "queue",
      }
      const contextEvent: SessionContext = {
        sessionID: "session-hephaestus" as SessionContext["sessionID"],
        agent: Agent.ID.make("hephaestus"),
        model: Model.Ref.parse(`${Provider.ID.openai}/gpt-6-sol`),
        system: [{ type: "text", text: "Hephaestus system" }],
        messages: [
          {
            role: "user",
            id: "message-first" as SessionContext["messages"][number]["id"],
            content: [{ type: "text", text: "Implement the thing" }],
          },
        ],
        options: {},
        tools: {},
      }

      // when
      await delivery.dispatch("prompt", promptEvent)
      await delivery.dispatch("context", contextEvent)

      // then
      expect(promptEvent.prompt.text).toBe("Implement the thing")
      expect(JSON.stringify(contextEvent)).not.toContain("[Directory Context:")
      for (const marker of INSTRUCTION_MARKERS) expect(JSON.stringify(contextEvent)).not.toContain(marker)
      expect(contextEvent.messages).toHaveLength(1)
      expect(contextEvent.messages[0]?.content).toEqual([{ type: "text", text: "Implement the thing" }])

      const read = completed("read", { path: "src/app.ts" })
      await tools.dispatch("execute.after", read)
      const readContent = String(read.result.content)
      if (options.experimentalV2 === true) {
        expect(readContent).toContain("RULE_BODY")
        expect(readContent).toContain("# SRC_README_BODY")
        expect(tools.registered("execute.after")).toBeGreaterThan(0)
      } else {
        expect(readContent).not.toContain("RULE_BODY")
        expect(readContent).not.toContain("# SRC_README_BODY")
      }
      for (const marker of INSTRUCTION_MARKERS) expect(readContent).not.toContain(marker)
    },
  )
})
