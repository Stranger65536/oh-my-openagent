import { describe, expect, onTestFinished, test } from "bun:test"
import { resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { Error as ToolError, type Info, type ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { registerSearchCompatibility } from "./search-compatibility"
import { createToolHookTestHost } from "./tool-hook-test-host"

const directory = resolve("search-fixture")
const path = (file: string) => resolve(directory, file)
const first = "samples/zeta.txt"
const second = "samples/alpha.txt"
const hidden = "samples/.hidden.txt"
const match = (file: string, line: number, text: string) => ({ entry: { path: file }, line, text })
const matches = [
  match(first, 1, "  needle  "),
  match(second, 2, " needle needle "),
  match(second, 4, "needle"),
  match(hidden, 1, "needle hidden"),
]
const truncated = "[Output truncated due to size limit]"

async function setupTool(name: string, execute: Info["execute"]) {
  const host = createToolHookTestHost([{
    name,
    description: name,
    options: { codemode: false },
    input: { type: "object" },
    output: { type: "array", items: { type: "object" } },
    execute,
  }])
  const controller = new AbortController()
  const context = { signal: controller.signal, id: "original-search-call" } as ToolContext
  const cleanup = await registerSearchCompatibility({
    app: { version: "2.5.1" },
    location: { directory },
    tool: host.tool,
  } as Pick<Plugin.Context, "app" | "location" | "tool">, {})
  onTestFinished(() => cleanup?.())
  const tool = host.snapshot().get(name)!
  return { tool, run: (args: object) => tool.execute(args, context), context, controller, host }
}

describe("OpenCode 2 preview search transform", () => {
  test("glob defaults to hidden, keeps the native path/order, and caps output at 100", async () => {
    const entries = [first, hidden, second, ...Array.from({ length: 97 }, (_, i) => `samples/${i}.txt`)]
    const hiddenValues: unknown[] = []
    const native: Info["execute"] = async (input, context) => {
      expect(context).toBe(fixture.context)
      expect(input).toMatchObject({ pattern: "*.txt", path: "samples", limit: 100 })
      hiddenValues.push(input.hidden)
      return input.hidden === false
        ? { output: [] }
        : { output: entries.map((file) => ({ path: file })), metadata: { truncated: true } }
    }
    const fixture = await setupTool("glob", native)
    const schema = z.toJSONSchema(fixture.tool.input as z.ZodType)
    expect(schema.required).toEqual(["pattern"])
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(["hidden", "path", "pattern"])
    const args = { pattern: "*.txt", path: "samples" }
    const transformed = fixture.host.snapshot().get("glob")!
    const result = await transformed.execute(args, fixture.context)
    expect(result.content).toBe(
      `Found 100 file(s)\n\n${entries.map(path).join("\n")}\n\n` +
      "(Results are truncated. Consider using a more specific path or pattern.)",
    )
    expect(result.output).toBeUndefined()
    expect((await fixture.run({ ...args, hidden: false })).content).toBe("No files found")
    expect(hiddenValues).toEqual([true, false])
  })

  test.each([
    { label: "default files", args: {}, want: `Found 3 match(es) in 3 file(s)\n\n${path(first)}\n\n${path(second)}\n\n${path(hidden)}\n` },
    { label: "unlimited files", args: { output_mode: "files_with_matches", head_limit: 0 }, want: `Found 3 match(es) in 3 file(s)\n\n${path(first)}\n\n${path(second)}\n\n${path(hidden)}\n` },
    { label: "limited files", args: { output_mode: "files_with_matches", head_limit: 2 }, want: `Found 2 match(es) in 2 file(s)\n${truncated}\n\n${path(first)}\n\n${path(second)}\n` },
    { label: "content", args: { output_mode: "content" }, want: `Found 4 match(es) in 3 file(s)\n\n${path(first)}\n  1: needle\n\n${path(second)}\n  2: needle needle\n  4: needle\n\n${path(hidden)}\n  1: needle hidden\n` },
    { label: "limited content", args: { output_mode: "content", head_limit: 1 }, want: `Found 1 match(es) in 1 file(s)\n${truncated}\n\n${path(first)}\n  1: needle\n` },
    { label: "count", args: { output_mode: "count" }, want: `Found 4 match(es) in 3 file(s):\n\n       2: ${path(second)}\n       1: ${path(first)}\n       1: ${path(hidden)}` },
    { label: "limited count", args: { output_mode: "count", head_limit: 1 }, want: `Found 1 match(es) in 1 file(s):\n\n       1: ${path(first)}` },
  ])("formats grep results and limits the selected unit: $label", async ({ args, want }) => {
    const fixture = await setupTool("grep", async (input, context) => {
      expect(input).toEqual({ pattern: "needle", path: "samples", include: "*.txt", limit: 100 })
      expect(context).toBe(fixture.context)
      return { output: matches }
    })
    const result = await fixture.run({ pattern: "needle", path: "samples", include: "*.txt", ...args })
    expect(result.content).toBe(want)
    expect(result.output).toBeUndefined()
  })

  test("grep offers the legacy input fields and filters hidden descendants on unfiltered calls", async () => {
    const fixture = await setupTool("grep", async () => ({ output: matches }))
    const schema = z.toJSONSchema(fixture.tool.input as z.ZodType)
    expect(schema.required).toEqual(["pattern"])
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(["head_limit", "include", "output_mode", "path", "pattern"])
    expect(schema.properties?.output_mode).toMatchObject({ enum: ["content", "files_with_matches", "count"] })
    expect((await fixture.run({ pattern: "needle", path: path("samples") })).content)
      .toBe(`Found 2 match(es) in 2 file(s)\n\n${path(first)}\n\n${path(second)}\n`)
    const explicit = await setupTool("grep", async () => ({ output: [matches[3]] }))
    expect((await explicit.run({ pattern: "needle", path: hidden })).content)
      .toBe(`Found 1 match(es) in 1 file(s)\n\n${path(hidden)}\n`)
  })

  test.each([
    { include: "!*.md", files: [first] },
    { include: "*.txt", files: [first, hidden] },
  ])("forwards $include and applies V1 hidden-file behavior", async ({ include, files }) => {
    const fixture = await setupTool("grep", async (input) => {
      expect(input).toMatchObject({ pattern: "needle", path: "samples", include })
      return { output: [match(first, 1, "needle"), match(hidden, 1, "needle")] }
    })
    const result = await fixture.run({ pattern: "needle", path: "samples", include })
    expect(result.content).toBe(`Found ${files.length} match(es) in ${files.length} file(s)\n\n${files.map(path).join("\n\n")}\n`)
  })

  test("partial counts disclose the stock line cap instead of claiming the count is complete", async () => {
    const fixture = await setupTool("grep", async () => ({
      output: Array.from({ length: 100 }, (_, i) => match(first, i + 1, "needle")),
      metadata: { truncated: true },
    }))
    const result = await fixture.run({ pattern: "needle", output_mode: "count" })
    expect(result.content).toBe(
      `Found 100 match(es) in 1 file(s):\n\n     100: ${path(first)}\n\n${truncated}`,
    )
  })

  test("content omits previews that stock already dropped from its byte-limited rendering", async () => {
    const fixture = await setupTool("grep", async () => ({
      output: matches.slice(0, 2),
      content: `Found 2 matches\n${path(first)}:\n  Line 1:   needle  \n\n` +
        "(Results are truncated: showing first 1 results. Consider using a more specific path or pattern.)",
      metadata: { truncated: true },
    }))
    expect((await fixture.run({ pattern: "needle", output_mode: "content" })).content)
      .toBe(`Found 1 match(es) in 1 file(s)\n${truncated}\n\n${path(first)}\n  1: needle\n`)
  })

  test.each([
    { mode: "files_with_matches", smallerBudget: false },
    { mode: "count", smallerBudget: false },
    { mode: "files_with_matches", smallerBudget: true },
    { mode: "count", smallerBudget: true },
  ])("fits whole multibyte $mode rows and a notice in the byte budget (small: $smallerBudget)", async ({ mode, smallerBudget }) => {
    const folder = "界".repeat(72)
    const files = Array.from({ length: 100 }, (_, i) => `${folder}/${folder}/${folder}/${String(i).padStart(3, "0")}.txt`)
    const nativeContent = `Found 100 matches\n${files.slice(0, 7).map((file) => `${path(file)}:\n  Line 1: needle`).join("\n\n")}\n\n` +
      "(Results are truncated: showing first 7 results. Consider using a more specific path or pattern.)"
    const budget = smallerBudget ? Buffer.byteLength(nativeContent) : 50 * 1024
    const fixture = await setupTool("grep", async () => ({
      output: files.map((file) => match(file, 1, "needle")),
      ...(smallerBudget ? { content: nativeContent, metadata: { truncated: true } } : {}),
    }))

    const result = await fixture.run({ pattern: "needle", output_mode: mode })
    const content = String(result.content)
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(budget)
    expect(content).toContain(truncated)
    const paths = content.split("\n").filter((line) => line.endsWith(".txt")).map((line) =>
      mode === "count" ? line.replace(/^       1: /, "") : line,
    )
    expect(paths.length).toBeGreaterThan(0)
    expect(paths.length).toBeLessThan(files.length)
    expect(paths).toEqual(files.slice(0, paths.length).map(path))
    expect(content).toStartWith(`Found ${paths.length} match(es) in ${paths.length} file(s)`)
  })

  test("a capped search with only hidden matches does not claim there were no other matches", async () => {
    const fixture = await setupTool("grep", async () => ({
      output: Array.from({ length: 100 }, (_, i) => match(hidden, i + 1, "needle")),
      metadata: { truncated: true },
    }))
    expect((await fixture.run({ pattern: "needle" })).content).toBe(`No matches found\n\n${truncated}`)
  })

  test.each([
    { name: "glob", error: "Search path does not exist: missing", want: "Error: ENOENT: Search path does not exist: missing" },
    { name: "grep", error: "Search path does not exist: missing", want: "No matches found" },
    { name: "grep", error: "Invalid regex pattern: rg: regex parse error", want: "Error: rg: regex parse error" },
  ])("maps a stock $name search failure to V1 content: $error", async ({ name, error, want }) => {
    const fixture = await setupTool(name, async () => {
      throw new ToolError({ message: error })
    })
    expect((await fixture.run({ pattern: "[", path: "missing" })).content).toBe(want)
  })

  test("preserves a typed denial even when its message resembles a search failure", async () => {
    const denial = new ToolError({
      message: "Search path does not exist: withheld",
      error: { _tag: "Permission.BlockedError" },
    })
    const fixture = await setupTool("grep", async () => {
      throw denial
    })
    await expect(fixture.run({ pattern: "needle", path: "withheld" })).rejects.toBe(denial)
  })

  test("does not format a result that completes after cancellation", async () => {
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const fixture = await setupTool("grep", async (_input, context) => {
      expect(context).toBe(fixture.context)
      entered.resolve()
      await finish.promise
      return { output: matches }
    })
    const run = fixture.run({ pattern: "needle" })
    await entered.promise
    fixture.controller.abort()
    finish.resolve()
    await expect(run).rejects.toBe(fixture.controller.signal.reason)
  })
})
