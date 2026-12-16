import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool"
import { EDIT_ERROR_REMINDER } from "../hooks/edit-error-recovery"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

const longLabel = "This is a very long label that exceeds thirty characters"
const truncatedLabel = "This is a very long label t..."
const editError = "Could not find oldString in fixture.ts."
const fetchErrorText = "Error: too many redirects"
const fetchLimitMessage = "Error: WebFetch failed: exceeded maximum redirects (10)"

async function fixture(options: { experimentalV2?: boolean; config?: unknown; rawConfig?: string } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "omo-v2-tool-guards-"))
  const project = join(parent, "project")
  mkdirSync(join(project, ".omo"), { recursive: true })
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }))
  const configText =
    options.rawConfig ?? JSON.stringify({ "[opencode]": options.config ?? { disabled_hooks: [] } })
  writeFileSync(join(project, ".omo", "omo.json"), configText)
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
  const nextId = () => CallID.make(`call-${++call}`)

  async function questionLabel() {
    const event: ToolHooks["execute.before"] = {
      tool: "question",
      input: {
        questions: [
          {
            question: "Choose an option",
            header: "Header",
            options: [{ label: longLabel, description: "A long option" }],
          },
        ],
      },
      codemode: false,
      agent: Agent.ID.make("build"),
      sessionID: "session-fixture" as ToolHooks["execute.before"]["sessionID"],
      messageID: "message-fixture" as ToolHooks["execute.before"]["messageID"],
      id: nextId(),
    }
    await tools.dispatch("execute.before", event)
    return (event.input as { questions: [{ options: [{ label: string }] }] }).questions[0].options[0].label
  }

  async function editReminderMessage() {
    const event: ToolHooks["execute.after"] = {
      tool: "edit",
      input: { path: "fixture.ts", oldString: "before", newString: "after" },
      codemode: false,
      agent: Agent.ID.make("build"),
      sessionID: "session-fixture" as ToolHooks["execute.after"]["sessionID"],
      messageID: "message-fixture" as ToolHooks["execute.after"]["messageID"],
      id: nextId(),
      status: "error",
      error: new ToolError({ message: editError }),
    }
    await tools.dispatch("execute.after", event)
    return event.status === "error" ? event.error.message : undefined
  }

  async function webfetchOutput() {
    const event: ToolHooks["execute.after"] = {
      tool: "webfetch",
      input: { url: "https://example.com/start" },
      codemode: false,
      agent: Agent.ID.make("build"),
      sessionID: "session-fixture" as ToolHooks["execute.after"]["sessionID"],
      messageID: "message-fixture" as ToolHooks["execute.after"]["messageID"],
      id: nextId(),
      status: "completed",
      result: { content: fetchErrorText },
    }
    await tools.dispatch("execute.after", event)
    return event.status === "completed" ? event.result.content : undefined
  }

  return { cleanup, tools, questionLabel, editReminderMessage, webfetchOutput }
}

describe("OpenCode 2 preview tool guards server wiring", () => {
  test("#when experimentalV2 is on with a valid config #then all three guards are active and are removed on cleanup", async () => {
    // given
    const host = await fixture()
    expect(host.tools.registered("execute.before")).toBeGreaterThan(0)
    expect(host.tools.registered("execute.after")).toBeGreaterThan(0)

    // when
    const label = await host.questionLabel()
    const editMessage = await host.editReminderMessage()
    const fetchOutput = await host.webfetchOutput()

    // then
    expect(label).toBe(truncatedLabel)
    expect(editMessage).toBe(`${editError}\n${EDIT_ERROR_REMINDER}`)
    expect(fetchOutput).toBe(fetchLimitMessage)

    await host.cleanup?.()
    expect(await host.questionLabel()).toBe(longLabel)
    expect(await host.editReminderMessage()).toBe(editError)
    expect(await host.webfetchOutput()).toBe(fetchErrorText)
    expect(host.tools.registered("execute.before")).toBe(0)
    expect(host.tools.registered("execute.after")).toBe(0)
  })

  test.each([
    { label: "preview off", options: { experimentalV2: false } },
    { label: "preview unset", options: { experimentalV2: undefined } },
    { label: "invalid config", options: { config: { disabled_hooks: "edit-error-recovery" } } },
  ])("#when $label #then all three preview guards stay inactive", async ({ options }) => {
    // given
    const host = await fixture(options)

    // when
    const label = await host.questionLabel()
    const editMessage = await host.editReminderMessage()
    const fetchOutput = await host.webfetchOutput()

    // then
    expect(label).toBe(longLabel)
    expect(editMessage).toBe(editError)
    expect(fetchOutput).toBe(fetchErrorText)
  })

  test.each([
    { label: "no disabled hooks", disabled: [], edit: true, fetchEnabled: true, question: true },
    { label: "edit disabled", disabled: ["edit-error-recovery"], edit: false, fetchEnabled: true, question: true },
    { label: "fetch disabled", disabled: ["webfetch-redirect-guard"], edit: true, fetchEnabled: false, question: true },
    { label: "question disabled", disabled: ["question-label-truncator"], edit: true, fetchEnabled: true, question: false },
    {
      label: "all disabled",
      disabled: ["edit-error-recovery", "webfetch-redirect-guard", "question-label-truncator"],
      edit: false,
      fetchEnabled: false,
      question: false,
    },
    {
      label: "differently cased names",
      disabled: ["EDIT-ERROR-RECOVERY", "WEBFETCH-REDIRECT-GUARD", "QUESTION-LABEL-TRUNCATOR"],
      edit: true,
      fetchEnabled: true,
      question: true,
    },
  ])("#when $label #then disabled_hooks gates each guard independently", async ({
    disabled,
    edit,
    fetchEnabled,
    question,
  }) => {
    // given
    const host = await fixture({ config: { disabled_hooks: disabled } })

    // when
    const label = await host.questionLabel()
    const editMessage = await host.editReminderMessage()
    const fetchOutput = await host.webfetchOutput()

    // then
    expect(label).toBe(question ? truncatedLabel : longLabel)
    expect(editMessage).toBe(edit ? `${editError}\n${EDIT_ERROR_REMINDER}` : editError)
    expect(fetchOutput).toBe(fetchEnabled ? fetchLimitMessage : fetchErrorText)
  })
})
