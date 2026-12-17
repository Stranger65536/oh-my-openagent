import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import type { KeyEvent } from "@opentui/core"
import type { Context, DialogSelectOptions, KeymapCommand, KeymapLayer, Route, SlotClaim, ToastOptions } from "@opencode/plugin/tui/context"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { NATIVE_EDITION_GUIDE_URL, NATIVE_EDITION_INSTALL_COMMAND } from "../cli/native-edition-hint"
import tuiModule from "../tui"
import { isolateAgentDiscoveryEnv } from "./test-agent-env"
import { showOpenCodeV2Notice } from "./tui-entry"

let startupDisabledDirectory = ""
let agentEnv: ReturnType<typeof isolateAgentDiscoveryEnv> | undefined

beforeAll(() => {
  agentEnv = isolateAgentDiscoveryEnv()
  startupDisabledDirectory = mkdtempSync(join(tmpdir(), "omo-v2-tui-startup-disabled-"))
  mkdirSync(join(startupDisabledDirectory, ".omo"), { recursive: true })
  writeFileSync(
    join(startupDisabledDirectory, ".omo", "omo.json"),
    JSON.stringify({
      "[opencode]": { disabled_hooks: ["native-edition-nudge", "legacy-plugin-toast", "auto-update-checker"] },
    }),
  )
})

afterAll(() => {
  if (startupDisabledDirectory) rmSync(startupDisabledDirectory, { recursive: true, force: true })
  agentEnv?.cleanup()
})

type ShownToast = { readonly title: string; readonly message: string; readonly variant: string }

function recordingHost({
  options = { experimentalV2: true },
  directory = startupDisabledDirectory,
  parentID = "ses_parent",
}: { options?: Context["options"]; directory?: string; parentID?: string } = {}) {
  const slots = new Set<SlotClaim>()
  const appRenders = new Set<() => unknown>()
  const listeners = new Map<string, (event: { id: string; data: { sessionID: string } }) => void>()
  const shown: ToastOptions[] = []
  const commands = new Map<string, KeymapCommand>()
  const memory = new Map<string, object>()
  const parent = {
    id: parentID,
    projectID: "project",
    agent: "qa-reviewer",
    model: { providerID: "openai", id: "gpt-reviewer", variant: "high" },
    location: { directory: "/project" },
    time: { created: 1, updated: 2 },
    permissions: [{ action: "edit", resource: "*", effect: "deny" }],
  }
  const side = { ...parent, id: "ses_side", metadata: { omoV2SideParentID: parent.id } }
  const child = { ...parent, id: "ses_child", parentID, title: "Review changes" }
  type SessionRow = typeof parent & Partial<Pick<
    Awaited<ReturnType<Context["client"]["session"]["get"]>>,
    "parentID" | "title" | "metadata" | "time" | "outcome" | "fork"
  >>
  const sessions = new Map<string, SessionRow>([parent, side, child].map((record) => [record.id, record]))
  let route: Route = { type: "home" }
  let mode = "base"
  let pendingKeys: string[] = []
  let panel: ReturnType<Context["ui"]["panel"]["current"]>
  const createInputs: Parameters<Context["client"]["session"]["create"]>[0][] = []
  const prompts: Parameters<Context["client"]["session"]["prompt"]>[0][] = []
  const interruptInputs: Parameters<Context["client"]["session"]["interrupt"]>[0][] = []
  const removeInputs: Parameters<Context["client"]["session"]["remove"]>[0][] = []
  let status: "idle" | "running" = "idle"
  let inbox: unknown[] = []
  let permissions: unknown[] = []
  let forms: unknown[] = []
  const session = {
    get: async ({ sessionID }: { sessionID: string }) => {
      const record = sessions.get(sessionID)
      if (!record) throw new Error("Missing session")
      return record
    },
    list: async ({ parentID }: Parameters<Context["client"]["session"]["list"]>[0]): Promise<{
      data: SessionRow[]; cursor: { next?: string | null }
    }> => ({ data: [parentID === null ? side : child], cursor: {} }),
    active: async (): Promise<Record<string, { type: "running" }>> => ({}),
    create: async (input: (typeof createInputs)[number]) => {
      createInputs.push(input)
      return side
    },
    prompt: async (input: (typeof prompts)[number]) => { prompts.push(input) },
    interrupt: async (input: Parameters<Context["client"]["session"]["interrupt"]>[0]) => {
      interruptInputs.push(input)
      return unsafeTestValue<Awaited<ReturnType<Context["client"]["session"]["interrupt"]>>>({})
    },
    remove: async (input: Parameters<Context["client"]["session"]["remove"]>[0]) => {
      removeInputs.push(input)
      sessions.delete(input.sessionID)
    },
  }
  const choices: Array<DialogSelectOptions<string>> = []
  let cleared = 0
  const dialog = {
    prompt: async () => "dialog question" as string | undefined,
    select: async (options: DialogSelectOptions<string>) => {
      choices.push(options)
      return options.options[0]?.value
    },
    clear: () => {
      cleared += 1
    },
  }
  const router = {
    current: () => route,
    navigate: (destination: Route) => {
      route = destination
      for (const render of appRenders) render()
    },
  }
  const context = {
    options,
    location: { directory },
    app: { version: "2.5.1", channel: "latest" },
    client: { session },
    keymap: {
      layer: (factory: () => KeymapLayer) => {
        const layer = factory()
        for (const command of layer.commands ?? []) {
          if (command.id && (layer.mode === "global" || (layer.mode ?? "base") === mode)) {
            commands.set(command.id, command)
          }
        }
      },
      mode: { current: () => mode },
      pending: () => pendingKeys.map((key) => ({ key })),
    },
    data: {
      on: (type: string, listener: (typeof listeners extends Map<string, infer Fn> ? Fn : never)) => {
        listeners.set(type, listener)
        return () => { listeners.delete(type) }
      },
      session: {
        get: (id: string) => id === side.id ? side : id === parent.id ? parent : undefined,
        status: () => status,
        pending: { list: () => inbox },
        permission: { list: () => permissions },
        form: { list: () => forms },
      },
      job: { list: () => [] },
    },
    storage: {
      memory: <Value extends object>(key: string, { initial }: { initial: Value }) => {
        const state = (memory.get(key) ?? initial) as Value
        memory.set(key, state)
        return [state, (mutate: (draft: Value) => void) => mutate(state)] as const
      },
    },
    ui: {
      dialog,
      router,
      panel: {
        open: (name: string) => {
          if (route.type !== "session") return false
          panel = { name, sessionID: route.sessionID }
          return true
        },
        current: () => panel,
        close: () => { panel = undefined },
      },
      slot: (claim: SlotClaim) => {
        slots.add(claim)
        const render = claim.append === "app" ? claim.render({}) : undefined
        if (typeof render === "function") {
          appRenders.add(render)
          render()
        }
        return () => {
          slots.delete(claim)
          if (typeof render === "function") appRenders.delete(render)
        }
      },
      toast: { show: (options: ToastOptions) => { shown.push(options) } },
    },
  }
  return {
    context: context as unknown as Context, shown, slots, listeners, commands, router, panel: context.ui.panel,
    parent, side, child, sessions, session, dialog, choices, cleared: () => cleared, createInputs, prompts, interruptInputs, removeInputs,
    setMode: (next: string) => { mode = next },
    setPending: (keys: string[]) => { pendingKeys = keys },
    setStatus: (next: "idle" | "running") => { status = next },
    setInbox: (next: unknown[]) => { inbox = next },
    setPermissions: (next: unknown[]) => { permissions = next },
    setForms: (next: unknown[]) => { forms = next },
  }
}

function keyEvent(name: string, eventType: "press" | "repeat" | "release" = "press"): KeyEvent {
  return unsafeTestValue<KeyEvent>({
    name,
    eventType,
    ctrl: name === "_",
    meta: false,
    shift: false,
    option: false,
    sequence: "",
    number: false,
    raw: "",
    source: "raw",
    preventDefault: () => undefined,
    stopPropagation: () => undefined,
  })
}

function ctrlCKeyEvent(): KeyEvent {
  return unsafeTestValue<KeyEvent>({
    name: "c",
    eventType: "press",
    ctrl: true,
    meta: false,
    shift: false,
    option: false,
    sequence: "\u0003",
    number: false,
    raw: "",
    source: "raw",
    preventDefault: () => undefined,
    stopPropagation: () => undefined,
  })
}

async function setupHost(host: ReturnType<typeof recordingHost>) {
  const cleanup = await tuiModule.setup(host.context)
  if (!cleanup) throw new Error("V2 TUI setup did not return a cleanup")
  return cleanup
}

function slashCommand(host: ReturnType<typeof recordingHost>, name: string) {
  const command = [...host.commands.values()].find((candidate) => candidate.slash?.name === name)
  if (!command) throw new Error(`Missing slash command: ${name}`)
  return command
}

function selectValue(host: ReturnType<typeof recordingHost>, value: string | undefined) {
  const select = host.dialog.select
  host.dialog.select = async (options) => {
    await select(options)
    return value
  }
}

function holdSideCreation(host: ReturnType<typeof recordingHost>) {
  const admitted = Promise.withResolvers<void>()
  const created = Promise.withResolvers<typeof host.side>()
  const create = host.session.create
  host.session.create = async (input) => {
    await create(input)
    admitted.resolve()
    return created.promise
  }
  return {
    admitted: (pending: ReturnType<KeymapCommand["run"]>) =>
      Promise.race([admitted.promise, Promise.resolve(pending).then(() => { throw new Error("No side creation") })]),
    finish: () => created.resolve(host.side),
  }
}

function recordingContext(): {
  readonly shown: ShownToast[]
  readonly context: Parameters<typeof showOpenCodeV2Notice>[0]
} {
  const shown: ShownToast[] = []
  return { shown, context: { ui: { toast: { show: (options) => shown.push(options) } } } }
}

describe("OpenCode 2 TUI notice", () => {
  it("shows one warning toast that points to OmO Native", () => {
    // given
    const { shown, context } = recordingContext()

    // when
    showOpenCodeV2Notice(context)

    // then
    expect(shown).toHaveLength(1)
    expect(shown[0]?.variant).toBe("warning")
    expect(shown[0]?.message).toContain(NATIVE_EDITION_INSTALL_COMMAND)
    expect(shown[0]?.message).toContain(NATIVE_EDITION_GUIDE_URL)
  })

  it("keeps the V1 tui entry and adds a V2 setup that shows the notice on every start", async () => {
    // given
    const host = recordingHost()

    // when
    const first = await tuiModule.setup(host.context)
    await first?.()
    const second = await tuiModule.setup(host.context)
    await second?.()

    // then
    expect(tuiModule.id).toBe("oh-my-openagent:tui")
    expect(typeof tuiModule.tui).toBe("function")
    expect(host.shown).toHaveLength(2)
  })

  it.each([{}, { experimentalV2: false }])("leaves only the warning without preview opt-in: %j", async (options) => {
    // given
    const host = recordingHost({ options })

    // when
    const cleanup = await tuiModule.setup(host.context)

    // then
    expect(host.shown.map((toast) => toast.variant)).toEqual(["warning"])
    expect(host.slots.size).toBe(0)
    expect(host.commands.size).toBe(0)
    expect(host.listeners.size).toBe(0)
    await cleanup?.()
  })

  it("honors the project sidebar opt-out while retaining the preview commands and panel", async () => {
    // given
    const directory = mkdtempSync(join(tmpdir(), "omo-v2-tui-sidebar-"))
    try {
      mkdirSync(join(directory, ".omo"))
      writeFileSync(join(directory, ".omo", "omo.json"), JSON.stringify({
        "[opencode]": { tui: { sidebar: { enabled: false } } },
      }))
      const host = recordingHost({ directory })

      // when
      const cleanup = await setupHost(host)

      // then
      expect([...host.slots].map((claim) => claim.append)).not.toContain("sidebar.content")
    expect([...host.slots].map((claim) => claim.append)).toContain("session.panel")
    expect(host.commands.has("omo.side")).toBe(true)
    expect(slashCommand(host, "omo-sides").palette).toBe(true)
      await cleanup()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("adds only scoped slot claims and closes the owned panel on teardown", async () => {
    // given
    const host = recordingHost()
    const cleanup = await setupHost(host)
    const panel = host.commands.get("omo.panel")

    // when
    expect(panel?.enabled).toBeFunction()
    if (typeof panel?.enabled !== "function") throw new Error("Missing session scoped panel")
    expect(panel.enabled()).toBe(false)
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    expect(panel.enabled()).toBe(true)
    await panel.run()
    expect(host.panel.current()?.sessionID).toBe(host.parent.id)
    await panel.run()
    expect(host.panel.current()).toBeUndefined()
    await panel.run()

    // then
    expect([...host.slots].map((claim) => claim.append).sort()).toEqual([
      "app", "home.footer.status", "prompt.footer.status", "session.panel", "sidebar.content",
    ])
    await cleanup()
    expect(host.panel.current()).toBeUndefined()
    expect(host.slots.size).toBe(0)
  })

  it("keeps OmO slash commands reachable during autocomplete without claiming stock /btw", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    host.setMode("autocomplete")

    // when
    const cleanup = await setupHost(host)

    // then
    expect([...host.commands.values()].map((command) => command.slash?.name)).toEqual([
      "omo-panel", "omo-children", "omo-sides", "omo-side", "omo-side-back", "omo-side-close", "native",
    ])
    await cleanup()
  })

  it("toasts only for the current session and deduplicates replay across setup", async () => {
    // given
    const host = recordingHost()
    const type = "session.execution.succeeded"
    const event = { id: "evt_1", data: { sessionID: host.parent.id } }
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    const cleanup = await setupHost(host)
    const emit = host.listeners.get(type)
    if (!emit) throw new Error(`Missing listener: ${type}`)

    // when
    emit({ id: "evt_2", data: { sessionID: host.side.id } })
    emit(event)
    emit(event)
    await cleanup()
    expect(host.listeners.size).toBe(0)
    const reload = await setupHost(host)
    host.listeners.get(type)?.(event)
    await reload()

    // then
    expect(host.shown.filter((toast) => toast.sessionID)).toEqual([
      expect.objectContaining({ variant: "success", sessionID: host.parent.id }),
    ])
  })

  it("queues the raw query in an unlinked side and returns to a parent with a caller-supplied ID", async () => {
    // given
    const host = recordingHost({ parentID: "ses_review_case" })
    const cleanup = await setupHost(host)
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    const btw = slashCommand(host, "omo-side")

    // when
    expect(btw.slash?.arguments).toBe(true)
    await btw.run("question  with two spaces")
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.side.id })
    await btw.run("nested query")
    await slashCommand(host, "omo-side-back").run()

    // then
    expect(host.createInputs).toEqual([expect.objectContaining({
      agent: host.parent.agent, model: host.parent.model, location: host.parent.location,
      metadata: host.side.metadata,
      permissions: [...host.parent.permissions, { action: "subagent", resource: "*", effect: "deny" }],
    })])
    expect(host.createInputs[0]).not.toHaveProperty("parentID")
    expect(host.prompts).toEqual([{ sessionID: host.side.id, text: "question  with two spaces", delivery: "queue" }])
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
    await cleanup()
  })

  it("uses the current parent permissions after the user confirms a held dialog", async () => {
    // given
    const host = recordingHost()
    const cleanup = await setupHost(host)
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    const entered = Promise.withResolvers<void>()
    const confirmed = Promise.withResolvers<string>()
    host.dialog.prompt = () => {
      entered.resolve()
      return confirmed.promise
    }
    const get = host.session.get
    let permissions = [{ action: "edit", resource: "*", effect: "allow" }]
    host.session.get = async (input) => ({ ...await get(input), permissions })

    // when
    const pending = slashCommand(host, "omo-side").run()
    await Promise.race([entered.promise, Promise.resolve(pending).then(() => { throw new Error("No side dialog") })])
    permissions = [{ action: "edit", resource: "*", effect: "deny" }]
    confirmed.resolve("dialog question")
    await pending

    // then
    expect(host.createInputs).toHaveLength(1)
    expect(host.createInputs[0]?.permissions).toContainEqual(permissions[0])
    expect(host.createInputs[0]?.permissions).not.toContainEqual({ ...permissions[0], effect: "allow" })
    expect(host.prompts[0]?.sessionID).toBe(host.side.id)
    await cleanup()
  })

  it("rejects duplicate launches and does not queue after navigating A to B to A", async () => {
    // given
    const host = recordingHost()
    const cleanup = await setupHost(host)
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    const creation = holdSideCreation(host)
    const btw = slashCommand(host, "omo-side")

    // when
    const pending = btw.run()
    await creation.admitted(pending)
    await btw.run("second launch")
    host.router.navigate({ type: "session", sessionID: "ses_other" })
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    creation.finish()
    await pending

    // then
    expect(host.createInputs).toHaveLength(1)
    expect(host.prompts).toEqual([])
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
    await cleanup()
  })

  it.each(["agent", "model", "provider", "variant"])(
    "does not queue when the parent's saved %s changes during side creation",
    async (changed) => {
      // given
      const host = recordingHost()
      const cleanup = await setupHost(host)
      host.router.navigate({ type: "session", sessionID: host.parent.id })
      const creation = holdSideCreation(host)
      const get = host.session.get
      let parent = host.parent
      host.session.get = (input) => input.sessionID === parent.id
        ? Promise.resolve({ ...parent, model: { ...parent.model } })
        : get(input)

      // when
      const pending = slashCommand(host, "omo-side").run("question")
      await creation.admitted(pending)
      parent = {
        ...parent,
        agent: changed === "agent" ? "qa-read-only" : parent.agent,
        model: {
          id: changed === "model" ? "gpt-alt" : parent.model.id,
          providerID: changed === "provider" ? "another-provider" : parent.model.providerID,
          variant: changed === "variant" ? "low" : parent.model.variant,
        },
      }
      creation.finish()
      await pending

      // then
      expect(host.createInputs).toHaveLength(1)
      expect(host.prompts).toEqual([])
      expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
      await cleanup()
    },
  )

  it("does not navigate back when a pending return spans A to B to A", async () => {
    // given
    const host = recordingHost()
    const cleanup = await setupHost(host)
    host.router.navigate({ type: "session", sessionID: host.side.id })
    const requested = Promise.withResolvers<void>()
    const loaded = Promise.withResolvers<typeof host.parent>()
    const get = host.session.get
    host.session.get = async (input) => {
      if (input.sessionID !== host.parent.id) return get(input)
      requested.resolve()
      return loaded.promise
    }

    // when
    const pending = slashCommand(host, "omo-side-back").run()
    await Promise.race([requested.promise, Promise.resolve(pending).then(() => { throw new Error("No parent read") })])
    host.router.navigate({ type: "session", sessionID: "ses_other" })
    host.router.navigate({ type: "session", sessionID: host.side.id })
    loaded.resolve(host.parent)
    await pending

    // then
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.side.id })
    await cleanup()
  })

  it("rejects an invalid original ID before creating any side session", async () => {
    // given
    const host = recordingHost({ parentID: "invalid_parent" })
    const cleanup = await setupHost(host)
    host.router.navigate({ type: "session", sessionID: host.parent.id })

    // when
    await slashCommand(host, "omo-side").run("question")

    // then
    expect(host.createInputs).toEqual([])
    expect(host.prompts).toEqual([])
    await cleanup()
  })
})

describe("OpenCode 2 native child picker", () => {
  it.each(["ses_child", "ses_done"])("opens the selected child %s from fresh paged results on attach", async (selected) => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    const done = { ...host.child, id: "ses_done", title: "Completed review", outcome: "succeeded" as const }
    host.sessions.set(done.id, done)
    host.session.active = async () => ({ [host.child.id]: { type: "running" } })
    host.session.list = async ({ parentID, cursor }) => {
      if (parentID !== host.parent.id) throw new Error("Expected direct child query")
      return cursor === "page-2" ? { data: [done, host.child], cursor: {} } : {
        data: [
          host.child,
          { ...host.child, id: "ses_grandchild", parentID: host.child.id },
          { ...host.child, id: "ses_foreign", location: { directory: "/other" } },
          { ...host.child, id: "ses_other_project", projectID: "other" },
        ],
        cursor: { next: "page-2" },
      }
    }
    const select = host.dialog.select
    host.dialog.select = async (options) => { await select(options); return selected }
    const cleanup = await setupHost(host)

    // when
    await slashCommand(host, "omo-children").run()

    // then
    expect(host.choices[0]?.options).toEqual([
      expect.objectContaining({ value: host.child.id, title: host.child.title, description: "Running" }),
      expect.objectContaining({ value: done.id, title: done.title, description: "Succeeded" }),
    ])
    expect(host.router.current()).toEqual({ type: "session", sessionID: selected })
    expect(host.createInputs).toEqual([])
    expect(host.prompts).toEqual([])
    await cleanup()
  })

  it.each(["unlisted", "deleted", "relation", "project", "directory", "moved family", "wrong id"])(
    "keeps the parent open when the selection becomes %s",
    async (change) => {
      // given
      const host = recordingHost()
      host.router.navigate({ type: "session", sessionID: host.parent.id })
      const select = host.dialog.select
      host.dialog.select = async (options) => {
        const selected = await select(options)
        const child = host.child
        switch (change) {
          case "unlisted": return host.side.id
          case "deleted": host.sessions.delete(child.id); break
          case "relation": host.sessions.set(child.id, { ...child, parentID: "ses_other" }); break
          case "project": host.sessions.set(child.id, { ...child, projectID: "other" }); break
          case "directory": host.sessions.set(child.id, { ...child, location: { directory: "/other" } }); break
          case "moved family": {
            const location = { directory: "/other" }
            host.sessions.set(host.parent.id, { ...host.parent, location })
            host.sessions.set(child.id, { ...child, location })
            break
          }
          case "wrong id": host.sessions.set(child.id, { ...child, id: "ses_wrong" }); break
        }
        return selected
      }
      const cleanup = await setupHost(host)

      // when
      await slashCommand(host, "omo-children").run()

      // then
      expect(host.choices).toHaveLength(1)
      expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
      expect(host.shown.slice(1).map((toast) => toast.variant)).toEqual(["warning"])
      await cleanup()
    },
  )

  it.each(["page", "readback", "reload", "native modal"])("ignores stale %s work after the route or UI changes", async (phase) => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    const cleanup = await setupHost(host)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const hold = async () => { entered.resolve(); await resume.promise }
    if (phase === "page" || phase === "native modal") {
      const list = host.session.list
      host.session.list = async (input) => { await hold(); return list(input) }
    } else if (phase === "readback") {
      const get = host.session.get
      host.session.get = async (input) => {
        if (input.sessionID === host.child.id) await hold()
        return get(input)
      }
    } else {
      const select = host.dialog.select
      host.dialog.select = async (options) => { await hold(); return select(options) }
    }

    // when
    const pending = slashCommand(host, "omo-children").run()
    await Promise.race([entered.promise, Promise.resolve(pending).then(() => { throw new Error("Picker did not reach " + phase) })])
    if (phase === "reload") {
      await cleanup()
    } else if (phase === "native modal") {
      host.setMode("modal")
    } else {
      host.router.navigate({ type: "session", sessionID: "ses_other" })
      host.router.navigate({ type: "session", sessionID: host.parent.id })
    }
    resume.resolve()
    await pending

    // then
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
    expect(host.choices).toHaveLength(phase === "page" || phase === "native modal" ? 0 : 1)
    expect(host.shown).toHaveLength(1)
    if (phase === "reload") {
      const reloaded = await setupHost(host)
      await slashCommand(host, "omo-children").run()
      expect(host.router.current()).toEqual({ type: "session", sessionID: host.child.id })
      await reloaded()
    } else {
      await cleanup()
    }
  })

  it.each(["empty", "broken cursor"])("does not show a selector for an %s listing", async (scenario) => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    let pages = 0
    host.session.list = async () => {
      if (++pages > 2) throw new Error("The picker followed a cursor cycle")
      return scenario === "empty"
        ? { data: [], cursor: {} }
        : { data: [host.child], cursor: { next: "repeated" } }
    }
    const cleanup = await setupHost(host)

    // when
    await slashCommand(host, "omo-children").run()

    // then
    expect(pages).toBe(scenario === "empty" ? 1 : 2)
    expect(host.choices).toEqual([])
    expect(host.shown.slice(1).map((toast) => toast.variant)).toEqual([scenario === "empty" ? "info" : "warning"])
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
    await cleanup()
  })

  it("admits a picker on a new route while the old listing is pending", async () => {
    // given
    const host = recordingHost()
    const otherParent = { ...host.parent, id: "ses_other_parent" }
    const otherChild = { ...host.child, id: "ses_other_child", parentID: otherParent.id }
    host.sessions.set(otherParent.id, otherParent)
    host.sessions.set(otherChild.id, otherChild)
    const firstListed = Promise.withResolvers<void>()
    const secondListed = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()
    const releaseSecond = Promise.withResolvers<void>()
    let secondListings = 0
    host.session.list = async ({ parentID }) => {
      if (parentID === host.parent.id) {
        firstListed.resolve()
        await releaseFirst.promise
        return { data: [host.child], cursor: {} }
      }
      if (++secondListings === 1) {
        secondListed.resolve()
        await releaseSecond.promise
      }
      return { data: [otherChild], cursor: {} }
    }
    const cleanup = await setupHost(host)
    const children = slashCommand(host, "omo-children")
    host.router.navigate({ type: "session", sessionID: host.parent.id })

    try {
      // when
      const first = children.run()
      await Promise.race([firstListed.promise, Promise.resolve(first).then(() => { throw new Error("No listing for A") })])
      host.router.navigate({ type: "session", sessionID: otherParent.id })
      const second = children.run()
      await Promise.race([secondListed.promise, Promise.resolve(second).then(() => { throw new Error("No listing for B while A is pending") })])
      releaseFirst.resolve()
      await first
      await children.run()

      // then
      expect(host.choices).toEqual([])
      releaseSecond.resolve()
      await second
      expect(host.choices.map(({ options }) => options.map(({ value }) => value))).toEqual([[otherChild.id]])
      expect(host.router.current()).toEqual({ type: "session", sessionID: otherChild.id })
    } finally {
      releaseFirst.resolve()
      releaseSecond.resolve()
      await cleanup()
    }
  })
})

describe("OpenCode 2 retained side chooser", () => {
  it("offers unique retained sides in creation order and opens the selected side without a write", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    const oldest = { ...host.side, id: "ses_oldest", title: " \n ", time: { created: 0, updated: 5 } }
    const earlierID = { ...host.side, id: "ses_earlier_id", title: "  Follow-up \n note ", outcome: "succeeded" as const }
    host.sessions.set(earlierID.id, earlierID)
    host.session.active = async () => ({ [host.side.id]: { type: "running" } })
    host.session.list = async ({ parentID, directory, archived, cursor }) => {
      expect({ parentID, directory, archived }).toEqual({ parentID: null, directory: "/project", archived: false })
      return cursor === "next" ? { data: [oldest, earlierID, host.side], cursor: { next: null } } : {
        data: [
          host.side,
          host.child,
          host.parent,
          { ...host.side, id: "ses_linked", parentID: host.parent.id },
          { ...host.side, id: "ses_wrong_parent", metadata: { omoV2SideParentID: "ses_other" } },
          { ...host.side, id: "ses_invalid_marker", metadata: { omoV2SideParentID: { id: host.parent.id } } },
          { ...host.side, id: "wrong_id" },
          { ...host.side, id: "ses_wrong_directory", location: { directory: "/other" } },
          { ...host.side, id: "ses_wrong_project", projectID: "other" },
          { ...host.side, id: "ses_archived", time: { ...host.side.time, archived: 3 } },
          { ...host.side, id: "ses_fork", fork: {
            sessionID: host.side.id, boundary: { type: "through", messageID: "msg_fork" },
          } },
        ],
        cursor: { next: "next" },
      }
    }
    const select = host.dialog.select
    host.dialog.select = async (options) => { await select(options); return `session:${earlierID.id}` }
    const cleanup = await setupHost(host)

    // when
    await slashCommand(host, "omo-sides").run()

    // then
    expect(host.choices[0]?.current).toBe(`session:${host.parent.id}`)
    expect(host.choices[0]?.options).toEqual([
      {
        value: `session:${host.parent.id}`,
        title: "Main · Untitled conversation",
        description: host.parent.id,
        category: "Main conversation",
      },
      {
        value: "session:ses_oldest",
        title: "OmO side #1 · Untitled side",
        description: "Idle · ses_oldest",
        category: "Retained OmO side sessions",
      },
      {
        value: "session:ses_earlier_id",
        title: "OmO side #2 · Follow-up note",
        description: "Succeeded · ses_earlier_id",
        category: "Retained OmO side sessions",
      },
      {
        value: "session:ses_side",
        title: "OmO side #3 · Untitled side",
        description: "Running · ses_side",
        category: "Retained OmO side sessions",
      },
      {
        value: `new:${host.parent.id}`,
        title: "New OmO side",
        description: "Start another retained side conversation",
        category: "Actions",
      },
    ])
    expect(host.router.current()).toEqual({ type: "session", sessionID: earlierID.id })
    expect(host.createInputs).toEqual([])
    expect(host.prompts).toEqual([])
    await cleanup()
  })

  it.each(["unlisted", "missing", "marker", "linked", "archived", "directory", "project", "moved pair", "wrong id", "parent became side"])(
    "refuses a selection on readback when %s",
    async (change) => {
      // given
      const host = recordingHost()
      host.router.navigate({ type: "session", sessionID: host.parent.id })
      const select = host.dialog.select
      host.dialog.select = async (options) => {
        await select(options)
        const side = host.side
        switch (change) {
          case "unlisted": return `session:${host.child.id}`
          case "missing": host.sessions.delete(side.id); break
          case "marker": host.sessions.set(side.id, { ...side, metadata: { omoV2SideParentID: "ses_other" } }); break
          case "linked": host.sessions.set(side.id, { ...side, parentID: host.parent.id }); break
          case "archived": host.sessions.set(side.id, { ...side, time: { ...side.time, archived: 3 } }); break
          case "directory": host.sessions.set(side.id, { ...side, location: { directory: "/elsewhere" } }); break
          case "project": host.sessions.set(side.id, { ...side, projectID: "other" }); break
          case "moved pair": {
            const location = { directory: "/elsewhere" }
            host.sessions.set(host.parent.id, { ...host.parent, location })
            host.sessions.set(side.id, { ...side, location })
            break
          }
          case "wrong id": host.sessions.set(side.id, { ...side, id: "ses_wrong" }); break
          case "parent became side": host.sessions.set(host.parent.id, {
            ...host.parent, metadata: { omoV2SideParentID: "ses_other" },
          }); break
        }
        return `session:${side.id}`
      }
      const cleanup = await setupHost(host)

      // when
      await slashCommand(host, "omo-sides").run()

      // then
      expect(host.choices).toHaveLength(1)
      expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
      expect(host.shown.slice(1).map((toast) => toast.variant)).toEqual(["warning"])
      await cleanup()
    },
  )

  it.each(["an empty list", "a repeated cursor"])(
    "keeps the current route for a chooser with %s",
    async (scenario) => {
      // given
      const host = recordingHost()
      host.router.navigate({ type: "session", sessionID: host.parent.id })
      let pages = 0
      host.session.list = async () => {
        if (++pages > 2) throw new Error("Followed a repeated cursor")
        if (scenario === "an empty list") return { data: [], cursor: {} }
        return { data: [host.side], cursor: { next: scenario === "a repeated cursor" ? "repeated" : null } }
      }
      host.dialog.select = async (options) => { host.choices.push(options); return undefined }
      const cleanup = await setupHost(host)

      // when
      await slashCommand(host, "omo-sides").run()

      // then
      expect(pages).toBe(scenario === "a repeated cursor" ? 2 : 1)
      if (scenario === "an empty list") {
        expect(host.choices).toHaveLength(1)
        expect(host.choices[0]?.options).toEqual([
          expect.objectContaining({ value: `session:${host.parent.id}`, title: "Main · Untitled conversation" }),
          expect.objectContaining({ value: "empty", disabled: true }),
          expect.objectContaining({ value: `new:${host.parent.id}`, title: "New OmO side" }),
        ])
        expect(host.shown).toHaveLength(1)
      } else {
        expect(host.choices).toEqual([])
        expect(host.shown.slice(1).map((toast) => toast.variant)).toEqual(["warning"])
      }
      expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
      await cleanup()
    },
  )

  it("opens the picker from a retained side with Main, the current side selected, and New side", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.side.id })
    selectValue(host, undefined)
    const cleanup = await setupHost(host)

    // when
    await slashCommand(host, "omo-sides").run()

    // then
    expect(host.choices).toHaveLength(1)
    expect(host.choices[0]?.current).toBe(`session:${host.side.id}`)
    expect(host.choices[0]?.options.map((option) => option.value)).toEqual([
      `session:${host.parent.id}`,
      `session:${host.side.id}`,
      `new:${host.parent.id}`,
    ])
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.side.id })
    await cleanup()
  })

  it.each(["rejects", "stalls"])("opens the chooser and allows a retry when the status lookup %s", async (scenario) => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    const active = host.session.active
    const held = Promise.withResolvers<Awaited<ReturnType<typeof active>>>()
    host.session.active = async () => {
      if (scenario === "stalls") return held.promise
      throw new Error("Status unavailable")
    }
    const select = host.dialog.select
    host.dialog.select = async (options) => { host.choices.push(options); return undefined }
    const cleanup = await setupHost(host)
    const choose = slashCommand(host, "omo-sides")
    const deadline = AbortSignal.timeout(3000)
    const watchdog = new Promise<never>((_, reject) => {
      deadline.addEventListener("abort", () => reject(new Error("Chooser did not open while status was pending")), { once: true })
    })

    // when
    const first = choose.run()
    try {
      await Promise.race([first, watchdog])
      const sideOption = host.choices[0]?.options.find((option) => option.value === `session:${host.side.id}`)
      expect(sideOption?.description).toBe("Status unavailable · ses_side")
      host.session.active = active
      host.dialog.select = async (options) => { await select(options); return `session:${host.side.id}` }
      await choose.run()

      // then
      expect(host.router.current()).toEqual({ type: "session", sessionID: host.side.id })
    } finally {
      held.resolve({})
      await first
      await cleanup()
    }
  })

  it.each(["omo-sides", "omo-children"])("ignores the older %s load while the newer choice is validated", async (olderCommand) => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    const olderSide = olderCommand === "omo-sides"
    const newerCommand = olderSide ? "omo-children" : "omo-sides"
    const olderValue = olderSide ? `session:${host.side.id}` : host.child.id
    const newerID = olderSide ? host.child.id : host.side.id
    const listing = Promise.withResolvers<void>()
    const releaseList = Promise.withResolvers<void>()
    const reading = Promise.withResolvers<void>()
    const releaseRead = Promise.withResolvers<void>()
    const obsoleteDialog = Promise.withResolvers<void>()
    const dismissObsoleteDialog = Promise.withResolvers<undefined>()
    const list = host.session.list
    host.session.list = async (input) => {
      if ((input.parentID === null) === olderSide) {
        listing.resolve()
        await releaseList.promise
      }
      return list(input)
    }
    const get = host.session.get
    host.session.get = async (input) => {
      if (input.sessionID === newerID) {
        reading.resolve()
        await releaseRead.promise
      }
      return get(input)
    }
    const select = host.dialog.select
    host.dialog.select = async (options) => {
      const selected = await select(options)
      const chosen = options.title === "OmO side sessions" ? `session:${host.side.id}` : selected
      if (chosen !== olderValue) return chosen
      host.setMode("modal")
      obsoleteDialog.resolve()
      return dismissObsoleteDialog.promise
    }
    const cleanup = await setupHost(host)

    // when
    const older = slashCommand(host, olderCommand).run()
    try {
      await Promise.race([listing.promise, Promise.resolve(older).then(() => { throw new Error("No older listing") })])
      const newer = slashCommand(host, newerCommand).run()
      await Promise.race([reading.promise, Promise.resolve(newer).then(() => { throw new Error("No newer readback") })])
      releaseList.resolve()
      await Promise.race([older, obsoleteDialog.promise])
      releaseRead.resolve()
      await newer

      // then
      expect(host.router.current()).toEqual({ type: "session", sessionID: newerID })
      expect(host.choices).toHaveLength(1)
      const newerValue = olderSide ? host.child.id : `session:${host.side.id}`
      expect(host.choices[0]?.options.some((option) => option.value === newerValue)).toBe(true)
    } finally {
      releaseList.resolve()
      releaseRead.resolve()
      dismissObsoleteDialog.resolve(undefined)
      await older
      await cleanup()
    }
  })

  it.each(["route while listing", "route on readback", "reload", "native modal while listing", "native modal on readback"])(
    "drops pending chooser work after %s",
    async (phase) => {
      // given
      const host = recordingHost()
      host.router.navigate({ type: "session", sessionID: host.parent.id })
      const cleanup = await setupHost(host)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const hold = async () => { entered.resolve(); await release.promise }
      if (phase.endsWith("while listing")) {
        const list = host.session.list
        host.session.list = async (input) => { await hold(); return list(input) }
      } else if (phase.endsWith("on readback")) {
        const get = host.session.get
        host.session.get = async (input) => {
          if (input.sessionID === host.side.id) await hold()
          return get(input)
        }
        const select = host.dialog.select
        host.dialog.select = async (options) => {
          await select(options)
          return `session:${host.side.id}`
        }
      } else {
        const select = host.dialog.select
        host.dialog.select = async (options) => { await hold(); return select(options) }
      }

      // when
      const pending = slashCommand(host, "omo-sides").run()
      await Promise.race([entered.promise, Promise.resolve(pending).then(() => { throw new Error(`No chooser ${phase}`) })])
      if (phase === "reload") {
        await cleanup()
      } else if (phase.startsWith("native modal")) {
        host.setMode("modal")
      } else {
        host.router.navigate({ type: "session", sessionID: "ses_other" })
        host.router.navigate({ type: "session", sessionID: host.parent.id })
      }
      release.resolve()
      await pending

      // then
      expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
      expect(host.choices).toHaveLength(phase.endsWith("while listing") ? 0 : 1)
      expect(host.shown).toHaveLength(1)
      await cleanup()
    },
  )

  it("allows a new route's chooser while preserving its lock when an older list finishes", async () => {
    // given
    const host = recordingHost()
    const nextParent = { ...host.parent, id: "ses_next_parent" }
    const nextSide = { ...host.side, id: "ses_next_side", metadata: { omoV2SideParentID: nextParent.id } }
    host.sessions.set(nextParent.id, nextParent)
    host.sessions.set(nextSide.id, nextSide)
    const firstListed = Promise.withResolvers<void>()
    const secondListed = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()
    const releaseSecond = Promise.withResolvers<void>()
    let listings = 0
    host.session.list = async () => {
      if (++listings === 1) {
        firstListed.resolve()
        await releaseFirst.promise
      } else if (listings === 2) {
        secondListed.resolve()
        await releaseSecond.promise
      }
      return { data: [host.side, nextSide], cursor: {} }
    }
    const cleanup = await setupHost(host)
    const chooser = slashCommand(host, "omo-sides")
    selectValue(host, `session:${nextSide.id}`)
    host.router.navigate({ type: "session", sessionID: host.parent.id })

    try {
      // when
      const first = chooser.run()
      await Promise.race([firstListed.promise, Promise.resolve(first).then(() => { throw new Error("No first listing") })])
      host.router.navigate({ type: "session", sessionID: nextParent.id })
      const second = chooser.run()
      await Promise.race([secondListed.promise, Promise.resolve(second).then(() => { throw new Error("No second listing") })])
      releaseFirst.resolve()
      await first
      await chooser.run()

      // then
      expect(host.choices).toEqual([])
      releaseSecond.resolve()
      await second
      expect(host.choices.map(({ options }) => options.map(({ value }) => value))).toEqual([[
        `session:${nextParent.id}`, `session:${nextSide.id}`, `new:${nextParent.id}`,
      ]])
      expect(host.router.current()).toEqual({ type: "session", sessionID: nextSide.id })
    } finally {
      releaseFirst.resolve()
      releaseSecond.resolve()
      await cleanup()
    }
  })

  it("opens the picker from a retained side and returns to Main when selected", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.side.id })
    selectValue(host, `session:${host.parent.id}`)
    const cleanup = await setupHost(host)

    // when
    await slashCommand(host, "omo-sides").run()

    // then
    expect(host.choices).toHaveLength(1)
    expect(host.choices[0]?.current).toBe(`session:${host.side.id}`)
    expect(host.choices[0]?.options.map((option) => option.value)).toEqual([
      `session:${host.parent.id}`,
      `session:${host.side.id}`,
      `new:${host.parent.id}`,
    ])
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
    await cleanup()
  })

  it("creates a new side from the picker New side option under the validated parent", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    selectValue(host, `new:${host.parent.id}`)
    host.dialog.prompt = async () => "picker question"
    const cleanup = await setupHost(host)

    // when
    await slashCommand(host, "omo-sides").run()

    // then
    expect(host.createInputs).toEqual([expect.objectContaining({
      metadata: host.side.metadata,
      location: host.parent.location,
    })])
    expect(host.prompts).toEqual([{ sessionID: host.side.id, text: "picker question", delivery: "queue" }])
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.side.id })
    await cleanup()
  })

  it("shares the side creation lock between /omo-side and the picker New side option", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    const cleanup = await setupHost(host)
    const creation = holdSideCreation(host)
    const pendingSide = slashCommand(host, "omo-side").run("first question")
    await creation.admitted(pendingSide)
    selectValue(host, `new:${host.parent.id}`)

    // when
    await slashCommand(host, "omo-sides").run()
    creation.finish()
    await pendingSide

    // then
    expect(host.createInputs).toHaveLength(1)
    expect(host.prompts).toEqual([{ sessionID: host.side.id, text: "first question", delivery: "queue" }])
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.side.id })
    await cleanup()
  })
})

describe("OpenCode 2 TUI side shortcuts", () => {
  function sideShortcuts(host: ReturnType<typeof recordingHost>) {
    const picker = host.commands.get("omo.sides")
    const escape = host.commands.get("omo.side.escape")
    if (!picker || !escape) throw new Error("Missing side shortcut commands")
    return { picker, escape }
  }

  it("binds the Ctrl slash aliases to the retained side picker and Escape to side return", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.parent.id })

    // when
    const cleanup = await setupHost(host)
    const { picker, escape } = sideShortcuts(host)

    // then
    expect(picker.bind).toBe("ctrl+/,ctrl+_,ctrl+7")
    expect(picker.slash).toEqual({ name: "omo-sides" })
    expect(escape.bind).toBe("escape")
    expect(escape.palette).toBeUndefined()
    expect(escape.slash).toBeUndefined()
    await cleanup()
  })

  it("opens the retained side picker from a Ctrl slash key event only in base mode", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.parent.id })
    selectValue(host, `session:${host.side.id}`)
    const cleanup = await setupHost(host)
    const { picker } = sideShortcuts(host)

    // when
    host.setMode("modal")
    expect(picker.run(undefined, keyEvent("_"))).toBe(false)
    host.setMode("autocomplete")
    expect(picker.run(undefined, keyEvent("_"))).toBe(false)
    host.setMode("base")
    await picker.run(undefined, keyEvent("_"))

    // then
    expect(host.choices).toHaveLength(1)
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.side.id })
    await cleanup()
  })

  it("returns from an idle side to its parent on the second Escape", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.side.id })
    const cleanup = await setupHost(host)
    const { escape } = sideShortcuts(host)

    // when
    expect(escape.run(undefined, keyEvent("escape"))).toBe(false)
    await escape.run(undefined, keyEvent("escape"))

    // then
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
    await cleanup()
  })

  it("yields dialog Escape and resets the pair while modal", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.side.id })
    const cleanup = await setupHost(host)
    const { escape } = sideShortcuts(host)

    // when
    expect(escape.run(undefined, keyEvent("escape"))).toBe(false)
    host.setMode("modal")
    expect(escape.run(undefined, keyEvent("escape"))).toBe(false)
    host.setMode("base")
    expect(escape.run(undefined, keyEvent("escape"))).toBe(false)

    // then
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.side.id })
    await cleanup()
  })

  it("resets the Escape pair when the side picker opens and while keys are pending", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.side.id })
    selectValue(host, undefined)
    const cleanup = await setupHost(host)
    const { picker, escape } = sideShortcuts(host)

    // when
    expect(escape.run(undefined, keyEvent("escape"))).toBe(false)
    await picker.run(undefined, keyEvent("_"))
    expect(escape.run(undefined, keyEvent("escape"))).toBe(false)
    host.setPending(["ctrl+x"])
    expect(escape.run(undefined, keyEvent("escape"))).toBe(false)
    host.setPending([])
    expect(escape.run(undefined, keyEvent("escape"))).toBe(false)

    // then
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.side.id })
    await cleanup()
  })
})

describe("OpenCode 2 TUI native command", () => {
  it("registers /native and its alias in the preview even when the nudge hook is disabled", async () => {
    // given
    const host = recordingHost()
    const cleanup = await setupHost(host)

    // when
    const command = slashCommand(host, "native")

    // then
    expect(command.id).toBe("omo.native.nudge")
    expect(command.palette).toBe(true)
    expect(command.bind).toBe(false)
    expect(command.slash).toEqual({ name: "native", aliases: ["omo-native"] })
    expect([...host.commands.values()].find((candidate) => candidate.slash?.aliases?.includes("omo-native"))).toBe(command)
    expect(typeof command.enabled === "function" && command.enabled()).toBe(true)
    await cleanup()
  })

  it("opens the four V1 actions from the home route and toasts the install handoff", async () => {
    // given
    const host = recordingHost()
    const cleanup = await setupHost(host)

    // when
    await slashCommand(host, "native").run()

    // then
    expect(host.router.current()).toEqual({ type: "home" })
    expect(host.choices).toHaveLength(1)
    expect(host.choices[0]?.options.map((option) => option.value)).toEqual(["install", "guide", "later", "never"])
    expect(host.cleared()).toBe(1)
    expect(host.shown.slice(1)).toEqual([
      expect.objectContaining({ message: expect.stringContaining(NATIVE_EDITION_INSTALL_COMMAND) }),
    ])
    await cleanup()
  })

  it("drops a pending dialog selection after cleanup without toasting or clearing", async () => {
    // given
    const host = recordingHost()
    const cleanup = await setupHost(host)
    const pending = Promise.withResolvers<string | undefined>()
    const select = host.dialog.select
    host.dialog.select = (options) => {
      void select(options)
      return pending.promise
    }
    const run = slashCommand(host, "native").run()

    // when
    await cleanup()
    pending.resolve("install")
    await run

    // then
    expect(host.choices).toHaveLength(1)
    expect(host.cleared()).toBe(0)
    expect(host.shown).toHaveLength(1)
  })
})

describe("OpenCode 2 TUI side close", () => {
  it("closes and deletes an idle retained side from /omo-side-close and returns to the parent", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.side.id })
    const cleanup = await setupHost(host)

    // when
    await slashCommand(host, "omo-side-close").run()

    // then
    expect(host.interruptInputs).toEqual([{ sessionID: host.side.id }])
    expect(host.removeInputs).toEqual([{ sessionID: host.side.id }])
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
    expect(host.shown.map((toast) => toast.variant)).toEqual(["warning"])
    expect(host.sessions.has(host.side.id)).toBe(false)
    await cleanup()
  })

  it("binds Ctrl+C, closes an idle side, and yields non-side Ctrl+C to the host", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.side.id })
    const cleanup = await setupHost(host)
    const close = host.commands.get("omo.side.close")
    if (!close) throw new Error("Missing side close command")

    // when
    const pending = close.run(undefined, ctrlCKeyEvent())

    // then
    expect(close.bind).toBe("ctrl+c")
    expect(close.slash).toEqual({ name: "omo-side-close" })
    expect(pending).not.toBe(false)
    await pending
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
    expect(host.removeInputs).toEqual([{ sessionID: host.side.id }])
    expect(close.run(undefined, ctrlCKeyEvent())).toBe(false)
    expect(host.removeInputs).toHaveLength(1)
    await cleanup()
  })

  it("keeps /omo-side-back return-without-delete, closes a running side, and yields Ctrl+C when modal", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.side.id })
    const cleanup = await setupHost(host)
    const close = host.commands.get("omo.side.close")
    if (!close) throw new Error("Missing side close command")

    // when
    await slashCommand(host, "omo-side-back").run()
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
    expect(host.interruptInputs).toEqual([])
    expect(host.removeInputs).toEqual([])
    host.router.navigate({ type: "session", sessionID: host.side.id })
    host.setStatus("running")
    host.setMode("modal")
    expect(close.run(undefined, ctrlCKeyEvent())).toBe(false)
    expect(host.removeInputs).toEqual([])
    host.setMode("base")
    const pending = close.run(undefined, ctrlCKeyEvent())
    expect(pending).not.toBe(false)
    await pending

    // then
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.parent.id })
    expect(host.interruptInputs).toEqual([{ sessionID: host.side.id }])
    expect(host.removeInputs).toEqual([{ sessionID: host.side.id }])
    await cleanup()
  })

  it("drops a pending close after cleanup without navigation or deletion", async () => {
    // given
    const host = recordingHost()
    host.router.navigate({ type: "session", sessionID: host.side.id })
    const cleanup = await setupHost(host)
    const requested = Promise.withResolvers<void>()
    const loaded = Promise.withResolvers<typeof host.parent>()
    const get = host.session.get
    host.session.get = async (input) => {
      if (input.sessionID !== host.parent.id) return get(input)
      requested.resolve()
      return loaded.promise
    }
    const close = host.commands.get("omo.side.close")
    if (!close) throw new Error("Missing side close command")

    // when
    const pending = close.run()
    await Promise.race([requested.promise, Promise.resolve(pending).then(() => { throw new Error("No parent read") })])
    await cleanup()
    loaded.resolve(host.parent)
    await pending

    // then
    expect(host.router.current()).toEqual({ type: "session", sessionID: host.side.id })
    expect(host.interruptInputs).toEqual([])
    expect(host.removeInputs).toEqual([])
    expect(host.listeners.size).toBe(0)
  })
})
