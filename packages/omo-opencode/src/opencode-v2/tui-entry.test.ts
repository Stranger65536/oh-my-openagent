import { describe, expect, it } from "bun:test"
import type { Context, KeymapCommand, KeymapLayer, Route, SlotClaim, ToastOptions } from "@opencode/plugin/tui/context"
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
    permissions: [{ action: "edit", resource: "*", effect: "deny" }],
  }
  const side = { ...parent, id: "ses_side", metadata: { omoV2SideParentID: parent.id } }
  let route: Route = { type: "home" }
  let mode = "base"
  let panel: ReturnType<Context["ui"]["panel"]["current"]>
  const createInputs: Parameters<Context["client"]["session"]["create"]>[0][] = []
  const prompts: Parameters<Context["client"]["session"]["prompt"]>[0][] = []
  const session = {
    get: async ({ sessionID }: { sessionID: string }) => sessionID === side.id ? side : parent,
    create: async (input: (typeof createInputs)[number]) => {
      createInputs.push(input)
      return side
    },
    prompt: async (input: (typeof prompts)[number]) => { prompts.push(input) },
  }
  const dialog = { prompt: async () => "dialog question" as string | undefined }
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
    parent, side, session, dialog, createInputs, prompts,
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
      "omo-panel", "omo-side", "omo-side-back",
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
