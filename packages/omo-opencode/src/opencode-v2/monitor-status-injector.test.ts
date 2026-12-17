import { describe, expect, onTestFinished, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { registerMonitorStatusInjector } from "./monitor-status-injector"
import {
  createMonitorManager as createManager,
  createMonitorRecord as createRecord,
  monitorStatusLines as statusLines,
  createMonitorTestConfig as createConfig,
  createMonitorTestContext as createContext,
} from "./monitor-test-support"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"

function createHost(workspaceID?: string) {
  const hooks = createSessionHookTestHost()
  const hookCalls: string[] = []
  const disposals: string[] = []
  const hook: Plugin.Context["session"]["hook"] = async (name, handler) => {
    hookCalls.push(String(name))
    const registration = await hooks.session.hook(name, handler)
    return {
      async dispose() {
        disposals.push(String(name))
        await registration.dispose()
      },
    }
  }
  const ctx = unsafeTestValue<Pick<Plugin.Context, "session" | "location">>({
    session: { ...hooks.session, hook },
    location: { directory: "/repo", ...(workspaceID ? { workspaceID } : {}) },
  })
  return { ctx, hooks, hookCalls, disposals }
}

describe("OpenCode 2 monitor status injector", () => {
  test("#given running, starting, terminal, and foreign monitors #when context runs #then only owned active monitors are formatted", async () => {
    // given
    const manager = createManager([
      createRecord({
        id: "mon_ab12",
        command: "bun test --watch --raw-secret",
        label: "bun test",
        status: "running",
        matchedLines: 3,
      }),
      createRecord({
        id: "mon_cd34",
        command: "tail -f /tmp/private.log",
        label: "tail -f",
        status: "starting",
        matchedLines: 0,
      }),
      createRecord({
        id: "mon_done",
        command: "ignored raw command",
        label: "ignored label",
        status: "stopped",
        matchedLines: 8,
      }),
      createRecord({
        id: "mon_other",
        command: "foreign raw command",
        label: "foreign label",
        status: "running",
        matchedLines: 1,
        parentSessionId: "ses_other",
      }),
    ])
    const host = createHost()
    const cleanup = await registerMonitorStatusInjector(host.ctx, createConfig(), manager)
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = createContext()

    // when
    await host.hooks.dispatch("context", event)

    // then
    expect(statusLines(event)).toEqual([
      "Active monitors: mon_ab12 (bun test, running, 3 matched), mon_cd34 (tail -f, starting, 0 matched) - call monitor_stop to stop",
    ])
    const line = statusLines(event)[0] ?? ""
    expect(line).not.toContain("mon_done")
    expect(line).not.toContain("ignored label")
    expect(line).not.toContain("mon_other")
    expect(line).not.toContain("--raw-secret")
    expect(line).not.toContain("/tmp/private.log")
    expect(event.messages).toEqual([
      { role: "user", id: "msg_human", content: [{ type: "text", text: "continue the fixture" }] },
    ])
    const foreign = createContext("ses_none")
    await host.hooks.dispatch("context", foreign)
    expect(foreign.system).toEqual([])
  })

  test("#given repeated context passes #when active monitors change then stop or exit #then one injected line updates and is removed without touching human or foreign parts", async () => {
    // given
    const first = createRecord({
      id: "mon_once",
      command: "bun test --watch",
      label: "bun test",
      status: "running",
      matchedLines: 1,
    })
    const second = createRecord({
      id: "mon_two",
      command: "bun test second",
      label: "second watcher",
      status: "running",
      matchedLines: 0,
    })
    const records = [first]
    const host = createHost()
    const cleanup = await registerMonitorStatusInjector(host.ctx, createConfig(), createManager(records))
    onTestFinished(async () => {
      await cleanup?.()
    })
    const foreignPart = { type: "text" as const, text: "Active monitors: foreign text" }
    const event = createContext()
    event.system.push(foreignPart)
    event.messages.push({
      role: "user",
      id: "msg_human_prefix",
      content: [{ type: "text", text: "Active monitors: human text" }],
    })
    const originalMessages = structuredClone(event.messages)
    const injectedLines = () =>
      event.system.flatMap((part) =>
        part !== foreignPart && part.type === "text" && part.text.startsWith("Active monitors:") ? [part.text] : [],
      )

    // when: inject twice on the same request
    await host.hooks.dispatch("context", event)
    await host.hooks.dispatch("context", event)

    // then: one line, human and foreign content untouched
    expect(injectedLines()).toHaveLength(1)
    expect(injectedLines()[0]).toContain("mon_once (bun test, running, 1 matched)")
    expect(event.system[0]).toEqual(foreignPart)
    expect(event.messages).toEqual(originalMessages)

    // when: counters advance and a second monitor joins
    first.counters.matchedLines = 4
    records.push(second)
    await host.hooks.dispatch("context", event)

    // then: existing line updates in place without duplicates
    expect(injectedLines()).toHaveLength(1)
    expect(injectedLines()[0]).toBe(
      "Active monitors: mon_once (bun test, running, 4 matched), mon_two (second watcher, running, 0 matched) - call monitor_stop to stop",
    )
    expect(event.system[0]).toEqual(foreignPart)
    expect(event.messages).toEqual(originalMessages)

    // when: fresh request per turn while monitors are active
    const freshTurn = createContext()
    await host.hooks.dispatch("context", freshTurn)
    expect(statusLines(freshTurn)).toHaveLength(1)
    expect(freshTurn.messages).toEqual([
      { role: "user", id: "msg_human", content: [{ type: "text", text: "continue the fixture" }] },
    ])

    // when: first monitor exits and second stops
    first.status = "exited"
    second.status = "stopped"
    await host.hooks.dispatch("context", event)

    // then: injected line is removed and foreign content stays
    expect(injectedLines()).toEqual([])
    expect(event.system).toEqual([foreignPart])
    expect(event.messages).toEqual(originalMessages)
  })

  test.each([
    { label: "monitor disabled", config: createConfig({ monitor: { enabled: false } }), workspaceID: undefined },
    { label: "disabled hook", config: createConfig({ disabled_hooks: ["monitor-status-injector"] }), workspaceID: undefined },
    { label: "non-local workspace", config: createConfig(), workspaceID: "wrk_fixture" },
  ])("registers nothing when $label", async ({ config, workspaceID }) => {
    // given
    const host = createHost(workspaceID)

    // when
    const cleanup = await registerMonitorStatusInjector(
      host.ctx,
      config,
      createManager([createRecord({ id: "mon_1", command: "echo", label: "one", status: "running", matchedLines: 0 })]),
    )

    // then
    expect(cleanup).toBeUndefined()
    expect(host.hookCalls).toEqual([])
  })

  test("#given setup succeeds #when cleanup runs twice #then the context registration is disposed once and later events are ignored", async () => {
    // given
    const host = createHost()
    const manager = createManager([
      createRecord({ id: "mon_cleanup", command: "echo", label: "cleanup", status: "running", matchedLines: 0 }),
    ])
    const cleanup = await registerMonitorStatusInjector(host.ctx, createConfig(), manager)
    expect(cleanup).toBeFunction()
    const event = createContext()
    await host.hooks.dispatch("context", event)
    expect(statusLines(event)).toHaveLength(1)

    // when
    await cleanup?.()
    await cleanup?.()

    // then
    expect(host.hookCalls).toEqual(["context"])
    expect(host.disposals).toEqual(["context"])
    const after = createContext()
    await host.hooks.dispatch("context", after)
    expect(after.system).toEqual([])
  })

  test("#given manager lookup fails #when context runs #then the request is left unchanged", async () => {
    const host = createHost()
    const cleanup = await registerMonitorStatusInjector(host.ctx, createConfig(), {
      list() {
        throw new Error("manager lookup failed")
      },
    })
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = createContext()
    await host.hooks.dispatch("context", event)
    expect(event.system).toEqual([])
    expect(event.messages).toEqual([
      { role: "user", id: "msg_human", content: [{ type: "text", text: "continue the fixture" }] },
    ])
  })

  test("does not register a context hook when the preview is off", async () => {
    // given
    const hooks = createSessionHookTestHost()
    const hookCalls: string[] = []
    const hook: Plugin.Context["session"]["hook"] = async (name, handler) => {
      hookCalls.push(String(name))
      return hooks.session.hook(name, handler)
    }
    const ctx = unsafeTestValue<Plugin.Context>({
      app: { version: "2.5.1" },
      options: { experimentalV2: false },
      location: { directory: "/repo" },
      session: { ...hooks.session, hook },
    })

    // when
    const cleanup = await opencodeV2Server.setup(ctx)

    // then
    expect(cleanup).toBeUndefined()
    expect(hookCalls).toEqual([])
  })
})
