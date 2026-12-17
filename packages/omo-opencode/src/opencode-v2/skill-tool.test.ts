import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { CallID, type Info, type ToolContext } from "@opencode/plugin/promise/tool"
import { z } from "zod"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { OhMyOpenCodeConfigSchema } from "../config"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { registerSkillTool } from "./skill-tool"
import {
  COMMIT_ATTRIBUTION_OPEN_TAG,
  GIT_ENV_PREFIX_OPEN_TAG,
} from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/git-master-template-injection"
import { createToolHookTestHost } from "./tool-hook-test-host"

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "CLAUDE_CONFIG_DIR",
  "OPENCODE_CONFIG_DIR",
  "OMO_PROFILE",
  "OCX_PROFILE",
] as const
type EnvKey = (typeof ENV_KEYS)[number]
type EnvSnapshot = Record<EnvKey, string | undefined>

type PermissionCall = {
  action?: unknown
  resources?: unknown
  save?: unknown
  metadata?: unknown
  agent?: unknown
  sessionID?: unknown
  source?: unknown
}

function configWith(overrides: Record<string, unknown> = {}): OhMyOpenCodeConfig {
  return OhMyOpenCodeConfigSchema.parse(overrides)
}

function isolateEnv(): { home: string; restore: () => void } {
  const snapshot = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])) as EnvSnapshot
  const root = mkdtempSync(join(tmpdir(), "omo-v2-skill-env-"))
  const home = join(root, "home")
  const config = join(root, "config")
  for (const dir of [home, config, join(root, "data"), join(root, "cache"), join(root, "state")]) {
    mkdirSync(dir, { recursive: true })
  }
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.XDG_CONFIG_HOME = config
  process.env.XDG_DATA_HOME = join(root, "data")
  process.env.XDG_CACHE_HOME = join(root, "cache")
  process.env.XDG_STATE_HOME = join(root, "state")
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude")
  delete process.env.OPENCODE_CONFIG_DIR
  delete process.env.OMO_PROFILE
  delete process.env.OCX_PROFILE
  return {
    home,
    restore: () => {
      for (const key of ENV_KEYS) {
        const value = snapshot[key]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function tempProject(opencodeConfig?: Record<string, unknown>): string {
  const env = isolateEnv()
  onTestFinished(env.restore)
  const project = mkdtempSync(join(tmpdir(), "omo-v2-skill-project-"))
  mkdirSync(join(project, ".omo"), { recursive: true })
  mkdirSync(join(project, ".git"), { recursive: true })
  if (opencodeConfig !== undefined) {
    writeFileSync(join(project, ".omo", "omo.json"), JSON.stringify({ "[opencode]": opencodeConfig }))
  }
  onTestFinished(() => rmSync(project, { recursive: true, force: true }))
  return project
}

function createNativeSkillFixture() {
  const calls: Array<{ input: unknown; id: string }> = []
  const tool: Info = {
    name: "skill",
    description: "Native stock skill tool",
    input: z.object({ id: z.string() }),
    output: z.object({ directory: z.string(), content: z.string() }),
    options: { codemode: false },
    async execute(input, context) {
      const args = unsafeTestValue<{ id?: string }>(input)
      calls.push({ input: args, id: String(context.id) })
      const content = `NATIVE_SKILL:${args.id ?? ""}`
      return { content, output: { directory: "/native", content } }
    },
  }
  return { tool, calls }
}

function createHost(
  directory: string,
  options: {
    workspaceID?: string
    native?: ReturnType<typeof createNativeSkillFixture>
    permission?: (input: PermissionCall) => Promise<void>
  } = {},
) {
  const native = options.native ?? createNativeSkillFixture()
  const tools = createToolHookTestHost([native.tool])
  const sessions = createSessionHookTestHost()
  const permissionCalls: PermissionCall[] = []
  let permissionHandler = options.permission
  const permission = {
    async assert(input: PermissionCall) {
      permissionCalls.push(input)
      if (permissionHandler) await permissionHandler(input)
    },
  }
  const ctx = unsafeTestValue<Pick<Plugin.Context, "location" | "tool" | "session" | "permission">>({
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: sessions.session,
    permission,
  })
  return {
    ctx,
    tools,
    sessions,
    native,
    permissionCalls,
    setPermissionHandler(handler: ((input: PermissionCall) => Promise<void>) | undefined) {
      permissionHandler = handler
    },
  }
}

function toolContext(overrides: Partial<Record<string, unknown>> = {}): ToolContext {
  return unsafeTestValue<ToolContext>({
    sessionID: "ses-skill-fixture",
    agent: "sisyphus",
    messageID: "msg-skill-fixture",
    id: CallID.make("call-skill-fixture"),
    signal: new AbortController().signal,
    progress: async () => {},
    ...overrides,
  })
}

async function runSkill(
  host: ReturnType<typeof createHost>,
  input: Record<string, unknown>,
  contextOverrides: Partial<Record<string, unknown>> = {},
) {
  const definition = host.tools.snapshot().get("skill")
  if (!definition) throw new Error("skill tool is not registered")
  return definition.execute(input, toolContext(contextOverrides))
}

function resultText(result: Awaited<ReturnType<typeof runSkill>>): string {
  if (typeof result.content !== "string") throw new Error("expected text tool content")
  return result.content
}

function contextEvent(agent: string, skill?: { description: string; input: Record<string, unknown> }): SessionContext {
  const event = unsafeTestValue<SessionContext>({
    sessionID: "ses-skill-fixture",
    agent,
    model: { providerID: "fixture", id: "worker" },
    system: [],
    messages: [],
    options: {},
    tools: skill ? { skill: { ...skill, input: structuredClone(skill.input) } } : {},
  })
  return event
}

function readPaths(calls: unknown[][]): string[] {
  return calls.map((call) => String(call[0]))
}

function watchReads() {
  const readSpy = spyOn(fs, "readFileSync")
  const openSpy = spyOn(fs, "openSync")
  onTestFinished(() => {
    readSpy.mockRestore()
    openSpy.mockRestore()
  })
  return {
    paths: () =>
      [...readPaths(readSpy.mock.calls as unknown[][]), ...readPaths(openSpy.mock.calls as unknown[][])].filter(
        (value) => !/^\d+$/.test(value),
      ),
  }
}

describe("OpenCode 2 preview skill tool gating and lifecycle", () => {
  test("#given valid config and a native skill tool #when registered #then it wraps the native tool and restores it on cleanup", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const originalExecute = host.tools.snapshot().get("skill")?.execute
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    const wrapped = host.tools.snapshot().get("skill")
    expect(wrapped?.execute).not.toBe(originalExecute)
    expect(host.sessions.session.hook).toBeDefined()
    expect(host.tools.registeredTransforms()).toBe(1)

    await cleanup?.()
    expect(host.tools.snapshot().get("skill")?.execute).toBe(originalExecute)
    expect(host.tools.registeredTransforms()).toBe(0)
    expect(await cleanup?.()).toBeUndefined()
  })

  test("#given cleanup runs twice after a dispose error #when invoked again #then the error aggregates once", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    let disposeCalls = 0
    const ctx = unsafeTestValue<Pick<Plugin.Context, "location" | "tool" | "session" | "permission">>({
      ...host.ctx,
      tool: {
        ...host.ctx.tool,
        async transform() {
          return {
            async dispose() {
              disposeCalls += 1
              throw new Error("dispose boom")
            },
          }
        },
      },
    })
    const cleanup = await registerSkillTool(ctx, configWith())

    await expect(cleanup?.()).rejects.toBeInstanceOf(AggregateError)
    expect(disposeCalls).toBe(1)
    await expect(cleanup?.()).resolves.toBeUndefined()
    expect(disposeCalls).toBe(1)
  })

  test.each([
    { label: "missing config", config: undefined },
    { label: "disabled tool", config: configWith({ disabled_tools: ["skill"] }) },
    { label: "non-local workspace", config: configWith(), workspaceID: "wrk_fixture" },
  ])("#given $label #when registered #then the stock tool stays untouched", async ({ config, workspaceID }) => {
    const directory = tempProject()
    const host = createHost(directory, { workspaceID })
    const originalExecute = host.tools.snapshot().get("skill")?.execute

    const cleanup = await registerSkillTool(host.ctx, config)

    expect(cleanup).toBeUndefined()
    expect(host.tools.registeredTransforms()).toBe(0)
    expect(host.tools.snapshot().get("skill")?.execute).toBe(originalExecute)
  })
})

describe("OpenCode 2 preview skill tool schema and description", () => {
  test("#given an OmO agent #when the context hook runs #then it exposes the V1 schema and descriptor description without owner-restricted skills", async () => {
    const directory = tempProject()
    const config = configWith({
      skills: {
        enable: ["qa-omo-skill"],
        "qa-omo-skill": { description: "QA explicit skill", template: "QA_BODY" },
        "qa-owner-only": { description: "Owner only", template: "OWNER_BODY", agent: "atlas" },
      },
    })
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, config)
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus", { description: "native description", input: { type: "object" } })

    await host.sessions.dispatch("context", event)

    const skill = event.tools.skill
    expect(skill).toBeDefined()
    const input = unsafeTestValue<{
      properties?: Record<string, unknown>
      required?: string[]
      additionalProperties?: boolean
    }>(skill?.input)
    expect(Object.keys(input.properties ?? {})).toEqual(["name", "user_message"])
    expect(input.required).toEqual(["name"])
    expect(input.additionalProperties).toBe(false)
    expect(skill?.description).toContain("<name>/qa-omo-skill</name>")
    expect(skill?.description).toContain("QA explicit skill")
    expect(skill?.description).not.toContain("qa-owner-only")
  })

  test.each(["build", "qa-custom"])(
    "#given non-OmO agent %s #when the context hook runs #then it restores the native required-id schema and keeps the native description",
    async (agent) => {
      const directory = tempProject()
      const host = createHost(directory)
      const cleanup = await registerSkillTool(host.ctx, configWith())
      onTestFinished(async () => {
        await cleanup?.()
      })
      const event = contextEvent(agent, { description: "native description", input: { type: "object" } })

      await host.sessions.dispatch("context", event)

      const skill = event.tools.skill
      const input = unsafeTestValue<{ properties?: Record<string, unknown>; required?: string[] }>(skill?.input)
      expect(Object.keys(input.properties ?? {})).toEqual(["id"])
      expect(input.required).toEqual(["id"])
      expect(skill?.description).toBe("native description")
    },
  )

  test("#given the edited tool schema #when executed with either argument shape #then both names and ids pass validation", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })
    const tool = host.tools.snapshot().get("skill")
    const input = unsafeTestValue<{ properties?: Record<string, unknown>; required?: string[] }>(tool?.input)

    expect(Object.keys(input.properties ?? {}).sort()).toEqual(["id", "name", "user_message"])
    expect(input.required ?? []).toEqual([])
  })
})

describe("OpenCode 2 preview skill tool execution", () => {
  test("#given an inline config skill #when invoked by an OmO agent #then it asserts host permission before returning the V1 skill output", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-omo-skill": { description: "QA skill", template: "OMO_BODY_MARKER" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })
    const id = CallID.make("call-skill-allow")

    const result = await runSkill(host, { name: "qa-omo-skill", user_message: "ignored" }, { id })

    expect(resultText(result)).toContain("qa-omo-skill")
    expect(resultText(result)).toContain(directory)
    expect(resultText(result)).toContain("OMO_BODY_MARKER")
    expect(result).toMatchObject({ output: { directory, content: resultText(result) } })
    expect(host.permissionCalls).toEqual([
      {
        sessionID: "ses-skill-fixture",
        agent: "sisyphus",
        action: "skill",
        resources: ["qa-omo-skill"],
        save: ["qa-omo-skill"],
        metadata: { skill: "qa-omo-skill" },
        source: { type: "tool", messageID: "msg-skill-fixture", id },
      },
    ])
  })

  test("#given a builtin git skill requested by retired alias #when invoked #then it resolves to git with V1 git-master injection", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    const text = resultText(await runSkill(host, { name: "git-master" }))

    expect(text).toContain(GIT_ENV_PREFIX_OPEN_TAG)
    expect(text).toContain(COMMIT_ATTRIBUTION_OPEN_TAG)
    expect(host.permissionCalls[0]?.resources).toEqual(["git"])
  })

  test("#given a from-config skill with explicit owner #when allowed #then the selected file is read only after permission and the V1 output is returned", async () => {
    const directory = tempProject()
    const bodyPath = join(directory, "qa-from.md")
    writeFileSync(bodyPath, "---\nname: ignored-file-name\ndescription: From file\n---\nFROM_BODY_MARKER\n")
    const host = createHost(directory)
    const reads = watchReads()
    let readsAtAssert: string[] = []
    host.setPermissionHandler(async () => {
      readsAtAssert = reads.paths().filter((path) => path === bodyPath)
    })
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-from": { from: "qa-from.md", agent: "sisyphus" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    const text = resultText(await runSkill(host, { name: "qa-from" }))

    expect(readsAtAssert).toEqual([])
    expect(text).toContain("qa-from")
    expect(text).toContain(directory)
    expect(text).toContain("FROM_BODY_MARKER")
    expect(reads.paths()).toContain(bodyPath)
    expect(host.permissionCalls).toHaveLength(1)
  })

  test("#given a from-config skill with explicit owner #when host permission rejects #then no skill file body is read", async () => {
    const directory = tempProject()
    const bodyPath = join(directory, "qa-denied.md")
    writeFileSync(bodyPath, "---\ndescription: Denied\n---\nDENIED_BODY_MARKER\n")
    const host = createHost(directory, {
      permission: async () => {
        throw new Error("Permission denied: skill")
      },
    })
    const reads = watchReads()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-denied": { from: "qa-denied.md", agent: "sisyphus" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-denied" })).rejects.toThrow("Permission denied: skill")
    expect(host.permissionCalls).toHaveLength(1)
    expect(reads.paths()).not.toContain(bodyPath)
  })

  test("#given a from-config skill changes while permission is pending #when allowed #then it fails stale without reading the file", async () => {
    const directory = tempProject()
    const bodyPath = join(directory, "qa-changing.md")
    writeFileSync(bodyPath, "---\ndescription: Changing\n---\nBEFORE_MARKER\n")
    const host = createHost(directory)
    const reads = watchReads()
    host.setPermissionHandler(async () => {
      writeFileSync(bodyPath, "---\ndescription: Changing\n---\nAFTER_MARKER_CHANGED\n")
    })
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-changing": { from: "qa-changing.md", agent: "sisyphus" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-changing" })).rejects.toThrow("changed during authorization")
    expect(host.permissionCalls).toHaveLength(1)
    expect(reads.paths()).not.toContain(bodyPath)
  })

  test("#given unrelated and denied from-config skills #when an allowed inline skill loads #then none of their bodies are read", async () => {
    const directory = tempProject()
    const unrelatedPath = join(directory, "qa-unrelated.md")
    const deniedPath = join(directory, "qa-denied.md")
    writeFileSync(unrelatedPath, "---\ndescription: Unrelated\n---\nUNRELATED_MARKER\n")
    writeFileSync(deniedPath, "---\ndescription: Denied\n---\nDENIED_MARKER\n")
    const host = createHost(directory)
    const reads = watchReads()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({
        skills: {
          "qa-target": { template: "TARGET_MARKER", description: "Target" },
          "qa-unrelated": { from: "qa-unrelated.md", agent: "sisyphus" },
          "qa-denied": { from: "qa-denied.md", agent: "sisyphus" },
        },
      }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    const text = resultText(await runSkill(host, { name: "qa-target" }))

    expect(text).toContain("TARGET_MARKER")
    expect(reads.paths()).not.toContain(unrelatedPath)
    expect(reads.paths()).not.toContain(deniedPath)
  })

  test("#given a from-config skill without explicit owner #when requested #then it fails closed without permission or body read while other skills still resolve", async () => {
    const directory = tempProject()
    const ownerlessPath = join(directory, "qa-ownerless.md")
    writeFileSync(ownerlessPath, "---\nagent: atlas\ndescription: Ownerless\n---\nOWNERLESS_MARKER\n")
    const host = createHost(directory)
    const reads = watchReads()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({
        skills: {
          "qa-ownerless": { from: "qa-ownerless.md" },
          "qa-inline": { template: "INLINE_MARKER", description: "Inline" },
        },
      }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-ownerless" })).rejects.toThrow("could not be resolved")
    expect(host.permissionCalls).toHaveLength(0)
    expect(reads.paths()).not.toContain(ownerlessPath)
    expect(resultText(await runSkill(host, { name: "qa-inline" }))).toContain("INLINE_MARKER")
  })

  test("#given an owner-restricted skill #when invoked by another OmO agent #then permission is asserted first and the body is not returned", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({
        skills: {
          "qa-atlas-only": { description: "Atlas only", template: "ATLAS_BODY_MARKER", agent: "atlas" },
        },
      }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-atlas-only" }, { agent: "sisyphus" })).rejects.toThrow(
      'Skill "qa-atlas-only" is restricted to agent "atlas"',
    )
    expect(host.permissionCalls).toHaveLength(1)
    expect(host.permissionCalls[0]?.resources).toEqual(["qa-atlas-only"])
    expect(resultText(await runSkill(host, { name: "qa-atlas-only" }, { agent: "atlas" }))).toContain(
      "ATLAS_BODY_MARKER",
    )
  })

  test("#given a metadata-only config overlay #when it restricts a builtin #then the builtin owner is enforced and excluded from the description", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith({ skills: { frontend: { agent: "atlas" } } }))
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })
    await host.sessions.dispatch("context", event)

    await expect(runSkill(host, { name: "frontend" }, { agent: "sisyphus" })).rejects.toThrow(
      'Skill "frontend" is restricted to agent "atlas"',
    )
    expect(event.tools.skill?.description).not.toContain("<name>/frontend</name>")
  })

  test("#given an unknown skill #when invoked #then partial and general errors match V1 wording over descriptor names", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { enable: ["qa-omo-skill"], "qa-omo-skill": { template: "BODY" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-omo" })).rejects.toThrow(
      'Skill or command "qa-omo" not found. Did you mean: qa-omo-skill?',
    )
    await expect(runSkill(host, { name: "missing" })).rejects.toThrow(
      'Skill or command "missing" not found. Available: qa-omo-skill',
    )
    expect(host.permissionCalls).toHaveLength(0)
  })

  test("#given a disabled skill #when invoked by name even with a native caller #then it is not found and native execute is not called", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({
        skills: {
          "qa-disabled": { template: "DISABLED_BODY" },
          "qa-omo-skill": { template: "ALLOWED_BODY" },
        },
        disabled_skills: ["qa-disabled"],
      }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-disabled" })).rejects.toThrow('Skill or command "qa-disabled" not found.')
    expect(host.permissionCalls).toHaveLength(0)
    expect(host.native.calls).toEqual([])
    expect(resultText(await runSkill(host, { name: "qa-omo-skill" }))).toContain("ALLOWED_BODY")
  })

  test("#given an unsupported project skill source #when any skill is invoked #then discovery fails closed without permission or body read", async () => {
    const directory = tempProject()
    const hiddenDir = join(directory, ".agents", "skills", "qa-hidden")
    mkdirSync(hiddenDir, { recursive: true })
    const hiddenFile = join(hiddenDir, "SKILL.md")
    writeFileSync(hiddenFile, "---\nname: qa-hidden\ndescription: Hidden\n---\nHIDDEN_BODY_MARKER\n")
    const host = createHost(directory)
    const reads = watchReads()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-omo-skill": { description: "Target", template: "TARGET_BODY" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-omo-skill" })).rejects.toThrow("could not be resolved")
    expect(host.permissionCalls).toHaveLength(0)
    expect(reads.paths()).not.toContain(hiddenFile)
  })

  test("#given an unsupported config source #when any skill is invoked #then discovery fails closed without body read", async () => {
    const directory = tempProject()
    const sourceDir = join(directory, "skill-source")
    mkdirSync(join(sourceDir, "qa-source"), { recursive: true })
    const sourceFile = join(sourceDir, "qa-source", "SKILL.md")
    writeFileSync(sourceFile, "---\nname: qa-source\ndescription: Source\n---\nSOURCE_BODY\n")
    const host = createHost(directory)
    const reads = watchReads()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({
        skills: {
          sources: ["skill-source"],
          "qa-omo-skill": { description: "Target", template: "TARGET_BODY" },
        },
      }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-omo-skill" })).rejects.toThrow("could not be resolved")
    expect(host.permissionCalls).toHaveLength(0)
    expect(reads.paths()).not.toContain(sourceFile)
  })
})

describe("OpenCode 2 preview skill tool native fallback", () => {
  test("#given a native id call #when executed #then the original native executor runs with the original call id and no OmO permission assert", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })
    const id = CallID.make("call-native-fallback")

    const result = await runSkill(host, { id: "qa_native_id" }, { agent: "build", id })

    expect(resultText(result)).toBe("NATIVE_SKILL:qa_native_id")
    expect(host.native.calls).toEqual([{ input: { id: "qa_native_id" }, id: "call-native-fallback" }])
    expect(host.permissionCalls).toHaveLength(0)
  })

  test("#given an OmO agent sends an id input #when executed #then it delegates to the native executor", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    const result = await runSkill(host, { id: "qa_native_alias" }, { agent: "sisyphus" })

    expect(resultText(result)).toBe("NATIVE_SKILL:qa_native_alias")
    expect(host.native.calls).toHaveLength(1)
  })

  test("#given a non-OmO agent sends a name input #when executed #then it delegates to the native executor without OmO permission", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-omo-skill": { template: "OMO_BODY" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    const result = await runSkill(host, { name: "qa-omo-skill" }, { agent: "build" })

    expect(resultText(result)).toBe("NATIVE_SKILL:")
    expect(host.native.calls).toHaveLength(1)
    expect(host.permissionCalls).toHaveLength(0)
  })

  test("#given no native skill tool exists #when registered #then transforms no-op and context events without skill stay unchanged", async () => {
    const directory = tempProject()
    const tools = createToolHookTestHost([])
    const sessions = createSessionHookTestHost()
    const ctx = unsafeTestValue<Pick<Plugin.Context, "location" | "tool" | "session" | "permission">>({
      location: { directory },
      tool: tools.tool,
      session: sessions.session,
      permission: { async assert() {} },
    })
    const cleanup = await registerSkillTool(ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus")

    await sessions.dispatch("context", event)
    expect(event.tools.skill).toBeUndefined()
    await cleanup?.()
    expect(tools.registeredTransforms()).toBe(0)
  })
})

function createServerContext(directory: string, hasNativeSkill = true, options: { workspaceID?: string } = {}) {
  const native = createNativeSkillFixture()
  const nativeTools = hasNativeSkill ? [native.tool] : []
  const tools = createToolHookTestHost(nativeTools)
  const sessions = createSessionHookTestHost()
  const permissionCalls: PermissionCall[] = []
  const permission = {
    async assert(input: PermissionCall) {
      permissionCalls.push(input)
    },
  }
  const context = unsafeTestValue<Plugin.Context>({
    app: { version: "2.5.1" },
    options: { experimentalV2: true },
    location: { directory, ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}) },
    tool: tools.tool,
    session: sessions.session,
    permission,
    skill: { list: async () => ({ data: [] }) },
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
  })
  return { context, tools, sessions, native, permissionCalls }
}

describe("OpenCode 2 preview skill tool server wiring", () => {
  const baseConfig = {}

  test("#given preview on and valid config #when setup runs #then the skill tool is wrapped and cleanup restores it", async () => {
    const directory = tempProject(baseConfig)
    const host = createServerContext(directory)
    const originalExecute = host.tools.snapshot().get("skill")?.execute

    const cleanup = await opencodeV2Server.setup(host.context)
    expect(host.tools.snapshot().get("skill")?.execute).not.toBe(originalExecute)

    await cleanup?.()
    expect(host.tools.snapshot().get("skill")?.execute).toBe(originalExecute)
    expect(host.tools.registeredTransforms()).toBe(0)
  })

  test.each([
    { label: "preview off", options: { experimentalV2: false }, config: baseConfig },
    { label: "invalid config", options: { experimentalV2: true }, config: { disabled_tools: "skill" } },
    { label: "disabled tool", options: { experimentalV2: true }, config: { disabled_tools: ["skill"] } },
    { label: "non-local workspace", options: { experimentalV2: true, workspaceID: "wrk_fixture" }, config: baseConfig },
  ])("#given $label #when setup runs #then the native skill tool stays untouched", async ({ options, config }) => {
    const directory = tempProject(config)
    const host = createServerContext(directory, true, {
      ...(options.workspaceID ? { workspaceID: options.workspaceID } : {}),
    })
    const originalExecute = host.tools.snapshot().get("skill")?.execute
    const setupContext = unsafeTestValue<Plugin.Context>({
      ...host.context,
      options: { experimentalV2: options.experimentalV2 },
    })

    const cleanup = await opencodeV2Server.setup(setupContext)
    try {
      expect(host.tools.snapshot().get("skill")?.execute).toBe(originalExecute)
    } finally {
      await cleanup?.()
    }
    expect(host.tools.snapshot().get("skill")?.execute).toBe(originalExecute)
  })
})
