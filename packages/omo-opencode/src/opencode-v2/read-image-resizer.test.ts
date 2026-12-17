import { describe, expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deflateSync } from "node:zlib"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, Error as ToolError, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import { parseImageDimensions } from "../hooks/read-image-resizer/image-dimensions"
import type { OhMyOpenCodeConfig } from "../config"
import { createMcpTestHost } from "./mcp-test-host"
import { registerReadImageResizer } from "./read-image-resizer"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

type AfterEvent = ToolHooks["execute.after"]
type CompletedEvent = Extract<AfterEvent, { status: "completed" }>
type ModelRequest = SessionHooks["model.request"]

const SESSION = "ses_read_image_fixture"
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const typeBuffer = Buffer.from(type, "ascii")
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])))
  return Buffer.concat([length, typeBuffer, data, crc])
}

function pngDataUrl(width: number, height: number): string {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rowBytes = width * 3
  const raw = Buffer.alloc(height * (rowBytes + 1))
  const idat = deflateSync(raw, { level: 1 })
  const buffer = Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
  return `data:image/png;base64,${buffer.toString("base64")}`
}

function corruptOversizedPngDataUrl(width: number, height: number): string {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const buffer = Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", ihdr), pngChunk("IEND", Buffer.alloc(0))])
  return `data:image/png;base64,${buffer.toString("base64")}`
}

const SMALL_PNG = pngDataUrl(100, 80)
const LARGE_PNG = pngDataUrl(1800, 900)
const CORRUPT_LARGE_PNG = corruptOversizedPngDataUrl(1800, 900)
const UNKNOWN_DIMS_PNG = `data:image/png;base64,${Buffer.from("not an image").toString("base64")}`

function filePart(uri: string, mime = "image/png", name?: string) {
  return { type: "file" as const, uri, mime, ...(name === undefined ? {} : { name }) }
}

function textParts(event: CompletedEvent): string[] {
  const content = event.result.content
  if (!Array.isArray(content)) return []
  return content.flatMap((part) => (part.type === "text" ? [part.text] : []))
}

function isFile(part: unknown): part is { type: "file"; uri: string; mime: string; name?: string } {
  return Boolean(part && typeof part === "object" && "type" in part && part.type === "file")
}

async function directHost(options: {
  config?: OhMyOpenCodeConfig | undefined
  workspaceID?: string
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-read-image-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const tools = createToolHookTestHost()
  const sessions = createSessionHookTestHost()
  const context = {
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: sessions.session,
  } as Plugin.Context
  const cleanup = await registerReadImageResizer(context, "config" in options ? options.config : {})
  onTestFinished(async () => {
    await cleanup?.()
  })
  let call = 0

  async function modelRequest(
    providerID: string,
    kind: ModelRequest["kind"] = "primary",
    sessionID = SESSION,
  ) {
    await sessions.dispatch("model.request", {
      sessionID: sessionID as ModelRequest["sessionID"],
      agent: Agent.ID.make("build"),
      model: { providerID, id: "claude-sonnet-4-6" } as ModelRequest["model"],
      kind,
      headers: {},
    })
  }

  async function dispatchRead(
    result: Result,
    request: { tool?: string; codemode?: boolean; sessionID?: string } = {},
  ): Promise<CompletedEvent> {
    const event: CompletedEvent = {
      tool: request.tool ?? "read",
      input: { path: "image.png" },
      codemode: request.codemode ?? false,
      agent: Agent.ID.make("build"),
      sessionID: (request.sessionID ?? SESSION) as AfterEvent["sessionID"],
      messageID: "message-fixture" as AfterEvent["messageID"],
      id: CallID.make(`call-${++call}`),
      status: "completed",
      result,
    }
    await tools.dispatch("execute.after", event)
    return event
  }

  async function dispatchReadError() {
    const event: AfterEvent = {
      tool: "read",
      input: { path: "image.png" },
      codemode: false,
      agent: Agent.ID.make("build"),
      sessionID: SESSION as AfterEvent["sessionID"],
      messageID: "message-fixture" as AfterEvent["messageID"],
      id: CallID.make(`call-${++call}`),
      status: "error",
      error: new ToolError({ message: "read failed" }),
    }
    await tools.dispatch("execute.after", event)
    return event
  }

  return { directory, tools, sessions, cleanup, modelRequest, dispatchRead, dispatchReadError }
}

describe("OpenCode 2 preview read image resizer", () => {
  test("#given an Anthropic read of an oversized image #when executed #then the file URI is resized and the V1 appendix is appended without mutating input", async () => {
    // given
    const host = await directHost()
    await host.modelRequest("anthropic")
    const originalPart = Object.freeze(filePart(LARGE_PNG, "image/png", "huge.png"))
    const originalText = Object.freeze({ type: "text" as const, text: "Image read successfully" })
    const originalContent = Object.freeze([originalText, originalPart])
    const originalOutput = Object.freeze({ type: "media", mime: "image/png", name: "huge.png", uri: "file:///huge.png" })
    const originalMetadata = Object.freeze({ truncated: false })
    const originalResult = Object.freeze({
      content: originalContent,
      output: originalOutput,
      metadata: originalMetadata,
    })

    // when
    const event = await host.dispatchRead(originalResult)

    // then
    expect(event.result).not.toBe(originalResult)
    expect(event.result.output).toBe(originalOutput)
    expect(event.result.metadata).toBe(originalMetadata)
    expect(originalContent).toHaveLength(2)
    expect(originalPart.uri).toBe(LARGE_PNG)
    const content = event.result.content
    expect(Array.isArray(content)).toBe(true)
    if (!Array.isArray(content)) throw new Error("Expected array content")
    expect(content).toHaveLength(3)
    expect(content[0]).toBe(originalText)
    const resizedPart = content[1]
    expect(isFile(resizedPart)).toBe(true)
    if (!isFile(resizedPart)) throw new Error("Expected resized file part")
    expect(resizedPart).not.toBe(originalPart)
    expect(resizedPart.mime).toBe("image/png")
    expect(resizedPart.name).toBe("huge.png")
    expect(resizedPart.uri).not.toBe(LARGE_PNG)
    expect(parseImageDimensions(resizedPart.uri, "image/png")).toEqual({ width: 1568, height: 784 })
    expect(content[2]).toEqual({
      type: "text",
      text: "\n\n[Image Resize Info]\n- huge.png: 1800x900 -> 1568x784 (resized, tokens: 2160 -> 1640)",
    })
  })

  test("#given an Anthropic read within limits #when executed #then the file part reference stays and [Image Info] reports dimensions", async () => {
    // given
    const host = await directHost()
    await host.modelRequest("anthropic")
    const originalPart = Object.freeze(filePart(SMALL_PNG, "image/png"))
    const originalResult: Result = { content: Object.freeze([{ type: "text", text: "Image read successfully" }, originalPart]) }

    // when
    const event = await host.dispatchRead(originalResult)

    // then
    const content = event.result.content
    if (!Array.isArray(content)) throw new Error("Expected array content")
    expect(content).toHaveLength(3)
    expect(content[1]).toBe(originalPart)
    expect(content[2]).toEqual({
      type: "text",
      text: "\n\n[Image Info]\n- image-1: 100x80 (within limits, tokens: 11)",
    })
  })

  test("#given unknown dimensions and uppercase mime #when executed #then the part is normalized by clone and reported", async () => {
    // given
    const host = await directHost()
    await host.modelRequest("anthropic")
    const originalPart = Object.freeze(filePart(UNKNOWN_DIMS_PNG, "IMAGE/PNG", "broken.png"))

    // when
    const event = await host.dispatchRead({ content: [originalPart] })

    // then
    const content = event.result.content
    if (!Array.isArray(content)) throw new Error("Expected array content")
    const normalized = content[0]
    expect(isFile(normalized)).toBe(true)
    if (!isFile(normalized)) throw new Error("Expected file part")
    expect(normalized).not.toBe(originalPart)
    expect(normalized.mime).toBe("image/png")
    expect(normalized.uri).toBe(UNKNOWN_DIMS_PNG)
    expect(originalPart.mime).toBe("IMAGE/PNG")
    expect(content[1]).toEqual({
      type: "text",
      text: "\n\n[Image Info]\n- broken.png: dimensions could not be parsed",
    })
  })

  test("#given oversized unresizable and valid images #when executed #then only the unresizable image is removed with mixed entries", async () => {
    // given
    const host = await directHost()
    await host.modelRequest("anthropic")
    const hugePart = Object.freeze(filePart(CORRUPT_LARGE_PNG, "image/png", "huge.png"))
    const smallPart = Object.freeze(filePart(SMALL_PNG, "image/png", "small.png"))
    const pdfPart = Object.freeze(filePart("data:application/pdf;base64,AAAA", "application/pdf", "doc.pdf"))

    // when
    const event = await host.dispatchRead({
      content: [hugePart, smallPart, pdfPart],
      output: { type: "media", uri: "file:///huge.png" },
      metadata: { truncated: false },
    })

    // then
    const content = event.result.content
    if (!Array.isArray(content)) throw new Error("Expected array content")
    expect(content).toHaveLength(3)
    expect(content.some((part) => isFile(part) && part.name === "huge.png")).toBe(false)
    expect(content[0]).toBe(smallPart)
    expect(content[1]).toBe(pdfPart)
    expect(event.result.output).toEqual({ type: "media", uri: "file:///huge.png" })
    expect(event.result.metadata).toEqual({ truncated: false })
    expect(content[2]).toEqual({
      type: "text",
      text:
        "\n\n[Image Info]\n- huge.png: 1800x900 (exceeds provider limits, image removed to prevent API error)" +
        "\n- small.png: 100x80 (within limits, tokens: 11)",
    })
  })

  test("#given filenames with controls or excessive length #when executed #then appendix text is bounded and sanitized", async () => {
    // given
    const host = await directHost()
    await host.modelRequest("anthropic")
    const hostileName = `${"x".repeat(500)}\nINJECTED`
    const parts = Array.from({ length: 80 }, () => filePart(SMALL_PNG, "image/png", hostileName))

    // when
    const event = await host.dispatchRead({ content: parts })

    // then
    const texts = textParts(event)
    expect(texts).toHaveLength(1)
    const appendix = texts[0]
    expect(appendix.length).toBeLessThanOrEqual(8192)
    expect(appendix.endsWith("\n... [image info truncated]")).toBe(true)
    expect(appendix).not.toContain("\nINJECTED")
    const firstLine = appendix.split("\n")[3]
    expect(firstLine.startsWith("- x")).toBe(true)
    expect(firstLine.length).toBeLessThan(260)
    const content = event.result.content
    if (!Array.isArray(content)) throw new Error("Expected array content")
    expect(content.filter(isFile)).toHaveLength(80)
  })

  test("#given non-Anthropic, unknown, or non-primary sessions #when read completes #then the result is untouched", async () => {
    // given
    const host = await directHost()
    const original = { content: [{ type: "text" as const, text: "Image read successfully" }, filePart(SMALL_PNG, "image/png", "small.png")] }

    // when
    const unknown = await host.dispatchRead(original)
    await host.modelRequest("openai")
    const openai = await host.dispatchRead(original)
    await host.modelRequest("anthropic", "compaction", "ses_other")
    await host.modelRequest("anthropic", "title")
    const nonPrimary = await host.dispatchRead(original)

    // then
    expect(unknown.result).toBe(original)
    expect(openai.result).toBe(original)
    expect(nonPrimary.result).toBe(original)
  })

  test("#given the primary provider switches to Anthropic #when read completes #then resizing follows the latest primary request", async () => {
    // given
    const host = await directHost()
    const original = { content: [{ type: "text" as const, text: "Image read successfully" }, filePart(SMALL_PNG, "image/png", "small.png")] }
    await host.modelRequest("openai")
    const before = await host.dispatchRead(original)

    // when
    await host.modelRequest("anthropic")
    const after = await host.dispatchRead(original)

    // then
    expect(before.result).toBe(original)
    expect(after.result).not.toBe(original)
    expect(textParts(after).some((text) => text.includes("[Image Info]"))).toBe(true)
  })

  test("#given non-read tools, errors, code mode, or unsupported media #when invoked on an Anthropic session #then the result is untouched", async () => {
    // given
    const host = await directHost()
    await host.modelRequest("anthropic")
    const unsupported = {
      content: [
        { type: "text" as const, text: "Image read successfully" },
        filePart(SMALL_PNG, "image/heic", "photo.heic"),
        filePart("data:application/pdf;base64,AAAA", "application/pdf", "doc.pdf"),
      ],
    }
    const supported = { content: [filePart(SMALL_PNG, "image/png", "small.png")] }

    // when
    const otherTool = await host.dispatchRead(unsupported, { tool: "write" })
    const codemode = await host.dispatchRead(supported, { codemode: true })
    const errorEvent = await host.dispatchReadError()
    const unsupportedMime = await host.dispatchRead(unsupported)

    // then
    expect(otherTool.result).toBe(unsupported)
    expect(codemode.result).toBe(supported)
    expect(errorEvent.status).toBe("error")
    expect(unsupportedMime.result).toBe(unsupported)
  })

  test.each([
    { label: "disabled hook", config: { disabled_hooks: ["read-image-resizer"] }, workspaceID: undefined, registered: false },
    { label: "missing config", config: undefined, workspaceID: undefined, registered: false },
    { label: "non-local workspace", config: {}, workspaceID: "wrk_fixture", registered: false },
    { label: "differently cased hook name", config: { disabled_hooks: ["READ-IMAGE-RESIZER"] }, workspaceID: undefined, registered: true },
  ])("#given $label #when registering #then the hook gate follows V2 conventions", async ({ config, workspaceID, registered }) => {
    // given
    const host = await directHost({ config, workspaceID })
    await host.modelRequest("anthropic")
    const original: Result = { content: [filePart(SMALL_PNG, "image/png", "small.png")] }

    // when
    const event = await host.dispatchRead(original)

    // then
    expect(host.tools.registered("execute.after") === 1).toBe(registered)
    expect(event.result === original).toBe(!registered)
  })

  test("#given an active resizer #when cleanup runs twice #then hooks are disposed and late results stay untouched", async () => {
    // given
    const host = await directHost()
    await host.modelRequest("anthropic")
    const original: Result = { content: [filePart(SMALL_PNG, "image/png", "small.png")] }

    // when
    await host.cleanup?.()
    await host.cleanup?.()
    const event = await host.dispatchRead(original)

    // then
    expect(host.tools.registered("execute.after")).toBe(0)
    expect(event.result).toBe(original)
  })

  test("#given tool hook registration fails #when registering #then the session hook is rolled back", async () => {
    // given
    const sessions = createSessionHookTestHost()
    let disposed = false
    const session = {
      async hook(name: keyof SessionHooks, handler: unknown) {
        const registration = await sessions.session.hook(name, handler as never)
        return {
          async dispose() {
            disposed = true
            await registration.dispose()
          },
        }
      },
    }
    const error = new Error("tool hook unavailable")
    const tools = createToolHookTestHost()
    const context = {
      location: { directory: process.cwd() },
      tool: { ...tools.tool, async hook() { throw error } },
      session,
    } as Plugin.Context

    // when
    const registering = registerReadImageResizer(context, {})

    // then
    await expect(registering).rejects.toBe(error)
    expect(disposed).toBe(true)
  })

  test("#given cleanup disposal fails #when cleanup runs #then an aggregate cleanup error is reported", async () => {
    // given
    const failure = new Error("dispose failed")
    const registration = {
      async dispose() {
        throw failure
      },
    }
    let sessionHooks = 0
    let toolHooks = 0
    const context = {
      location: { directory: process.cwd() },
      session: {
        async hook() {
          sessionHooks += 1
          return { dispose: async () => {} }
        },
      },
      tool: {
        async hook() {
          toolHooks += 1
          return registration
        },
      },
    } as unknown as Plugin.Context
    const cleanup = await registerReadImageResizer(context, {})

    // when
    const cleaning = cleanup?.()

    // then
    expect(sessionHooks).toBe(1)
    expect(toolHooks).toBe(1)
    await expect(cleaning).rejects.toBeInstanceOf(AggregateError)
  })
})

async function serverFixture(options: {
  experimentalV2?: boolean
  config?: unknown
  workspaceID?: string
}) {
  const parent = mkdtempSync(join(tmpdir(), "omo-v2-read-image-server-"))
  const project = join(parent, "project")
  mkdirSync(join(project, ".omo"), { recursive: true })
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }))
  writeFileSync(
    join(project, ".omo", "omo.json"),
    JSON.stringify({ "[opencode]": options.config ?? { disabled_hooks: [] } }),
  )
  const tools = createToolHookTestHost()
  const sessions = createSessionHookTestHost()
  const experimentalV2 = "experimentalV2" in options ? options.experimentalV2 : true
  const context = {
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
    event: {
      async *subscribe() {
        yield* []
      },
    },
  } as Plugin.Context
  const serverCleanup = await opencodeV2Server.setup(context)
  onTestFinished(async () => {
    await serverCleanup?.()
  })
  await sessions.dispatch("model.request", {
    sessionID: SESSION as ModelRequest["sessionID"],
    agent: Agent.ID.make("build"),
    model: { providerID: "anthropic", id: "claude-sonnet-4-6" } as ModelRequest["model"],
    kind: "primary",
    headers: {},
  })
  let call = 0
  async function dispatchRead(result: Result): Promise<CompletedEvent> {
    const event: CompletedEvent = {
      tool: "read",
      input: { path: "small.png" },
      codemode: false,
      agent: Agent.ID.make("build"),
      sessionID: SESSION as AfterEvent["sessionID"],
      messageID: "message-fixture" as AfterEvent["messageID"],
      id: CallID.make(`server-call-${++call}`),
      status: "completed",
      result,
    }
    await tools.dispatch("execute.after", event)
    return event
  }
  return { tools, serverCleanup, dispatchRead }
}

describe("OpenCode 2 preview read image resizer server wiring", () => {
  test("#when preview is on with a valid config #then resizing is active and removed on cleanup", async () => {
    // given
    const host = await serverFixture({ experimentalV2: true })
    const original: Result = { content: [filePart(SMALL_PNG, "image/png", "small.png")] }

    // when
    const active = await host.dispatchRead(original)
    await host.serverCleanup?.()
    const cleaned = await host.dispatchRead(original)

    // then
    expect(cleaned.result).toBe(original)
    expect(active.result).not.toBe(original)
    expect(host.tools.registered("execute.after")).toBe(0)
  })

  test.each([
    { label: "preview off", options: { experimentalV2: false }, active: false },
    { label: "preview unset", options: { experimentalV2: undefined }, active: false },
    { label: "hook disabled", options: { experimentalV2: true, config: { disabled_hooks: ["read-image-resizer"] } }, active: false },
    { label: "invalid config", options: { experimentalV2: true, config: { disabled_hooks: "read-image-resizer" } }, active: false },
    { label: "non-local workspace", options: { experimentalV2: true, workspaceID: "wrk_fixture" }, active: false },
  ])("#when $label #then the resizer stays inactive", async ({ options, active }) => {
    // given
    const host = await serverFixture(options)
    const original: Result = { content: [filePart(SMALL_PNG, "image/png", "small.png")] }

    // when
    const event = await host.dispatchRead(original)

    // then
    expect(event.result === original).toBe(!active)
  })
})
