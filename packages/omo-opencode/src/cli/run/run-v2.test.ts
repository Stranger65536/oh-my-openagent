import { expect, it } from "bun:test"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../index.ts", import.meta.url))
const sessionId = "ses_fixture"
const sessionRoute = `/api/session/${sessionId}`
const auth = `Basic ${Buffer.from("fixture-user:fixture-password").toString("base64")}`
const oldTranscript = [
  { type: "idle", id: "old-idle", outcome: "succeeded" },
  { type: "assistant", id: "old-assistant", content: [{ type: "text", text: "Old answer" }] },
  { type: "user", id: "old-prompt", text: "Old prompt" },
]

async function dropPromptResponse(origin: URL) {
  const proxy = createServer((incoming, outgoing) => {
    const route = incoming.url ?? "/"
    const upstream = httpRequest(new URL(route, origin), { method: incoming.method, headers: incoming.headers }, (reply) => {
      if (route === `${sessionRoute}/prompt` && reply.statusCode === 200) {
        reply.resume()
        outgoing.destroy()
        return
      }
      outgoing.writeHead(reply.statusCode ?? 502, reply.headers)
      reply.pipe(outgoing)
    })
    upstream.on("error", (error) => outgoing.destroy(error))
    incoming.pipe(upstream)
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  const address = proxy.address()
  if (!address || typeof address === "string") throw new Error("Response dropper did not listen on TCP")
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => {
      proxy.closeAllConnections()
      return new Promise<void>((resolve, reject) => proxy.close((error) => error ? reject(error) : resolve()))
    },
  }
}

async function exerciseRun(
  scenario: "create" | "resume" | "failure" | "interrupt" | "lost-response" | "lost-interrupt" | "delivery-race",
) {
  const home = mkdtempSync(join(tmpdir(), "omo-cli-run-v2-"))
  const calls: { route: string; method: string; body: unknown }[] = []
  const session = { id: sessionId, agent: "build", location: { directory: home } }
  const data = (value: unknown) => Response.json({ data: value })
  let transcriptReads = 0
  let inboxId = ""
  let timeoutDelete = false
  let sendCommand: ((command: "interrupt" | "advance-clock") => Promise<void>) | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname: route, searchParams } = new URL(request.url)
      const method = request.method
      const body: unknown = request.headers.get("content-type")?.includes("application/json") ? await request.json() : null
      calls.push({ route, method, body })
      if (request.headers.get("authorization") !== auth) return new Response(null, { status: 401 })
      if (route === "/api/info") return Response.json({ version: "2.5.1", pid: process.pid, urls: [] })
      if (route === "/api/session" && method === "POST") return data(session)
      if (route === sessionRoute) return data(session)
      if (route === `${sessionRoute}/prompt`) {
        const prompt = body as { text: string; id?: string }
        inboxId = prompt.id ?? "msg_fixture"
        if (scenario === "lost-interrupt") await sendCommand?.("interrupt")
        return data({
          id: inboxId, sessionID: sessionId, type: "user", delivery: "queue", time: { created: 2 },
          payload: { text: prompt.text },
        })
      }
      if (route === `${sessionRoute}/message`) {
        transcriptReads++
        const prompt = { type: "user", id: inboxId, text: "Current prompt" }
        if (scenario === "interrupt" || scenario === "lost-interrupt") {
          if (scenario === "interrupt" && transcriptReads === 1) void sendCommand?.("interrupt")
          return data([prompt, ...oldTranscript])
        }
        if (scenario === "delivery-race" && !timeoutDelete) {
          if (transcriptReads === 1) await sendCommand?.("advance-clock")
          return data(oldTranscript)
        }
        if (scenario === "failure" && transcriptReads === 1) return data(oldTranscript)
        const current = [
          { type: "idle", id: "current-idle", outcome: scenario === "failure" ? "failed" : "succeeded" },
          { type: "assistant", id: "current-assistant", content: [{ type: "text", text: "Current answer" }] },
          prompt,
        ]
        if (scenario === "resume" && !searchParams.has("cursor")) {
          return Response.json({
            data: Array.from({ length: 50 }, (_, index) => ({
              type: "idle", id: `later-${index}`, outcome: "succeeded",
            })),
            cursor: { next: "opaque-next" },
          })
        }
        return data([...current, ...oldTranscript])
      }
      if (route === `${sessionRoute}/message/${inboxId}` && inboxId) {
        return data({ type: "user", id: inboxId, text: "Current prompt", time: { created: 2 } })
      }
      if (route === `${sessionRoute}/inbox/${inboxId}` && method === "DELETE") {
        timeoutDelete = true
        return new Response(null, { status: 204 })
      }
      if (route === `${sessionRoute}/interrupt`) return Response.json({ interrupted: true })
      if (route === `/api/experimental/session/${sessionId}/wait`) return new Response(null, { status: 204 })
      return new Response(null, { status: method === "POST" ? 405 : 404 })
    },
  })

  const proxy = scenario === "lost-response" || scenario === "lost-interrupt"
    ? await dropPromptResponse(server.url)
    : undefined
  const selection = scenario === "create" ? ["--agent", "build", "--model", "openai/gpt-fake"] : ["--session-id", sessionId]
  const args = ["run", "--json", "--attach", proxy?.url ?? server.url.href, "--directory", home, ...selection, "Current prompt"]
  const interactive = scenario === "interrupt" || scenario === "lost-interrupt" || scenario === "delivery-race"
  const commandHandled = Promise.withResolvers<void>()
  const child = Bun.spawn({
    cmd: interactive
      ? [process.execPath, "-e", `
        process.on("message", command => {
          if (command === "advance-clock") {
            const now = Date.now.bind(Date)
            Date.now = () => now() + 31000
          } else process.emit("SIGINT")
          process.send("handled")
        })
        await import(${JSON.stringify(cli)})
      `, ...args]
      : [process.execPath, cli, ...args],
    ipc: interactive ? () => commandHandled.resolve() : undefined,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      XDG_STATE_HOME: home,
      XDG_CACHE_HOME: home,
      TMP: home,
      TEMP: home,
      TMPDIR: home,
      OMO_DISABLE_POSTHOG: "1",
      OPENCODE_SERVER_USERNAME: "fixture-user",
      OPENCODE_SERVER_PASSWORD: "fixture-password",
      NO_COLOR: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  sendCommand = (command) => {
    child.send(command)
    return commandHandled.promise
  }
  const deadline = setTimeout(() => child.kill(), 12_000)
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { exitCode, stdout, stderr, calls, home, transcriptReads }
  } finally {
    clearTimeout(deadline)
    await proxy?.close()
    await server.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}

it("creates a stock V2 session and emits a single result for the accepted prompt", async () => {
  // given/when
  const result = await exerciseRun("create")

  // then
  expect(result.calls).toContainEqual({
    route: "/api/session",
    method: "POST",
    body: {
      title: expect.any(String),
      agent: "build",
      model: { providerID: "openai", id: "gpt-fake" },
      location: { directory: result.home },
      permissions: [{ action: "question", resource: "*", effect: "deny" }],
    },
  })
  expect(result.calls.find(({ route }) => route === `${sessionRoute}/prompt`)?.body)
    .toMatchObject({ text: "Current prompt", delivery: "queue" })
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: true, messageCount: 1, summary: "Current answer" })
}, 15_000)

it("finds the continued prompt on an older transcript page without using later outcomes", async () => {
  // given/when
  const result = await exerciseRun("resume")

  // then
  expect(result.calls).toContainEqual({ route: sessionRoute, method: "GET", body: null })
  expect(result.calls.some(({ route }) => route === "/api/session")).toBe(false)
  expect(result.transcriptReads).toBeGreaterThanOrEqual(2)
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: true, messageCount: 1, summary: "Current answer" })
}, 15_000)

it("ignores previous successful messages and reports a failed current V2 outcome", async () => {
  // given/when
  const result = await exerciseRun("failure")

  // then
  expect(result.transcriptReads).toBeGreaterThanOrEqual(2)
  expect(result.exitCode).toBe(1)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: false, messageCount: 1 })
}, 15_000)

it("interrupts a delivered prompt through the public session endpoint and exits 130", async () => {
  // given/when
  const result = await exerciseRun("interrupt")

  // then
  expect(result.calls.filter(({ route }) => route === `${sessionRoute}/interrupt`)).toEqual([
    { route: `${sessionRoute}/interrupt`, method: "POST", body: null },
  ])
  expect(result.exitCode).toBe(130)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: false })
}, 15_000)

it("recovers a committed prompt by its caller ID after losing the response", async () => {
  // given/when
  const result = await exerciseRun("lost-response")

  // then
  expect(result.calls.filter(({ route }) => route === `${sessionRoute}/prompt`)).toEqual([
    { route: `${sessionRoute}/prompt`, method: "POST", body: { id: expect.stringMatching(/^msg_/), text: "Current prompt", delivery: "queue" } },
  ])
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: true, summary: "Current answer" })
}, 15_000)

it("interrupts the correlated prompt after SIGINT during a lost admission response without sending it again", async () => {
  // given/when
  const result = await exerciseRun("lost-interrupt")

  // then
  expect(result.exitCode).toBe(130)
  expect(result.calls.filter(({ route }) => route === `${sessionRoute}/prompt`)).toHaveLength(1)
  expect(result.calls.filter(({ route }) => route === `${sessionRoute}/interrupt`)).toHaveLength(1)
}, 15_000)

it("observes the turn when inbox deletion races delivery after the deadline", async () => {
  // given/when
  const result = await exerciseRun("delivery-race")

  // then
  expect(result.calls.some(({ method }) => method === "DELETE")).toBe(true)
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: true, summary: "Current answer" })
}, 15_000)
