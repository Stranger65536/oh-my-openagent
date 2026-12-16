import { expect, it } from "bun:test"
import { once } from "node:events"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
  scenario: "create" | "resume" | "failure" | "interrupt" | "lost-response" | "lost-interrupt" | "delivery-race" |
    "lost-delete" | "progress" | "settlement" | "pending-todos" | "read-recovery" | "held-admission" |
    "settlement-interrupt" | "silent-stream" | "late-admission" | "late-admission-503" | "missing-admission" |
    "todo-finished-during-check" | "todo-added-during-check" | "linked-child" | "linked-child-second-scan" | "unrelated-activity",
) {
  const home = mkdtempSync(join(tmpdir(), "omo-cli-run-v2-"))
  const hookReceipt = join(home, "hook.txt")
  const hookScript = join(home, "hook.js")
  const hasTodoRace = scenario === "todo-finished-during-check" || scenario === "todo-added-during-check"
  const hasLateAdmission = scenario === "late-admission" || scenario === "late-admission-503"
  const hasLinkedChild = scenario === "linked-child" || scenario === "linked-child-second-scan"
  const hasChildTree = hasLinkedChild || scenario === "unrelated-activity"
  const childStartWalk = scenario === "linked-child-second-scan" ? 3 : 2
  if (hasChildTree) {
    writeFileSync(hookScript, `require("node:fs").appendFileSync(${JSON.stringify(hookReceipt)}, process.env.EXIT_CODE + "\\n")`)
  }
  const calls: { route: string; method: string; body: unknown }[] = []
  const session = { id: sessionId, agent: "build", location: { directory: home } }
  const data = (value: unknown) => Response.json({ data: value })
  let transcriptReads = 0
  let jobReads = 0
  let inboxReads = 0
  let activeReads = 0
  let inboxId = ""
  let timeoutDelete = false
  let lateAdmissionCommitted = false
  let continuationSettled = false
  let childTreeWalks = 0
  let childStarted = false
  let linkedWaitObserved = false
  let pollsAfterLinkedWait = 0
  let childReleased = false
  let hookBeforeRelease = false
  let stdoutBeforeRelease = ""
  let eventStream: ReadableStreamDefaultController<Uint8Array> | undefined
  const heldAdmission = Promise.withResolvers<void>()
  let interruptDeadline: ReturnType<typeof setTimeout> | undefined
  let killChild: (() => void) | undefined
  let sendCommand: ((command: "interrupt" | "advance-clock") => Promise<void>) | undefined
  const todo = (status: string, toolStatus = "completed") => ({
    type: "tool", name: "todowrite", state: { status: toolStatus, input: { todos: [{ content: "fixture", status }] } },
  })
  const sendEvent = (type: string, data: Record<string, unknown>) => {
    const frame = new TextEncoder().encode(`data: ${JSON.stringify({ type, data })}\r\n\r\n`)
    // Split both the payload and the terminating CRLF across chunks.
    eventStream?.enqueue(frame.slice(0, 12))
    eventStream?.enqueue(frame.slice(12, -1))
    eventStream?.enqueue(frame.slice(-1))
  }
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
      if (route === "/api/event" && (hasLinkedChild || ["progress", "silent-stream"].includes(scenario))) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            eventStream = controller
            if (scenario !== "silent-stream") sendEvent("server.connected", { stream: "fixture" })
          },
        })
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } })
      }
      if (route === "/api/experimental/job") {
        jobReads++
        if (hasLinkedChild && linkedWaitObserved && !childReleased) {
          pollsAfterLinkedWait++
          if (pollsAfterLinkedWait === 2) {
            hookBeforeRelease = existsSync(hookReceipt)
            childReleased = true
          }
        }
        if (scenario === "settlement-interrupt") await sendCommand?.("interrupt")
        if (scenario === "settlement" && jobReads === 1) {
          return data([{ id: "job_child", sessionID: "ses_child", kind: "shell", status: "running" }])
        }
        if (scenario === "settlement" && jobReads === 2 && !searchParams.has("status")) {
          return data([{ id: "job_child", sessionID: "ses_child", kind: "shell", status: "completed" }])
        }
        return data([])
      }
      if (route === `${sessionRoute}/inbox`) {
        inboxReads++
        if (scenario === "settlement" && inboxReads === 1) {
          return data([{ id: "msg_synthetic", sessionID: sessionId, type: "synthetic", delivery: "queue" }])
        }
        return data([])
      }
      if (route === "/api/session/active") {
        activeReads++
        if (hasTodoRace && activeReads === 2) continuationSettled = true
        if (scenario === "unrelated-activity") return data({ [`ses_unrelated_${activeReads}`]: { type: "running" } })
        if (hasLinkedChild) {
          return data({
            ses_unrelated: { type: "running" },
            ...(scenario === "linked-child-second-scan" && jobReads === 2 && activeReads >= 4 &&
              { ses_unrelated_new: { type: "running" } }),
            ...(childStarted && !childReleased && { ses_linked: { type: "running" } }),
          })
        }
        return data(scenario === "settlement" && activeReads === 1 ? { [sessionId]: { type: "running" } } : {})
      }
      if (route === "/api/session" && method === "POST") return data(session)
      if (route === "/api/session" && method === "GET" && hasChildTree) {
        const parentID = searchParams.get("parentID")
        if (parentID === sessionId && !searchParams.has("cursor")) {
          childTreeWalks++
          return Response.json({ data: [{ id: "ses_idle_child", parentID }], cursor: { next: "second-page" } })
        }
        if (parentID === sessionId && searchParams.get("cursor") === "second-page") {
          return Response.json({ data: [{ id: "ses_branch", parentID }], cursor: {} })
        }
        if (hasLinkedChild && parentID === "ses_branch" && childTreeWalks === childStartWalk) childStarted = true
        return Response.json({ data: parentID === "ses_branch" ? [{ id: "ses_linked", parentID }] : [], cursor: {} })
      }
      if (route === sessionRoute) return data(session)
      if (route === `${sessionRoute}/prompt`) {
        const prompt = body as { text: string; id?: string }
        inboxId = prompt.id ?? "msg_fixture"
        if (scenario === "lost-interrupt") await sendCommand?.("interrupt")
        if (hasLateAdmission || scenario === "held-admission" || scenario === "missing-admission") {
          await sendCommand?.("interrupt")
          interruptDeadline = setTimeout(() => killChild?.(), 4_000)
          await heldAdmission.promise
          lateAdmissionCommitted = hasLateAdmission
        }
        if (scenario === "progress" && eventStream) {
          const assistant = { sessionID: sessionId, assistantMessageID: "current-assistant", ordinal: 0 }
          sendEvent("session.text.delta", { ...assistant, delta: "Before delivery" })
          sendEvent("session.inbox.delivered", { sessionID: sessionId, inboxID: inboxId })
          sendEvent("session.text.delta", { ...assistant, sessionID: "ses_foreign", delta: "Outside session" })
          sendEvent("session.text.delta", { ...assistant, delta: "Current ☃" })
          sendEvent("session.execution.failed", { sessionID: sessionId })
          sendEvent("session.inbox.delivered", { sessionID: sessionId, inboxID: "msg_later" })
          sendEvent("session.text.delta", { ...assistant, delta: "Later input" })
          eventStream.close()
        }
        return data({
          id: inboxId, sessionID: sessionId, type: "user", delivery: "queue", time: { created: 2 },
          payload: { text: prompt.text },
        })
      }
      if (route === `${sessionRoute}/message`) {
        transcriptReads++
        const prompt = { type: "user", id: inboxId, text: "Current prompt" }
        if (scenario === "read-recovery" && transcriptReads === 1) return new Response(null, { status: 503 })
        if (hasLateAdmission || ["interrupt", "lost-interrupt", "held-admission"].includes(scenario)) {
          if (scenario === "interrupt" && transcriptReads === 1) void sendCommand?.("interrupt")
          return data([prompt, ...oldTranscript])
        }
        if ((scenario === "delivery-race" || scenario === "lost-delete") && !timeoutDelete) {
          if (transcriptReads === 1) await sendCommand?.("advance-clock")
          return data(oldTranscript)
        }
        if (scenario === "failure" && transcriptReads === 1) return data(oldTranscript)
        const current = [
          { type: "idle", id: "current-idle", outcome: scenario === "failure" ? "failed" : "succeeded" },
          { type: "assistant", id: "current-assistant", content: [
            ...(scenario === "settlement" ? [todo("pending"), todo("cancelled")] : []),
            ...(hasTodoRace ? [todo(scenario === "todo-finished-during-check" ? "pending" : "completed")] : []),
            { type: "text", text: "Current answer" },
          ] },
          prompt,
        ]
        if (scenario === "pending-todos") {
          return data([...current, {
            type: "assistant", id: "previous-todo", content: [todo("completed"), todo("pending"), todo("completed", "error")],
          }, ...oldTranscript])
        }
        if (scenario === "resume" && !searchParams.has("cursor")) {
          return Response.json({
            data: Array.from({ length: 50 }, (_, index) => ({
              type: "idle", id: `later-${index}`, outcome: "succeeded",
            })),
            cursor: { next: "opaque-next" },
          })
        }
        if (hasTodoRace && continuationSettled) {
          current.unshift(
            { type: "idle", id: "continuation-idle", outcome: "succeeded" },
            { type: "assistant", id: "continuation-assistant", content: [
              todo(scenario === "todo-finished-during-check" ? "completed" : "pending"),
            ] },
            { type: "synthetic", id: "continuation-input" },
          )
        }
        if (searchParams.get("limit") === "1") return data(current.slice(0, 1))
        return data([...current, ...oldTranscript])
      }
      if (route === `${sessionRoute}/message/${inboxId}` && inboxId) {
        if (scenario === "missing-admission" || (hasLateAdmission && !lateAdmissionCommitted)) {
          if (hasLateAdmission && timeoutDelete) heldAdmission.resolve()
          return new Response(null, { status: 404 })
        }
        return data({ type: "user", id: inboxId, text: "Current prompt", time: { created: 2 } })
      }
      if (route === `${sessionRoute}/inbox/${inboxId}` && method === "DELETE") {
        const firstDeleteFailed = scenario === "late-admission-503" && !timeoutDelete
        timeoutDelete = true
        return new Response(null, { status: firstDeleteFailed || scenario === "lost-delete" ? 503 : 204 })
      }
      if (route === `${sessionRoute}/interrupt`) {
        heldAdmission.resolve()
        return Response.json({ interrupted: true })
      }
      if (route === `/api/experimental/session/${sessionId}/wait`) return new Response(null, { status: 204 })
      return new Response(null, { status: method === "POST" ? 405 : 404 })
    },
  })

  const proxy = scenario === "lost-response" || scenario === "lost-interrupt"
    ? await dropPromptResponse(server.url)
    : undefined
  const selection = scenario === "create" ? ["--agent", "build", "--model", "openai/gpt-fake"] : ["--session-id", sessionId]
  const args = [
    "run", "--json", "--attach", proxy?.url ?? server.url.href, "--directory", home, ...selection,
    ...(hasLinkedChild || ["progress", "settlement", "silent-stream"].includes(scenario) ? ["--verbose"] : []),
    ...(hasChildTree ? ["--on-complete", `bun "${hookScript}"`] : []),
    "Current prompt",
  ]
  const interactive = hasLateAdmission || ["interrupt", "lost-interrupt", "delivery-race", "lost-delete",
    "held-admission", "settlement-interrupt", "missing-admission"].includes(scenario)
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
  killChild = () => child.kill()
  try {
    let linkedProgress = ""
    const stdoutStream = hasLinkedChild ? child.stdout.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        if (!childReleased) stdoutBeforeRelease += Buffer.from(chunk).toString("utf8")
        controller.enqueue(chunk)
      },
    })) : child.stdout
    const stderrStream = hasLinkedChild ? child.stderr.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        linkedProgress += Buffer.from(chunk).toString("utf8")
        linkedWaitObserved ||= linkedProgress.includes('"type":"waiting","reason":"linked child activity"')
        controller.enqueue(chunk)
      },
    })) : child.stderr
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(stdoutStream).text(),
      new Response(stderrStream).text(),
    ])
    const hookCalls = existsSync(hookReceipt) ? readFileSync(hookReceipt, "utf8").trim().split(/\r?\n/) : []
    return { exitCode, stdout, stderr, calls, home, transcriptReads, activeReads, childStarted, childReleased,
      pollsAfterLinkedWait, stdoutBeforeRelease, hookBeforeRelease, hookCalls }
  } finally {
    clearTimeout(deadline)
    clearTimeout(interruptDeadline)
    heldAdmission.resolve()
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

it("streams correlated V2 progress separately and trusts the reconciled result after stream loss", async () => {
  // given/when
  const result = await exerciseRun("progress")

  // then
  const progress = result.stderr.split(/\r?\n/).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
  expect(progress.filter(({ type }) => type === "text.delta")).toEqual([
    { type: "text.delta", sessionId, messageId: "current-assistant", ordinal: 0, delta: "Current ☃" },
  ])
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: true, summary: "Current answer" })
}, 15_000)

it("waits for public jobs and queued or active continuation after the matched turn ends", async () => {
  // given/when
  const result = await exerciseRun("settlement")

  // then
  const progress = result.stderr.split(/\r?\n/).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
  expect(progress.filter(({ type }) => type === "waiting").map(({ reason }) => reason))
    .toEqual(["background jobs", "queued continuation", "session activity"])
  const firstInboxRead = result.calls.findIndex(({ route }) => route === `${sessionRoute}/inbox`)
  expect(result.calls.slice(0, firstInboxRead).filter(({ route }) => route === "/api/experimental/job")).toHaveLength(3)
  expect(result.calls.filter(({ route }) => route === `${sessionRoute}/prompt`)).toHaveLength(1)
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: true, messageCount: 1 })
}, 15_000)

it("reports the unfinished native todo list on resume even after a failed attempt to update it", async () => {
  // given/when
  const result = await exerciseRun("pending-todos")

  // then
  expect(result.exitCode).toBe(1)
  expect(JSON.parse(result.stdout)).toMatchObject({
    sessionId, success: false, messageCount: 1, summary: expect.stringContaining("1 unfinished OpenCode todo"),
  })
}, 15_000)

it("reconciles after a transient transcript read failure without reposting the prompt", async () => {
  // given/when
  const result = await exerciseRun("read-recovery")

  // then
  expect(result.calls.filter(({ route }) => route === `${sessionRoute}/prompt`)).toHaveLength(1)
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: true, summary: "Current answer" })
}, 15_000)

it("reconciles delivery even when the deadline's inbox deletion returns a transport failure", async () => {
  // given/when
  const result = await exerciseRun("lost-delete")

  // then
  expect(result.calls.filter(({ method }) => method === "DELETE")).toHaveLength(1)
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: true, summary: "Current answer" })
}, 15_000)

it("interrupts the delivered prompt promptly while its admission response is still held", async () => {
  // given/when
  const result = await exerciseRun("held-admission")

  // then
  expect(result.exitCode).toBe(130)
  expect(result.calls.filter(({ route }) => route === `${sessionRoute}/prompt`)).toHaveLength(1)
  expect(result.calls.filter(({ route }) => route === `${sessionRoute}/interrupt`)).toHaveLength(1)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: false })
}, 15_000)

it("gives SIGINT priority over settlement without interrupting another execution after our terminal turn", async () => {
  // given/when
  const result = await exerciseRun("settlement-interrupt")

  // then
  expect(result.exitCode).toBe(130)
  expect(result.calls.some(({ route }) => route === `${sessionRoute}/interrupt`)).toBe(false)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: false, messageCount: 1 })
}, 15_000)

it("falls back to the transcript when the event stream never acknowledges the subscription", async () => {
  // given/when
  const result = await exerciseRun("silent-stream")

  // then
  expect(result.stderr).toContain('"type":"stream.unavailable"')
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: true, summary: "Current answer" })
}, 15_000)

it.each(["late-admission", "late-admission-503"] as const)("interrupts a late prompt after the first DELETE and recheck (%s)", async (scenario) => {
  // given/when
  const result = await exerciseRun(scenario)

  // then
  expect(result.exitCode).toBe(130)
  expect(result.calls.filter(({ route }) => route === `${sessionRoute}/prompt`)).toHaveLength(1)
  const deletion = result.calls.findIndex(({ method }) => method === "DELETE")
  expect(deletion).toBeGreaterThan(0)
  expect(result.calls.findIndex(({ route }) => route === `${sessionRoute}/interrupt`))
    .toBeGreaterThan(deletion)
  expect(result.stderr).not.toContain("OpenCode cancellation could not be confirmed")
}, 15_000)

it("reports unconfirmed cancellation when the prompt remains absent through the interrupt budget", async () => {
  // given/when
  const result = await exerciseRun("missing-admission")

  // then
  expect(result.exitCode).toBe(130)
  expect(result.stderr).toContain("OpenCode cancellation could not be confirmed")
  expect(result.calls.filter(({ route }) => route === `${sessionRoute}/prompt`)).toHaveLength(1)
  expect(result.calls.filter(({ route }) => route.startsWith(`${sessionRoute}/message/`)).length).toBeGreaterThan(2)
  expect(result.calls.some(({ route }) => route === `${sessionRoute}/interrupt`)).toBe(false)
}, 15_000)

it.each([
  ["todo-finished-during-check", 0],
  ["todo-added-during-check", 1],
] as const)("uses the updated todo snapshot after %s", async (scenario, exitCode) => {
  // given/when
  const result = await exerciseRun(scenario)

  // then
  expect(result.exitCode).toBe(exitCode)
  const summary = exitCode === 0 ? "Current answer" : expect.stringContaining("1 unfinished OpenCode todo")
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: exitCode === 0, messageCount: 1, summary })
}, 15_000)

it.each(["linked-child", "linked-child-second-scan"] as const)(
  "withholds success and the completion hook when a grandchild starts during settlement (%s)",
  async (scenario) => {
    // given/when
    const result = await exerciseRun(scenario)

    // then
    expect(result.childStarted).toBe(true)
    expect(result.pollsAfterLinkedWait).toBe(2)
    expect(result.childReleased).toBe(true)
    expect(result.stdoutBeforeRelease).toBe("")
    expect(result.hookBeforeRelease).toBe(false)
    expect(result.hookCalls).toEqual(["0"])
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: true })
  },
  15_000,
)

it("completes once while unrelated active session IDs change on every attachment scan", async () => {
  // given/when
  const result = await exerciseRun("unrelated-activity")

  // then
  expect(result.activeReads).toBeGreaterThanOrEqual(4)
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ sessionId, success: true, summary: "Current answer" })
  expect(result.hookCalls).toEqual(["0"])
}, 15_000)
