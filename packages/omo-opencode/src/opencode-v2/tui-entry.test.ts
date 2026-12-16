import { describe, expect, it } from "bun:test"
import type { Context, DialogSelectOptions, KeymapCommand, KeymapLayer, Route, SlotClaim, ToastOptions } from "@opencode/plugin/tui/context"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { NATIVE_EDITION_GUIDE_URL, NATIVE_EDITION_INSTALL_COMMAND } from "../cli/native-edition-hint"
import tuiModule from "../tui"
import { showOpenCodeV2Notice } from "./tui-entry"

type ShownToast = { readonly title: string; readonly message: string; readonly variant: string }

function recordingHost({
  options = { experimentalV2: true },
  directory = tmpdir(),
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
  const sessions = new Map([parent, side, child].map((record) => [record.id, record]))
  type ChildRow = typeof child & { outcome?: "succeeded" | "failed" | "interrupted" }
  let route: Route = { type: "home" }
  let mode = "base"
  let panel: ReturnType<Context["ui"]["panel"]["current"]>
  const createInputs: Parameters<Context["client"]["session"]["create"]>[0][] = []
  const prompts: Parameters<Context["client"]["session"]["prompt"]>[0][] = []
  const session = {
    get: async ({ sessionID }: { sessionID: string }) => {
      const record = sessions.get(sessionID)
      if (!record) throw new Error("Missing session")
      return record
    },
    list: async (_input: { parentID?: string | null; cursor?: string }): Promise<{
      data: ChildRow[]; cursor: { next?: string }
    }> => ({ data: [child], cursor: {} }),
    active: async (): Promise<Record<string, { type: "running" }>> => ({}),
    create: async (input: (typeof createInputs)[number]) => {
      createInputs.push(input)
      return side
    },
    prompt: async (input: (typeof prompts)[number]) => { prompts.push(input) },
  }
  const choices: Array<DialogSelectOptions<string>> = []
  const dialog = {
    prompt: async () => "dialog question" as string | undefined,
    select: async (options: DialogSelectOptions<string>) => {
      choices.push(options)
      return options.options[0]?.value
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
    },
    data: {
      on: (type: string, listener: (typeof listeners extends Map<string, infer Fn> ? Fn : never)) => {
        listeners.set(type, listener)
        return () => { listeners.delete(type) }
      },
      session: {
        get: (id: string) => id === side.id ? side : id === parent.id ? parent : undefined,
        status: () => "idle",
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
    parent, side, child, sessions, session, dialog, choices, createInputs, prompts,
    setMode: (next: string) => { mode = next },
  }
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
      "omo-panel", "omo-children", "omo-side", "omo-side-back",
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
