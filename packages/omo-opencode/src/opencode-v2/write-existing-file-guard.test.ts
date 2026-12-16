import { describe, expect, onTestFinished, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Agent, Command, type Plugin } from "@opencode/plugin"
import { CallID, Error as ToolError, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"
import { registerWriteExistingFileGuard } from "./write-existing-file-guard"

type BeforeEvent = ToolHooks["execute.before"]
const blocked = "File already exists. Use edit tool instead."
const nativeDenied = "Native path permission denied"
const original = "\ufefffirst line\r\n第二行\r\n"
const stockInput = Command.Info.mapFields(({ name }) => ({
  path: name.annotate({ description: "Path to the file to write to" }),
  content: name.annotate({ description: "Content to write to the file" }),
}))
const stockWrite = {
  name: "write",
  description: "Write fixture",
  options: { codemode: false, permission: "edit" } as const,
  input: stockInput,
  async execute(input: { path: string; content: string }): Promise<Result> {
    if ("overwrite" in input) throw new Error("Native schema rejected input")
    mkdirSync(dirname(input.path), { recursive: true })
    writeFileSync(input.path, input.content)
    return { output: "Wrote file successfully" }
  },
}

async function fixture(
  options: {
    experimentalV2?: boolean
    disabledHooks?: unknown
    sandbox?: boolean
    subdirectory?: string
    version?: string
    earlierWriteInput?: z.ZodType
  } = {},
) {
  const parent = mkdtempSync(join(tmpdir(), "omo-v2-write-guard-"))
  const project = join(parent, "project")
  const directory = join(project, options.subdirectory ?? "")
  mkdirSync(join(project, ".omo"), { recursive: true })
  if (options.subdirectory) mkdirSync(directory, { recursive: true })
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }))
  writeFileSync(
    join(project, ".omo", "omo.json"),
    JSON.stringify({
      "[opencode]": { disabled_hooks: options.disabledHooks ?? [] },
    }),
  )
  const tools = createToolHookTestHost([stockWrite])
  const earlierWriteInput = options.earlierWriteInput
  if (earlierWriteInput) {
    await tools.tool.transform((editor) => {
      editor.update("write", (tool) => {
        tool.input = earlierWriteInput
      })
    })
  }
  const context = {
    app: { version: options.version ?? "2.5.1" },
    options: { experimentalV2: options.experimentalV2 ?? true },
    location: { directory, ...(options.sandbox ? { workspaceID: "wrk_fixture" } : {}) },
    tool: tools.tool,
    session: createSessionHookTestHost().session,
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
  const writeTool = () => tools.snapshot().get("write")!

  async function execute(
    tool: string,
    input: Record<string, unknown>,
    session = "session-a",
    native?: (path: string) => Result | Promise<Result>,
  ) {
    let decoded: unknown = input
    if (tool === "write") {
      const schema = writeTool().input
      decoded = schema === stockInput ? stockInput.make(input) : (schema as z.ZodType).parse(input)
    }
    const event: BeforeEvent = {
      tool,
      input: decoded,
      codemode: false,
      agent: Agent.ID.make("build"),
      sessionID: session as BeforeEvent["sessionID"],
      messageID: "message-fixture" as BeforeEvent["messageID"],
      id: CallID.make(`call-${++call}`),
    }
    await tools.dispatch("execute.before", event)

    let result: Result
    try {
      const args = event.input as Record<string, unknown>
      if (typeof args.path !== "string" || "overwrite" in args) throw new Error("Native schema rejected input")
      const path = resolve(directory, args.path)
      if (native) result = await native(path)
      else if (tool === "read") {
        result = {
          output: statSync(path).isDirectory()
            ? { type: "directory", entries: [] }
            : { type: "text", offset: 1, content: readFileSync(path, "utf8") },
        }
      } else {
        if (typeof args.content !== "string") throw new Error("Native schema rejected input")
        result = await stockWrite.execute({ ...args, path, content: args.content })
      }
    } catch (error) {
      const reported = new ToolError({ message: error instanceof Error ? error.message : String(error), error })
      await tools.dispatch("execute.after", { ...event, status: "error", error: reported })
      throw reported
    }
    await tools.dispatch("execute.after", { ...event, status: "completed", result })
    return result.output
  }

  const seed = (path: string) => {
    const file = resolve(directory, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, original)
    return file
  }
  const read = (path: string, session?: string) => execute("read", { path }, session)
  const write = (path: string, content: string, session?: string) => execute("write", { path, content }, session)
  return { cleanup, directory, execute, read, seed, tools, write, writeTool }
}

describe("OpenCode 2 preview write-existing-file guard", () => {
  test("#when the stock Write schema is transformed #then it keeps the model-facing fields and native executor", async () => {
    const host = await fixture()
    const tool = host.writeTool()
    const schema = tool.input as z.ZodType
    const json = z.toJSONSchema(schema)

    expect(Object.keys(json.properties ?? {})).toEqual(["path", "content"])
    expect(json.required).toEqual(["path", "content"])
    expect(schema.safeParse({ path: "file", content: 42, overwrite: true }).success).toBe(false)
    expect(schema.safeParse({ content: "replacement", overwrite: true }).success).toBe(false)
    expect(tool.execute).toBe(stockWrite.execute)
    expect(tool.options?.permission).toBe("edit")
    expect(schema.parse({ path: "file", content: "replacement", overwrite: true })).toHaveProperty("overwrite", true)
  })

  test("#given an earlier transform requires a reason #then preview preserves its schema and validation", async () => {
    const earlierWriteInput = z.object({ path: z.string(), content: z.string(), reason: z.string().min(1) })
    const host = await fixture({ earlierWriteInput })
    const input = { path: "new.txt", content: "replacement" }

    const schema = host.writeTool().input as z.ZodType
    expect(z.toJSONSchema(schema).required).toEqual(["path", "content", "reason"])
    await expect(host.execute("write", input)).rejects.toThrow("reason")
    expect(existsSync(join(host.directory, input.path))).toBe(false)
    await host.execute("write", { ...input, reason: "Replace stale content" })
    expect(readFileSync(join(host.directory, input.path), "utf8")).toBe(input.content)
  })

  test("#given an unread file #when Write tries to overwrite it #then the exact denial preserves every byte", async () => {
    const host = await fixture()
    const file = host.seed("existing.txt")

    await expect(host.write("existing.txt", "replacement")).rejects.toThrow(new Error(blocked))
    expect(readFileSync(file)).toEqual(Buffer.from(original))
  })

  test("#given a completed Read #when two overwrites race #then only its own session can use the grant, once", async () => {
    const host = await fixture()
    const file = host.seed("existing.txt")
    await host.read("existing.txt")
    await expect(host.write(file, "different session", "session-b")).rejects.toThrow(blocked)

    const results = await Promise.allSettled([host.write(file, "one"), host.write(file, "two")])
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((result) => result.status === "rejected")).toEqual([
      { status: "rejected", reason: new Error(blocked) },
    ])
    expect(["one", "two"]).toContain(readFileSync(file, "utf8"))
    await expect(host.write(file, "third")).rejects.toThrow(blocked)
  })

  test("#given a missing file #when written twice without Read #then the second Write cannot change it", async () => {
    const host = await fixture()
    await host.write("new/sub/file.txt", "created")
    await expect(host.write("new/sub/file.txt", "lost")).rejects.toThrow(blocked)
    expect(readFileSync(join(host.directory, "new/sub/file.txt"), "utf8")).toBe("created")
  })

  test.each([true, "TrUe"])(
    "#given overwrite=%p #when the flag bypasses the guard #then the native schema sees no extra field",
    async (overwrite) => {
      const host = await fixture()
      const file = host.seed("existing.txt")
      const input = Object.freeze({ path: file, content: "replacement", overwrite })
      await host.execute("write", input)
      expect(readFileSync(file, "utf8")).toBe("replacement")
      expect(input.overwrite).toBe(overwrite)
    },
  )

  test.each([false, "false"])(
    "#given overwrite=%p #when Write targets an unread file #then the guard preserves its bytes",
    async (overwrite) => {
      const host = await fixture()
      const file = host.seed("existing.txt")

      await expect(host.execute("write", { path: file, content: "replacement", overwrite })).rejects.toThrow(blocked)
      expect(readFileSync(file)).toEqual(Buffer.from(original))
    },
  )

  test("#given an .omo path, a lookalike, and an external path #when written #then only the in-scope lookalike is guarded", async () => {
    const host = await fixture()
    const workspace = host.seed(".omo/plans/plan.md")
    const lookalike = host.seed(".omo-backup/plan.md")
    const outside = host.seed("../external.txt")

    await host.write(workspace, "new plan")
    await host.write(outside, "native external write")
    await expect(
      host.execute("write", { path: lookalike, content: "replacement", overwrite: "false" }),
    ).rejects.toThrow(blocked)
    expect(readFileSync(workspace, "utf8")).toBe("new plan")
    expect(readFileSync(outside, "utf8")).toBe("native external write")
    expect(readFileSync(lookalike, "utf8")).toBe(original)
  })

  test("#given the session root is inside .omo #when Write overwrites an unread plan #then the exception still applies", async () => {
    const host = await fixture({ subdirectory: join(".omo", "plans") })
    const plan = host.seed("plan.md")

    await host.write("plan.md", "new plan")

    expect(readFileSync(plan, "utf8")).toBe("new plan")
  })

  test("#given two sessions read the same file #when an allowed Write fails natively #then V1 still consumes and invalidates grants", async () => {
    const host = await fixture()
    const file = host.seed("existing.txt")
    await host.read(file)
    await host.read(file, "session-b")

    await expect(
      host.execute("write", { path: file, content: "replacement" }, undefined, () => {
        throw new Error(nativeDenied)
      }),
    ).rejects.toThrow(nativeDenied)
    await expect(host.write(file, "stale A")).rejects.toThrow(blocked)
    await expect(host.write(file, "stale B", "session-b")).rejects.toThrow(blocked)
    expect(readFileSync(file)).toEqual(Buffer.from(original))
  })

  test("#given another session's Read is pending at Write admission #when it finishes before the Write commits #then it cannot grant an overwrite", async () => {
    const host = await fixture()
    const file = host.seed("existing.txt")
    await host.read(file, "session-a")
    const readStarted = Promise.withResolvers<void>()
    const finishRead = Promise.withResolvers<void>()
    const reading = host.execute("read", { path: "existing.txt" }, "session-b", async (path) => {
      const content = readFileSync(path, "utf8")
      readStarted.resolve()
      await finishRead.promise
      return { output: { type: "text", offset: 1, content } }
    })

    try {
      await Promise.race([
        readStarted.promise,
        reading.then(() => {
          throw new Error("Session B's Read completed before it could be paused")
        }),
      ])
      await host.execute("write", { path: file, content: "session A committed" }, "session-a", async (path) => {
        finishRead.resolve()
        expect(await reading).toMatchObject({ content: original })
        writeFileSync(path, "session A committed")
        return { output: "Wrote file successfully" }
      })
    } finally {
      finishRead.resolve()
      await reading
    }

    await expect(host.write(file, "stale overwrite", "session-b")).rejects.toThrow(blocked)
    expect(readFileSync(file, "utf8")).toBe("session A committed")
    await host.read(file, "session-b")
    await host.write(file, "fresh overwrite", "session-b")
    expect(readFileSync(file, "utf8")).toBe("fresh overwrite")
  })

  test("#given a denied Read and explicit overwrite #when native permission rejects both #then no grant or write is produced", async () => {
    const host = await fixture()
    const file = host.seed("existing.txt")
    const deny = () => {
      throw new Error(nativeDenied)
    }

    await expect(host.execute("read", { path: file }, undefined, deny)).rejects.toThrow(nativeDenied)
    await expect(
      host.execute("write", { path: file, content: "bypass", overwrite: true }, undefined, deny),
    ).rejects.toThrow(nativeDenied)
    await expect(host.write(file, "unread")).rejects.toThrow(blocked)
    expect(readFileSync(file)).toEqual(Buffer.from(original))
  })

  test("#given a case alias through a directory symlink #when writing the canonical file #then identity follows the filesystem", async () => {
    const host = await fixture()
    const file = host.seed("real/CaseFile.txt")
    symlinkSync(join(host.directory, "real"), join(host.directory, "linked"), "junction")
    // An unread alias into an ordinary file does not inherit .omo's exception.
    symlinkSync(join(host.directory, "real"), join(host.directory, ".omo", "linked"), "junction")
    await expect(host.write(".omo/linked/CaseFile.txt", "unread")).rejects.toThrow(blocked)

    const lowercase = join(host.directory, "linked", "casefile.txt")
    if (!existsSync(lowercase)) {
      writeFileSync(lowercase, "a distinct file")
      await host.read(lowercase)
      await expect(host.write(file, "different file")).rejects.toThrow(blocked)
    } else {
      await host.read(lowercase)
      await host.write(file, "case alias")
    }
    await host.read("linked/./CaseFile.txt")
    await host.write(file, "symlink alias")
    expect(readFileSync(file, "utf8")).toBe("symlink alias")
  })

  test("#given Read started on a missing path #when stock returns a recovered file #then no grant attaches to the requested path", async () => {
    const host = await fixture()
    const alternate = host.seed("alternate.txt")
    await host.execute("read", { path: "missing.txt" }, undefined, () => {
      host.seed("missing.txt")
      return { output: { type: "text", offset: 1, content: readFileSync(alternate, "utf8") } }
    })
    await expect(host.write("missing.txt", "replacement")).rejects.toThrow(blocked)
    await expect(host.write(alternate, "replacement")).rejects.toThrow(blocked)
  })

  test("#given a file changes before Read settles #then the completed result cannot grant an overwrite of the replacement", async () => {
    const host = await fixture()
    const file = host.seed("existing.txt")
    await host.execute("read", { path: file }, undefined, (path) => {
      const content = readFileSync(path, "utf8")
      writeFileSync(path, "different version")
      return { output: { type: "text", offset: 1, content } }
    })
    await expect(host.write(file, "replacement")).rejects.toThrow(blocked)
  })

  test("#given a stock local alias #when Write targets an unread existing file #then it cannot skip the guard", async () => {
    const host = await fixture()
    const file = host.seed("existing.txt")
    if (process.platform === "win32") {
      const windowsShellPath = `/${file[0].toLowerCase()}${file.slice(2).replaceAll("\\", "/")}`
      await expect(
        host.execute("write", { path: windowsShellPath, content: "replacement" }, undefined, () => {
          writeFileSync(file, "replacement")
          return { output: "success" }
        }),
      ).rejects.toThrow(blocked)
    } else {
      await expect(host.write(`${host.directory}/./existing.txt`, "replacement")).rejects.toThrow(blocked)
    }
    expect(readFileSync(file, "utf8")).toBe(original)
  })

  test.each([
    { label: "enabled", experimentalV2: true, disabledHooks: [], active: true },
    { label: "exactly disabled", experimentalV2: true, disabledHooks: ["write-existing-file-guard"], active: false },
    { label: "differently cased", experimentalV2: true, disabledHooks: ["WRITE-EXISTING-FILE-GUARD"], active: true },
    { label: "invalid config", experimentalV2: true, disabledHooks: "write-existing-file-guard", active: false },
    { label: "preview off", experimentalV2: false, disabledHooks: [], active: false },
    { label: "non-local workspace", experimentalV2: true, disabledHooks: [], sandbox: true, active: false },
    { label: "other host version", experimentalV2: true, disabledHooks: [], version: "2.5.2", active: true },
  ])("#when $label #then preview setup and cleanup respect the hook gate", async ({ active, ...options }) => {
    const host = await fixture(options)
    const file = host.seed("existing.txt")
    const transformed = active && !options.version
    expect(host.writeTool().input === stockInput).toBe(!transformed)
    if (active) await expect(host.write(file, "before cleanup")).rejects.toThrow(blocked)
    else await host.write(file, "before cleanup")

    await host.cleanup?.()
    expect(host.writeTool().input).toBe(stockInput)
    expect(host.tools.registered("execute.before")).toBe(0)
    expect(host.tools.registered("execute.after")).toBe(0)
    await host.write(file, "after cleanup")
    expect(readFileSync(file, "utf8")).toBe("after cleanup")
  })

  test("#when stock rejects registration of the Write transform #then neither execution hook remains installed", async () => {
    const tools = createToolHookTestHost()
    const error = new Error("Unable to register Write transform")
    const ctx = {
      app: { version: "2.5.1" },
      location: { directory: process.cwd() },
      tool: { ...tools.tool, async transform() { throw error } },
    } as Plugin.Context

    await expect(registerWriteExistingFileGuard(ctx, {})).rejects.toBe(error)
    expect(tools.registered("execute.before")).toBe(0)
    expect(tools.registered("execute.after")).toBe(0)
  })
})
