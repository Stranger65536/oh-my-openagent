import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { Agent, type Plugin } from "@opencode/plugin"
import { CallID, Error as ToolError, type Result, type ToolHooks } from "@opencode/plugin/promise/tool"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { registerWebFetchRedirectGuard } from "./webfetch-redirect-guard"
import { createToolHookTestHost } from "./tool-hook-test-host"

type BeforeEvent = ToolHooks["execute.before"]
type AfterEvent = ToolHooks["execute.after"]
type Completed = Extract<AfterEvent, { status: "completed" }>
type Errored = Extract<AfterEvent, { status: "error" }>

const originalFetch = globalThis.fetch
const invocation = {
  agent: Agent.ID.make("build"),
  sessionID: "ses_test" as AfterEvent["sessionID"],
  messageID: "message_test" as AfterEvent["messageID"],
  codemode: false,
}

type FetchCall = {
  url: string
  init?: RequestInit
}

function createFetchMock(
  implementation: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(implementation, {
    preconnect: Reflect.get(originalFetch, "preconnect"),
  })
}

function getHeaderValue(headers: RequestInit["headers"], key: string): string | undefined {
  if (!headers) return undefined
  if (headers instanceof Headers) return headers.get(key) ?? undefined
  if (Array.isArray(headers)) {
    const match = headers.find(([name]) => name.toLowerCase() === key.toLowerCase())
    return match?.[1]
  }

  const match = Object.entries(headers).find(([name]) => name.toLowerCase() === key.toLowerCase())
  return typeof match?.[1] === "string" ? match[1] : undefined
}

function beforeEvent(tool: string, input: unknown, id = "call_test"): BeforeEvent {
  return {
    ...invocation,
    tool,
    input,
    id: CallID.make(id),
  }
}

function completedAfter(result: Result, id = "call_test", tool = "webfetch"): Completed {
  return {
    ...invocation,
    tool,
    input: { url: "https://example.com/start" },
    id: CallID.make(id),
    status: "completed",
    result,
  }
}

function erroredAfter(error: Errored["error"], id = "call_test", tool = "webfetch"): Errored {
  return {
    ...invocation,
    tool,
    input: { url: "https://example.com/start" },
    id: CallID.make(id),
    status: "error",
    error,
  }
}

async function dispatchWith(...args: [config?: OhMyOpenCodeConfig]) {
  const config = args.length === 0 ? {} : args[0]
  const host = createToolHookTestHost()
  const cleanup = await registerWebFetchRedirectGuard({ tool: host.tool }, config)
  return {
    dispatchBefore: (event: BeforeEvent) => host.dispatch("execute.before", event),
    dispatchAfter: (event: AfterEvent) => host.dispatch("execute.after", event),
    cleanup,
    host,
  }
}

afterEach(() => {
  globalThis.fetch = originalFetch
  setSystemTime()
})

describe("OpenCode 2 preview webfetch redirect guard", () => {
  test("#when a webfetch URL redirects #then it resolves the relative location and rewrites frozen input", async () => {
    // given
    const calls: FetchCall[] = []
    globalThis.fetch = createFetchMock(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      if (calls.length === 1) {
        return new Response(null, { status: 302, headers: { Location: "/docs/final" } })
      }
      return new Response("ok", { status: 200 })
    })
    const input = Object.freeze({ url: "https://example.com/docs/start", format: "html", timeout: 5 })
    const event = beforeEvent("webfetch", input)
    const { dispatchBefore, cleanup } = await dispatchWith()

    // when
    await dispatchBefore(event)

    // then
    expect(event.input).toEqual({
      url: "https://example.com/docs/final",
      format: "html",
      timeout: 5,
    })
    expect(input.url).toBe("https://example.com/docs/start")
    expect(calls).toHaveLength(2)
    expect(calls[0]?.init?.redirect).toBe("manual")
    expect(getHeaderValue(calls[0]?.init?.headers, "accept")).toContain("text/html")
    expect(getHeaderValue(calls[0]?.init?.headers, "user-agent")).toContain("Mozilla/5.0")
    expect(getHeaderValue(calls[0]?.init?.headers, "accept-language")).toBe("en-US,en;q=0.9")
    await cleanup?.()
  })

  test("#when the redirect chain exceeds the limit #then the pending failure rewrites a completed stock result with the original URL", async () => {
    // given
    globalThis.fetch = createFetchMock(async () => {
      return new Response(null, { status: 302, headers: { Location: "/loop" } })
    })
    const metadata = Object.freeze({ contentType: "text/plain" })
    const output = Object.freeze({ contentType: "text/plain", output: "raw redirect failure" })
    const result = Object.freeze({
      content: Object.freeze([{ type: "text", text: "raw redirect failure" } as const]),
      output,
      metadata,
    })
    const before = beforeEvent("webfetch", Object.freeze({ url: "https://example.com/loop" }))
    const after = completedAfter(result)
    const { dispatchBefore, dispatchAfter, cleanup } = await dispatchWith()

    // when
    await dispatchBefore(before)
    const beforeInput = before.input
    await dispatchAfter(after)
    const rewritten = after.result
    await dispatchAfter(after)

    // then
    const message = "Error: WebFetch failed: exceeded maximum redirects (10) for https://example.com/loop"
    expect(beforeInput).toEqual({ url: "https://example.com/loop" })
    expect(rewritten.content).toEqual([{ type: "text", text: message }])
    expect(rewritten.output).toEqual({ contentType: "text/plain", output: message })
    expect(rewritten.metadata).toBe(metadata)
    expect(after.result).toBe(rewritten)
    await cleanup?.()
  })

  test("#when a pending redirect failure settles as a stock error #then its cause is removed and the model sees the URL-specific message", async () => {
    // given
    globalThis.fetch = createFetchMock(async () => {
      return new Response(null, { status: 302, headers: { Location: "/loop" } })
    })
    const before = beforeEvent("webfetch", { url: "https://example.com/loop" })
    const cause = new Error("Too many redirects (more than 10)")
    const after = erroredAfter(new ToolError({ message: "Unable to fetch https://example.com/loop", error: cause }))
    const { dispatchBefore, dispatchAfter, cleanup } = await dispatchWith()

    // when
    await dispatchBefore(before)
    await dispatchAfter(after)

    // then
    expect(after.status).toBe("error")
    if (after.status !== "error") throw new Error("Expected an error event")
    expect(after.error.message).toBe(
      "Error: WebFetch failed: exceeded maximum redirects (10) for https://example.com/loop",
    )
    expect(after.error.error).toBeUndefined()
    await cleanup?.()
  })

  test.each([
    {
      label: "stock error status with redirect-loop cause",
      event: () =>
        erroredAfter(
          new ToolError({
            message: "Unable to fetch https://example.com/loop",
            error: new Error("Too many redirects (more than 10)"),
          }),
        ),
      read: (event: AfterEvent) => (event.status === "error" ? event.error.message : undefined),
      cause: (event: AfterEvent) => (event.status === "error" ? event.error.error : undefined),
    },
    {
      label: "error status without a cause",
      event: () => erroredAfter(new ToolError({ message: "error: too many redirects" })),
      read: (event: AfterEvent) => (event.status === "error" ? event.error.message : undefined),
      cause: (event: AfterEvent) => (event.status === "error" ? event.error.error : undefined),
    },
    {
      label: "completed error string",
      event: () =>
        completedAfter({
          content: "Error: The response redirected too many times. For more information, pass `verbose: true`",
        }),
      read: (event: AfterEvent) => (event.status === "completed" ? event.result.content : undefined),
      cause: () => undefined,
    },
    {
      label: "completed error text array",
      event: () =>
        completedAfter({
          content: [{ type: "text", text: "error: redirected too many times" }],
        }),
      read: (event: AfterEvent) =>
        event.status === "completed" && Array.isArray(event.result.content)
          ? event.result.content.map((part) => (part.type === "text" ? part.text : "")).join("")
          : undefined,
      cause: () => undefined,
    },
  ])("#when a raw redirect-loop failure arrives as $label #then it normalizes without a tracked URL", async ({
    event: build,
    read,
    cause,
  }) => {
    // given
    const event = build()
    const { dispatchAfter, cleanup } = await dispatchWith()

    // when
    await dispatchAfter(event)

    // then
    expect(read(event)).toBe("Error: WebFetch failed: exceeded maximum redirects (10)")
    expect(cause(event)).toBeUndefined()
    await cleanup?.()
  })

  test("#when successful fetched content mentions redirect loops #then it stays unchanged", async () => {
    // given
    const result = Object.freeze({
      content: "This page explains why browsers hit too many redirects in some setups.",
      metadata: Object.freeze({ contentType: "text/plain" }),
    })
    const event = completedAfter(result)
    const { dispatchAfter, cleanup } = await dispatchWith()

    // when
    await dispatchAfter(event)

    // then
    expect(event.result).toBe(result)
    await cleanup?.()
  })

  test("#when a completed webfetch result has a string error that is not a redirect loop #then it stays unchanged", async () => {
    // given
    const result = Object.freeze({ content: "Error: certificate expired" })
    const event = completedAfter(result)
    const { dispatchAfter, cleanup } = await dispatchWith()

    // when
    await dispatchAfter(event)

    // then
    expect(event.result).toBe(result)
    await cleanup?.()
  })

  test("#when the pre-resolution fetch fails #then before leaves input untouched and does not record a pending failure", async () => {
    // given
    let calls = 0
    globalThis.fetch = createFetchMock(async () => {
      calls += 1
      throw new Error("network down")
    })
    const input = Object.freeze({ url: "https://example.com/unreachable", format: "markdown" })
    const before = beforeEvent("webfetch", input)
    const { dispatchBefore, dispatchAfter, cleanup } = await dispatchWith()

    // when
    await dispatchBefore(before)
    const after = erroredAfter(
      new ToolError({
        message: "Unable to fetch https://example.com/unreachable",
        error: new Error("Too many redirects (more than 10)"),
      }),
    )
    await dispatchAfter(after)

    // then
    expect(calls).toBe(1)
    expect(before.input).toBe(input)
    if (after.status !== "error") throw new Error("Expected an error event")
    expect(after.error.message).toBe("Error: WebFetch failed: exceeded maximum redirects (10)")
    await cleanup?.()
  })

  test("cleans up stale pending failures after 15 minutes on the next before hook", async () => {
    // given
    const start = new Date("2026-01-01T00:00:00.000Z")
    setSystemTime(start)
    globalThis.fetch = createFetchMock(async () => {
      return new Response(null, { status: 302, headers: { Location: "/loop" } })
    })
    const { dispatchBefore, dispatchAfter, cleanup } = await dispatchWith()
    await dispatchBefore(beforeEvent("webfetch", { url: "https://example.com/loop" }, "call-stale"))

    // when
    setSystemTime(new Date(start.getTime() + 15 * 60 * 1000 + 1))
    globalThis.fetch = createFetchMock(async () => new Response("ok", { status: 200 }))
    await dispatchBefore(beforeEvent("webfetch", { url: "https://example.com/next" }, "call-next"))
    const staleAfter = completedAfter({ content: "plain success" }, "call-stale")
    await dispatchAfter(staleAfter)

    // then
    expect(staleAfter.result.content).toBe("plain success")
    await cleanup?.()
  })

  test.each([
    { label: "non-webfetch tool", tool: "grep", input: { url: "https://example.com/start" } },
    { label: "missing URL", tool: "webfetch", input: { format: "markdown" } },
    { label: "empty URL", tool: "webfetch", input: { url: "" } },
    { label: "non-string URL", tool: "webfetch", input: { url: 42 } },
    { label: "non-object input", tool: "webfetch", input: "https://example.com/start" },
  ])("#when before sees $label #then it leaves input untouched without fetching", async ({ tool, input }) => {
    // given
    let calls = 0
    globalThis.fetch = createFetchMock(async () => {
      calls += 1
      return new Response("ok", { status: 200 })
    })
    const event = beforeEvent(tool, input)
    const { dispatchBefore, cleanup } = await dispatchWith()

    // when
    await dispatchBefore(event)

    // then
    expect(event.input).toBe(input)
    expect(calls).toBe(0)
    await cleanup?.()
  })

  test("leaves non-webfetch after events untouched", async () => {
    // given
    const result = Object.freeze({ content: "error: too many redirects" })
    const event = completedAfter(result, "call_test", "grep")
    const { dispatchAfter, cleanup } = await dispatchWith()

    // when
    await dispatchAfter(event)

    // then
    expect(event.result).toBe(result)
    await cleanup?.()
  })

  test.each([undefined, { disabled_hooks: ["webfetch-redirect-guard"] }] satisfies (OhMyOpenCodeConfig | undefined)[])(
    "#when config is %j #then preview setup does not register the hooks",
    async (config) => {
      // given
      let calls = 0
      globalThis.fetch = createFetchMock(async () => {
        calls += 1
        return new Response("ok", { status: 200 })
      })
      const event = beforeEvent("webfetch", { url: "https://example.com/start" })
      const { dispatchBefore, cleanup, host } = await dispatchWith(config)

      // when
      await dispatchBefore(event)

      // then
      expect(cleanup).toBeUndefined()
      expect(host.registered("execute.before")).toBe(0)
      expect(host.registered("execute.after")).toBe(0)
      expect(event.input).toEqual({ url: "https://example.com/start" })
      expect(calls).toBe(0)
    },
  )

  test("treats disabled_hooks names case-sensitively and clears pending state on cleanup", async () => {
    // given
    let calls = 0
    globalThis.fetch = createFetchMock(async () => {
      calls += 1
      return new Response(null, { status: 302, headers: { Location: "/loop" } })
    })
    const config = unsafeTestValue<OhMyOpenCodeConfig>({ disabled_hooks: ["WEBFETCH-REDIRECT-GUARD"] })
    const { dispatchBefore, dispatchAfter, cleanup, host } = await dispatchWith(config)
    expect(host.registered("execute.before")).toBe(1)
    expect(host.registered("execute.after")).toBe(1)
    await dispatchBefore(beforeEvent("webfetch", { url: "https://example.com/loop" }, "call-cleanup"))

    // when
    await cleanup?.()
    const after = completedAfter({ content: "plain success" }, "call-cleanup")
    await dispatchAfter(after)
    const afterCleanupBefore = beforeEvent("webfetch", { url: "https://example.com/start" }, "call-after")
    const original = afterCleanupBefore.input
    await dispatchBefore(afterCleanupBefore)

    // then
    expect(after.result.content).toBe("plain success")
    expect(afterCleanupBefore.input).toBe(original)
    expect(calls).toBe(11)
    expect(host.registered("execute.before")).toBe(0)
    expect(host.registered("execute.after")).toBe(0)
  })

  test("#when the after hook registration fails #then the before hook is disposed before rethrowing", async () => {
    // given
    const error = new Error("Unable to register after hook")
    const disposed: string[] = []
    const ctx = {
      tool: {
        async hook(name: "execute.before" | "execute.after") {
          if (name === "execute.after") throw error
          return {
            async dispose() {
              disposed.push(name)
            },
          }
        },
      },
    } as unknown as Pick<Plugin.Context, "tool">

    // when
    const registration = registerWebFetchRedirectGuard(ctx, {})

    // then
    await expect(registration).rejects.toBe(error)
    expect(disposed).toEqual(["execute.before"])
  })
})
