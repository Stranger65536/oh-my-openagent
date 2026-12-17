import { describe, expect, onTestFinished, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { CallID, type Info, type ToolContext } from "@opencode/plugin/promise/tool"
import { sharedSkillsRootPath } from "@oh-my-opencode/shared-skills"
import { setSkillSourceProvenance } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/config-source-discovery"
import { z } from "zod"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig } from "../config"
import { OhMyOpenCodeConfigSchema } from "../config"
import { _flushForTesting, _resetLoggerForTesting, _setLoggerForTesting } from "../shared/logger"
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

function sameFile(left: string, right: string): boolean {
  const identify = (value: string) => {
    try {
      return fs.realpathSync.native(value)
    } catch {
      return value
    }
  }
  const leftPath = identify(left)
  const rightPath = identify(right)
  return process.platform === "win32" ? leftPath.toLowerCase() === rightPath.toLowerCase() : leftPath === rightPath
}

type UnknownCall = (...args: unknown[]) => unknown

function watchBodyAccess() {
  const originalOpen = unsafeTestValue<UnknownCall>(fs.openSync.bind(fs))
  const originalReadFile = unsafeTestValue<UnknownCall>(fs.readFileSync.bind(fs))
  const originalReadSync = unsafeTestValue<UnknownCall>(fs.readSync.bind(fs))
  const fds = new Map<number, string>()
  const bodyPaths: string[] = []
  const bytesByPath = new Map<string, number>()
  const openSpy = spyOn(fs, "openSync")
  openSpy.mockImplementation(
    unsafeTestValue<typeof fs.openSync>((...args: unknown[]) => {
      const fd = originalOpen(...args)
      const path = args[0]
      if (typeof fd === "number" && typeof path === "string") fds.set(fd, path)
      else if (typeof fd === "number" && Buffer.isBuffer(path)) fds.set(fd, path.toString())
      return fd
    }),
  )
  const readFileSpy = spyOn(fs, "readFileSync")
  readFileSpy.mockImplementation(
    unsafeTestValue<typeof fs.readFileSync>((...args: unknown[]) => {
      const target = args[0]
      const file = typeof target === "number" ? fds.get(target) : typeof target === "string" ? target : undefined
      if (file !== undefined) bodyPaths.push(file)
      return originalReadFile(...args)
    }),
  )
  const readSpy = spyOn(fs, "readSync")
  readSpy.mockImplementation(
    unsafeTestValue<typeof fs.readSync>((...args: unknown[]) => {
      const result = originalReadSync(...args)
      const fd = args[0]
      const file = typeof fd === "number" ? fds.get(fd) : undefined
      if (file !== undefined && typeof result === "number") {
        bytesByPath.set(file, (bytesByPath.get(file) ?? 0) + result)
      }
      return result
    }),
  )
  onTestFinished(() => {
    openSpy.mockRestore()
    readFileSpy.mockRestore()
    readSpy.mockRestore()
  })
  return {
    bodyReads(paths: readonly string[]): number {
      return bodyPaths.filter((file) => paths.some((target) => sameFile(file, target))).length
    },
    metadataBytes(path: string): number {
      for (const [file, bytes] of bytesByPath) {
        if (sameFile(file, path)) return bytes
      }
      return 0
    },
  }
}

function writeSkillFile(
  project: string,
  root: string,
  name: string,
  options: { description?: string; agent?: string; body?: string; fileName?: string } = {},
): string {
  const skillDir = join(project, root, name)
  mkdirSync(skillDir, { recursive: true })
  const filePath = join(skillDir, options.fileName ?? "SKILL.md")
  const lines = ["---"]
  if (options.description !== undefined) lines.push(`name: ${name}`, `description: ${options.description}`)
  if (options.agent !== undefined) lines.push(`agent: ${options.agent}`)
  lines.push("---", options.body ?? `${name.toUpperCase()}_BODY`)
  writeFileSync(filePath, lines.join("\n"))
  return filePath
}

function writeRootSkillFile(root: string, relativePath: string, content: string): string {
  const filePath = join(root, relativePath)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  return filePath
}

function tryDirectoryLink(target: string, linkPath: string): boolean {
  try {
    if (process.platform === "win32") symlinkSync(target, linkPath, "junction")
    else symlinkSync(target, linkPath, "dir")
    return true
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined
    if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") return false
    throw error
  }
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

  test("#given a from-config skill with explicit owner #when allowed #then metadata resolves before permission and the body is read only after permission", async () => {
    const directory = tempProject()
    const bodyPath = join(directory, "qa-from.md")
    writeFileSync(bodyPath, "---\nname: ignored-file-name\ndescription: From file\n---\nFROM_BODY_MARKER\n")
    const host = createHost(directory)
    const access = watchBodyAccess()
    let bodyReadsAtAssert = -1
    host.setPermissionHandler(async () => {
      bodyReadsAtAssert = access.bodyReads([bodyPath])
    })
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-from": { from: "qa-from.md", agent: "sisyphus" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    const text = resultText(await runSkill(host, { name: "qa-from" }))

    expect(bodyReadsAtAssert).toBe(0)
    expect(access.metadataBytes(bodyPath)).toBeGreaterThan(0)
    expect(access.metadataBytes(bodyPath)).toBeLessThan(4096)
    expect(text).toContain("qa-from")
    expect(text).toContain(directory)
    expect(text).toContain("FROM_BODY_MARKER")
    expect(access.bodyReads([bodyPath])).toBeGreaterThan(0)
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
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-denied": { from: "qa-denied.md", agent: "sisyphus" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-denied" })).rejects.toThrow("Permission denied: skill")
    expect(host.permissionCalls).toHaveLength(1)
    expect(access.bodyReads([bodyPath])).toBe(0)
  })

  test("#given a from-config skill changes while permission is pending #when allowed #then it fails stale without reading the file body", async () => {
    const directory = tempProject()
    const bodyPath = join(directory, "qa-changing.md")
    writeFileSync(bodyPath, "---\ndescription: Changing\n---\nBEFORE_MARKER\n")
    const host = createHost(directory)
    const access = watchBodyAccess()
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
    expect(access.bodyReads([bodyPath])).toBe(0)
  })

  test("#given unrelated and denied from-config skills #when an allowed inline skill loads #then none of their bodies are read", async () => {
    const directory = tempProject()
    const unrelatedPath = join(directory, "qa-unrelated.md")
    const deniedPath = join(directory, "qa-denied.md")
    writeFileSync(unrelatedPath, "---\ndescription: Unrelated\n---\nUNRELATED_MARKER\n")
    writeFileSync(deniedPath, "---\ndescription: Denied\n---\nDENIED_MARKER\n")
    const host = createHost(directory)
    const access = watchBodyAccess()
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
    expect(access.bodyReads([unrelatedPath])).toBe(0)
    expect(access.bodyReads([deniedPath])).toBe(0)
  })

  test("#given an ownerless from-config skill with frontmatter owner and description #when described and invoked #then metadata resolves without body read and owner restriction holds", async () => {
    const directory = tempProject()
    const ownerlessPath = join(directory, "qa-ownerless.md")
    writeFileSync(ownerlessPath, "---\nagent: atlas\ndescription: Ownerless\n---\nOWNERLESS_MARKER\n")
    const host = createHost(directory)
    const access = watchBodyAccess()
    let bodyReadsAtAssert = -1
    host.setPermissionHandler(async () => {
      bodyReadsAtAssert = access.bodyReads([ownerlessPath])
    })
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
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })
    await host.sessions.dispatch("context", event)

    expect(event.tools.skill?.description).not.toContain("<name>/qa-ownerless</name>")
    expect(access.bodyReads([ownerlessPath])).toBe(0)
    expect(access.metadataBytes(ownerlessPath)).toBeGreaterThan(0)
    expect(access.metadataBytes(ownerlessPath)).toBeLessThan(4096)
    await expect(runSkill(host, { name: "qa-ownerless" }, { agent: "sisyphus" })).rejects.toThrow(
      'Skill "qa-ownerless" is restricted to agent "atlas"',
    )
    expect(bodyReadsAtAssert).toBe(0)
    expect(host.permissionCalls.map((call) => call.resources)).toEqual([["qa-ownerless"]])
    expect(access.bodyReads([ownerlessPath])).toBe(0)
    expect(resultText(await runSkill(host, { name: "qa-ownerless" }, { agent: "atlas" }))).toContain("OWNERLESS_MARKER")
    expect(access.bodyReads([ownerlessPath])).toBeGreaterThan(0)
    expect(resultText(await runSkill(host, { name: "qa-inline" }))).toContain("INLINE_MARKER")
  })

  test("#given an ownerless from-config skill without frontmatter owner #when described and invoked #then frontmatter description fallback is listed and permission precedes body", async () => {
    const directory = tempProject()
    const ownerlessPath = join(directory, "qa-ownerless-desc.md")
    writeFileSync(ownerlessPath, "---\ndescription: Ownerless frontmatter description\n---\nOWNERLESS_DESC_MARKER\n")
    const host = createHost(directory)
    const access = watchBodyAccess()
    let bodyReadsAtAssert = -1
    host.setPermissionHandler(async () => {
      bodyReadsAtAssert = access.bodyReads([ownerlessPath])
    })
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-ownerless-desc": { from: "qa-ownerless-desc.md" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })

    await host.sessions.dispatch("context", event)

    const description = event.tools.skill?.description ?? ""
    expect(description).toContain("<name>/qa-ownerless-desc</name>")
    expect(description).toContain("Ownerless frontmatter description")
    expect(access.bodyReads([ownerlessPath])).toBe(0)
    const text = resultText(await runSkill(host, { name: "qa-ownerless-desc" }))
    expect(text).toContain("OWNERLESS_DESC_MARKER")
    expect(bodyReadsAtAssert).toBe(0)
    expect(access.bodyReads([ownerlessPath])).toBeGreaterThan(0)
    expect(host.permissionCalls.map((call) => call.resources)).toEqual([["qa-ownerless-desc"]])
  })

  test("#given an ownerless from-config skill with malformed metadata #when requested #then it fails closed without permission or body read while other skills resolve", async () => {
    const directory = tempProject()
    const malformedPath = join(directory, "qa-ownerless-bad.md")
    writeFileSync(malformedPath, "---\nagent: [atlas]\ndescription: Bad owner\n---\nBAD_OWNERLESS_MARKER\n")
    const host = createHost(directory)
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({
        skills: {
          "qa-ownerless-bad": { from: "qa-ownerless-bad.md" },
          "qa-inline": { template: "INLINE_MARKER", description: "Inline" },
        },
      }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-ownerless-bad" })).rejects.toThrow("could not be resolved")
    expect(host.permissionCalls).toHaveLength(0)
    expect(access.bodyReads([malformedPath])).toBe(0)
    expect(resultText(await runSkill(host, { name: "qa-inline" }))).toContain("INLINE_MARKER")
  })

  test("#given an ownerless from-config skill changes while permission is pending #when allowed #then it fails stale without reading the file body", async () => {
    const directory = tempProject()
    const bodyPath = join(directory, "qa-ownerless-changing.md")
    writeFileSync(bodyPath, "---\ndescription: Changing\n---\nOWNERLESS_BEFORE_MARKER\n")
    const host = createHost(directory)
    const access = watchBodyAccess()
    host.setPermissionHandler(async () => {
      writeFileSync(bodyPath, "---\ndescription: Changed\n---\nOWNERLESS_AFTER_MARKER\n")
    })
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-ownerless-changing": { from: "qa-ownerless-changing.md" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-ownerless-changing" })).rejects.toThrow("changed during authorization")
    expect(host.permissionCalls).toHaveLength(1)
    expect(access.bodyReads([bodyPath])).toBe(0)
  })

  test("#given config agent and description plus frontmatter metadata #when invoked #then config values take precedence", async () => {
    const directory = tempProject()
    const ownerPath = join(directory, "qa-precedence.md")
    const descriptionPath = join(directory, "qa-precedence-desc.md")
    writeFileSync(ownerPath, "---\nagent: atlas\ndescription: Frontmatter owner description\n---\nPRECEDENCE_MARKER\n")
    writeFileSync(descriptionPath, "---\ndescription: Frontmatter description\n---\nPRECEDENCE_DESC_MARKER\n")
    const host = createHost(directory)
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({
        skills: {
          "qa-precedence": { from: "qa-precedence.md", agent: "sisyphus" },
          "qa-precedence-desc": { from: "qa-precedence-desc.md", description: "Config description" },
        },
      }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })
    await host.sessions.dispatch("context", event)

    expect(event.tools.skill?.description).toContain("<name>/qa-precedence-desc</name>")
    expect(event.tools.skill?.description).toContain("Config description")
    expect(event.tools.skill?.description).not.toContain("Frontmatter description")
    expect(resultText(await runSkill(host, { name: "qa-precedence" }, { agent: "sisyphus" }))).toContain(
      "PRECEDENCE_MARKER",
    )
    await expect(runSkill(host, { name: "qa-precedence" }, { agent: "atlas" })).rejects.toThrow(
      'Skill "qa-precedence" is restricted to agent "sisyphus"',
    )
    expect(access.bodyReads([ownerPath])).toBeGreaterThan(0)
    expect(resultText(await runSkill(host, { name: "qa-precedence-desc" }))).toContain("PRECEDENCE_DESC_MARKER")
    expect(access.bodyReads([descriptionPath])).toBeGreaterThan(0)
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
      /Skill or command "missing" not found\. Available: .*qa-omo-skill/,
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

  test("#given a project .agents skill file #when invoked #then it resolves as a file-backed descriptor after permission", async () => {
    const directory = tempProject()
    const skillFile = writeSkillFile(directory, ".agents/skills", "qa-agents-skill", {
      description: "Agents project skill",
      body: "AGENTS_PROJECT_BODY_MARKER",
    })
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    const result = await runSkill(host, { name: "qa-agents-skill" })
    const text = resultText(result)
    expect(text).toContain("## Skill: qa-agents-skill")
    expect(text).toContain("AGENTS_PROJECT_BODY_MARKER")
    expect(result).toMatchObject({ output: { directory: dirname(skillFile), content: text } })
    expect(host.permissionCalls[0]?.resources).toEqual(["qa-agents-skill"])
  })

  test("#given a config skills.sources directory inside the project #when invoked #then it resolves as a config-scope skill", async () => {
    const directory = tempProject()
    const sourceFile = writeSkillFile(directory, "skill-source", "qa-source", {
      description: "Source skill",
      body: "SOURCE_BODY_MARKER",
    })
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith({ skills: { sources: ["skill-source"] } }))
    onTestFinished(async () => {
      await cleanup?.()
    })

    const text = resultText(await runSkill(host, { name: "qa-source" }))
    expect(text).toContain("## Skill: qa-source")
    expect(text).toContain("SOURCE_BODY_MARKER")
    expect(dirname(sourceFile)).toBe(join(directory, "skill-source", "qa-source"))
    expect(host.permissionCalls[0]?.resources).toEqual(["qa-source"])
  })
})

describe("OpenCode 2 preview skill tool file-backed sources", () => {
  test("#given a project .opencode/skills file skill #when described and invoked #then metadata scans without body read and body loads only after permission", async () => {
    const directory = tempProject()
    const skillDir = join(directory, ".opencode", "skills", "qa-project")
    mkdirSync(skillDir, { recursive: true })
    const skillFile = join(skillDir, "SKILL.md")
    const bodyMarker = "PROJECT_BODY_MARKER"
    writeFileSync(
      skillFile,
      `---\nname: qa-project\ndescription: QA project file skill\n---\n${bodyMarker}\n${"x".repeat(300_000)}`,
    )
    const host = createHost(directory)
    const access = watchBodyAccess()
    let bodyReadsAtAssert = -1
    host.setPermissionHandler(async () => {
      bodyReadsAtAssert = access.bodyReads([skillFile])
    })
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })

    await host.sessions.dispatch("context", event)

    const description = event.tools.skill?.description ?? ""
    expect(description).toContain("<name>/qa-project</name>")
    expect(description).toContain("QA project file skill")
    expect(description).toContain("<scope>opencode-project</scope>")
    expect(description).not.toContain(bodyMarker)
    expect(access.bodyReads([skillFile])).toBe(0)
    expect(access.metadataBytes(skillFile)).toBeLessThan(4096)

    const result = await runSkill(host, { name: "qa-project" })
    const text = resultText(result)

    expect(bodyReadsAtAssert).toBe(0)
    expect(access.bodyReads([skillFile])).toBeGreaterThan(0)
    expect(text).toContain("## Skill: qa-project")
    expect(text).toContain(`**Base directory**: ${skillDir}`)
    expect(text).toContain(bodyMarker)
    expect(result).toMatchObject({ output: { directory: skillDir, content: text } })
    expect(host.permissionCalls).toHaveLength(1)
    expect(host.permissionCalls[0]?.resources).toEqual(["qa-project"])
  })

  test("#given file skills across project, user, opencode and shared roots #when invoked #then V1 scope precedence selects the winner", async () => {
    const directory = tempProject()
    const home = process.env.HOME
    const configHome = process.env.XDG_CONFIG_HOME
    if (!home || !configHome) throw new Error("isolated env missing HOME or XDG_CONFIG_HOME")
    const writeNamed = (root: string, name: string, label: string, marker: string) => {
      const filePath = join(root, name, "SKILL.md")
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, `---\nname: ${name}\ndescription: ${label}\n---\n${marker}\n`)
    }
    const opencodeGlobalRoot = join(configHome, "opencode", "skills")
    const projectSkillsRoot = join(directory, ".opencode", "skills")
    const cases = [
      {
        name: "qa-prec-opencode-project",
        winner: "OPENCODE_PROJECT_BODY",
        loser: "CLAUDE_PROJECT_LOSER_BODY",
      },
      { name: "qa-prec-project", winner: "PROJECT_CLAUDE_BODY", loser: "OPENCODE_GLOBAL_LOSER_BODY" },
      { name: "qa-prec-opencode", winner: "OPENCODE_GLOBAL_BODY", loser: "USER_CLAUDE_LOSER_BODY" },
      { name: "qa-prec-user", winner: "USER_CLAUDE_BODY", loser: "AGENTS_GLOBAL_LOSER_BODY" },
      { name: "qa-prec-project-order", winner: "CLAUDE_PROJECT_BODY", loser: "AGENTS_PROJECT_LOSER_BODY" },
    ]
    writeNamed(projectSkillsRoot, cases[0]!.name, "Project opencode", cases[0]!.winner)
    writeNamed(join(directory, ".claude", "skills"), cases[0]!.name, "Project claude", cases[0]!.loser)
    writeNamed(join(directory, ".claude", "skills"), cases[1]!.name, "Project claude", cases[1]!.winner)
    writeNamed(opencodeGlobalRoot, cases[1]!.name, "Opencode global", cases[1]!.loser)
    writeNamed(opencodeGlobalRoot, cases[2]!.name, "Opencode global", cases[2]!.winner)
    writeNamed(join(home, ".claude", "skills"), cases[2]!.name, "User claude", cases[2]!.loser)
    writeNamed(join(home, ".claude", "skills"), cases[3]!.name, "User claude", cases[3]!.winner)
    writeNamed(join(home, ".agents", "skills"), cases[3]!.name, "Agents global", cases[3]!.loser)
    writeNamed(join(directory, ".claude", "skills"), cases[4]!.name, "Project claude", cases[4]!.winner)
    writeNamed(join(directory, ".agents", "skills"), cases[4]!.name, "Agents project", cases[4]!.loser)
    writeNamed(join(directory, ".opencode", "skill"), "qa-singular", "Singular opencode", "SINGULAR_BODY")
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    for (const item of cases) {
      const text = resultText(await runSkill(host, { name: item.name }))
      expect(text).toContain(item.winner)
      expect(text).not.toContain(item.loser)
    }
    expect(resultText(await runSkill(host, { name: "qa-singular" }))).toContain("SINGULAR_BODY")
    expect(host.permissionCalls.map((call) => call.resources)).toEqual([
      ...cases.map((item) => [item.name]),
      ["qa-singular"],
    ])
  })

  test("#given skills.sources with recursive and glob settings #when invoked #then config source discovery honors recursion and glob filtering", async () => {
    const directory = tempProject()
    writeSkillFile(directory, "sources/keep", "kept", { description: "Kept source", body: "KEPT_BODY" })
    writeSkillFile(directory, "sources/skip", "skipped", { description: "Skipped source", body: "SKIP_BODY" })
    const host = createHost(directory)
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { sources: [{ path: "sources", recursive: true, glob: "keep/**" }] } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    const text = resultText(await runSkill(host, { name: "keep/kept" }))
    expect(text).toContain("KEPT_BODY")
    expect(text).not.toContain("SKIP_BODY")
    await expect(runSkill(host, { name: "skip/skipped" })).rejects.toThrow("not found")
    expect(host.permissionCalls.map((call) => call.resources)).toEqual([["keep/kept"]])
  })

  test("#given a non-recursive skills.sources entry #when a nested skill is requested #then only the direct child resolves", async () => {
    const directory = tempProject()
    writeSkillFile(directory, "sources", "direct", { description: "Direct source", body: "DIRECT_BODY" })
    writeSkillFile(directory, "sources/nested", "deep", { description: "Deep source", body: "DEEP_BODY" })
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith({ skills: { sources: ["sources"] } }))
    onTestFinished(async () => {
      await cleanup?.()
    })

    expect(resultText(await runSkill(host, { name: "direct" }))).toContain("DIRECT_BODY")
    await expect(runSkill(host, { name: "deep" })).rejects.toThrow("not found")
  })

  test("#given a project root markdown skill file #when invoked #then it resolves with V1 root-file semantics", async () => {
    const directory = tempProject()
    const skillFile = writeRootSkillFile(
      directory,
      ".opencode/skills/qa-root-file.md",
      "---\nname: qa-root-file\ndescription: Root markdown skill\n---\nROOT_FILE_BODY\n",
    )
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    const text = resultText(await runSkill(host, { name: "qa-root-file" }))

    expect(text).toContain("## Skill: qa-root-file")
    expect(text).toContain(`**Base directory**: ${dirname(skillFile)}`)
    expect(text).toContain("ROOT_FILE_BODY")
  })

  test("#given a skills.sources markdown file #when invoked #then the file source resolves as a config skill", async () => {
    const directory = tempProject()
    writeRootSkillFile(
      directory,
      "extra/qa-file-source.md",
      "---\nname: qa-file-source\ndescription: File source skill\n---\nFILE_SOURCE_BODY\n",
    )
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith({ skills: { sources: ["extra/qa-file-source.md"] } }))
    onTestFinished(async () => {
      await cleanup?.()
    })

    const text = resultText(await runSkill(host, { name: "qa-file-source" }))

    expect(text).toContain("## Skill: qa-file-source")
    expect(text).toContain("FILE_SOURCE_BODY")
    expect(host.permissionCalls[0]?.resources).toEqual(["qa-file-source"])
  })

  test("#given a configured skills.sources path that is missing #when a skill is invoked #then the missing source is skipped with a log and resolution continues", async () => {
    const directory = tempProject()
    const logFile = join(directory, "missing-source.log")
    _setLoggerForTesting({ filePath: logFile })
    onTestFinished(() => _resetLoggerForTesting())
    const host = createHost(directory)
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({
        skills: {
          sources: ["missing-source-dir"],
          "qa-inline": { description: "Inline", template: "INLINE_BODY" },
        },
      }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    expect(resultText(await runSkill(host, { name: "qa-inline" }))).toContain("INLINE_BODY")
    expect(host.permissionCalls.map((call) => call.resources)).toEqual([["qa-inline"]])
    _flushForTesting()
    const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : ""
    expect(logText).toContain("skill source missing; skipping")
    expect(logText).not.toContain("skill descriptor scan incomplete")
  })

  test("#given a host opencode skills.paths entry that is missing #when a skill is invoked #then the missing host source is skipped and resolution continues", async () => {
    const directory = tempProject()
    const logFile = join(directory, "missing-host-source.log")
    _setLoggerForTesting({ filePath: logFile })
    onTestFinished(() => _resetLoggerForTesting())
    writeRootSkillFile(
      directory,
      ".opencode/opencode.json",
      JSON.stringify({ skills: { paths: ["missing-host-source"] } }),
    )
    const host = createHost(directory)
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-inline": { description: "Inline", template: "INLINE_BODY" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    expect(resultText(await runSkill(host, { name: "qa-inline" }))).toContain("INLINE_BODY")
    expect(host.permissionCalls.map((call) => call.resources)).toEqual([["qa-inline"]])
    _flushForTesting()
    const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : ""
    expect(logText).toContain("skill source missing; skipping")
    expect(logText).not.toContain("skill descriptor scan incomplete")
  })

  test("#given a missing explicit source beside malformed explicit source metadata #when a skill is invoked #then missing is skipped and malformed metadata still fails closed", async () => {
    const directory = tempProject()
    const badFile = writeSkillFile(directory, "sources", "qa-bad-explicit", {
      description: "Bad explicit",
      body: "BAD_EXPLICIT_BODY",
    })
    writeFileSync(badFile, "---\nname: [broken\ndescription: bad\n---\nBAD_EXPLICIT_BODY\n")
    const host = createHost(directory)
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({
        skills: {
          sources: ["missing-source-dir", "sources"],
          "qa-inline": { description: "Inline", template: "INLINE_BODY" },
        },
      }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-inline" })).rejects.toThrow("could not be resolved")
    expect(host.permissionCalls).toHaveLength(0)
    expect(access.bodyReads([badFile])).toBe(0)
  })

  test("#given a non-git project tree #when a skill exists in an ancestor project directory #then project discovery walks ancestors like V1", async () => {
    const env = isolateEnv()
    onTestFinished(env.restore)
    const root = mkdtempSync(join(tmpdir(), "omo-v2-skill-nongit-"))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const workspace = join(root, "workspace")
    const session = join(workspace, "apps", "child")
    mkdirSync(session, { recursive: true })
    writeSkillFile(workspace, ".opencode/skills", "qa-nongit-opencode", {
      description: "Non-git opencode ancestor",
      body: "NONGIT_OPENCODE_BODY",
    })
    writeSkillFile(workspace, ".claude/skills", "qa-nongit-claude", {
      description: "Non-git claude ancestor",
      body: "NONGIT_CLAUDE_BODY",
    })
    writeSkillFile(workspace, ".agents/skills", "qa-nongit-agents", {
      description: "Non-git agents ancestor",
      body: "NONGIT_AGENTS_BODY",
    })
    const host = createHost(session)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    expect(resultText(await runSkill(host, { name: "qa-nongit-opencode" }))).toContain("NONGIT_OPENCODE_BODY")
    expect(resultText(await runSkill(host, { name: "qa-nongit-claude" }))).toContain("NONGIT_CLAUDE_BODY")
    expect(resultText(await runSkill(host, { name: "qa-nongit-agents" }))).toContain("NONGIT_AGENTS_BODY")
    expect(host.permissionCalls.map((call) => call.resources)).toEqual([
      ["qa-nongit-opencode"],
      ["qa-nongit-claude"],
      ["qa-nongit-agents"],
    ])
  })

  test("#given a git project #when a skill exists above the worktree root #then project discovery stops at the worktree root", async () => {
    const env = isolateEnv()
    onTestFinished(env.restore)
    const root = mkdtempSync(join(tmpdir(), "omo-v2-skill-git-bound-"))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const workspace = join(root, "repo")
    const session = join(workspace, "apps", "child")
    mkdirSync(join(workspace, ".git"), { recursive: true })
    mkdirSync(session, { recursive: true })
    writeSkillFile(workspace, ".opencode/skills", "qa-git-inside", {
      description: "Inside worktree",
      body: "GIT_INSIDE_BODY",
    })
    writeSkillFile(root, ".opencode/skills", "qa-git-outside", {
      description: "Outside worktree",
      body: "GIT_OUTSIDE_BODY",
    })
    const host = createHost(session)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    expect(resultText(await runSkill(host, { name: "qa-git-inside" }))).toContain("GIT_INSIDE_BODY")
    await expect(runSkill(host, { name: "qa-git-outside" })).rejects.toThrow("not found")
  })

  test("#given a dangling skill directory entry #when a sibling skill is invoked #then the missing entry is skipped and resolution continues", async () => {
    const directory = tempProject()
    writeSkillFile(directory, ".opencode/skills", "qa-valid-sibling", {
      description: "Valid sibling",
      body: "VALID_SIBLING_BODY",
    })
    const skillRoot = join(directory, ".opencode", "skills")
    const target = join(directory, "dangling-target")
    mkdirSync(target, { recursive: true })
    if (!tryDirectoryLink(target, join(skillRoot, "qa-dangling"))) return
    rmSync(target, { recursive: true, force: true })
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    expect(resultText(await runSkill(host, { name: "qa-valid-sibling" }))).toContain("VALID_SIBLING_BODY")
    expect(host.permissionCalls.map((call) => call.resources)).toEqual([["qa-valid-sibling"]])
  })

  test("#given a project skills.sources path outside the project #when any skill is invoked #then discovery fails closed without permission or body read", async () => {
    const directory = tempProject()
    const outside = mkdtempSync(join(tmpdir(), "omo-v2-skill-source-outside-"))
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }))
    const outsideFile = writeSkillFile(outside, ".", "qa-outside", {
      description: "Outside source",
      body: "OUTSIDE_SOURCE_BODY",
    })
    const host = createHost(directory)
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({
        skills: {
          sources: [outside],
          "qa-inline": { description: "Inline", template: "INLINE_BODY" },
        },
      }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-inline" })).rejects.toThrow("could not be resolved")
    expect(host.permissionCalls).toHaveLength(0)
    expect(access.bodyReads([outsideFile])).toBe(0)
  })

  test("#given a user-origin skills.sources path outside the project #when the skill is invoked #then it resolves and reads its body only after permission", async () => {
    const directory = tempProject()
    const outside = mkdtempSync(join(tmpdir(), "omo-v2-skill-source-user-"))
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }))
    const outsideFile = writeSkillFile(outside, ".", "qa-outside-user", {
      description: "Outside user source",
      body: "OUTSIDE_USER_BODY",
    })
    const config = configWith({ skills: { sources: [outside] } })
    if (!config.skills) throw new Error("skills config missing")
    setSkillSourceProvenance(config.skills, { kind: "user", selectedRoot: directory, projectRoot: directory })
    const host = createHost(directory)
    const access = watchBodyAccess()
    let bodyReadsAtAssert = -1
    host.setPermissionHandler(async () => {
      bodyReadsAtAssert = access.bodyReads([outsideFile])
    })
    const cleanup = await registerSkillTool(host.ctx, config)
    onTestFinished(async () => {
      await cleanup?.()
    })

    const text = resultText(await runSkill(host, { name: "qa-outside-user" }))

    expect(bodyReadsAtAssert).toBe(0)
    expect(text).toContain("OUTSIDE_USER_BODY")
    expect(access.bodyReads([outsideFile])).toBeGreaterThan(0)
    expect(host.permissionCalls).toHaveLength(1)
    expect(host.permissionCalls[0]?.resources).toEqual(["qa-outside-user"])
  })

  test("#given host opencode config skills.paths in project and user config #when invoked #then both config-scope skills resolve", async () => {
    const directory = tempProject()
    const configHome = process.env.XDG_CONFIG_HOME
    if (!configHome) throw new Error("isolated env missing XDG_CONFIG_HOME")
    writeSkillFile(directory, "host-skills", "qa-host-project", {
      description: "Host project skill",
      body: "HOST_PROJECT_BODY",
    })
    writeRootSkillFile(directory, ".opencode/opencode.json", JSON.stringify({ skills: { paths: ["host-skills"] } }))
    const globalSkills = mkdtempSync(join(tmpdir(), "omo-v2-host-global-"))
    onTestFinished(() => rmSync(globalSkills, { recursive: true, force: true }))
    writeSkillFile(globalSkills, ".", "qa-host-global", {
      description: "Host global skill",
      body: "HOST_GLOBAL_BODY",
    })
    writeRootSkillFile(
      join(configHome, "opencode"),
      "opencode.json",
      JSON.stringify({ skills: { paths: [globalSkills] } }),
    )
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    expect(resultText(await runSkill(host, { name: "qa-host-project" }))).toContain("HOST_PROJECT_BODY")
    expect(resultText(await runSkill(host, { name: "qa-host-global" }))).toContain("HOST_GLOBAL_BODY")
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })
    await host.sessions.dispatch("context", event)
    expect(event.tools.skill?.description).toContain("<name>/qa-host-project</name>")
    expect(event.tools.skill?.description).toContain("<name>/qa-host-global</name>")
  })

  test("#given shared bundled skills #when described and invoked #then shared descriptor and body resolve with permission-before-body", async () => {
    const directory = tempProject()
    const sharedFile = join(sharedSkillsRootPath(), "lsp-setup", "SKILL.md")
    const host = createHost(directory)
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })

    await host.sessions.dispatch("context", event)

    expect(event.tools.skill?.description).toContain("<name>/lsp-setup</name>")
    expect(access.bodyReads([sharedFile])).toBe(0)
    const text = resultText(await runSkill(host, { name: "lsp-setup" }))
    expect(text).toContain("## Skill: lsp-setup")
    expect(text).toContain(`**Base directory**: ${dirname(sharedFile)}`)
    expect(access.bodyReads([sharedFile])).toBeGreaterThan(0)
    expect(host.permissionCalls[0]?.resources).toEqual(["lsp-setup"])
  })

  test("#given a project skill with malformed frontmatter #when any skill is invoked #then discovery fails closed without permission or body read", async () => {
    const directory = tempProject()
    const badFile = writeRootSkillFile(
      directory,
      ".opencode/skills/qa-bad/SKILL.md",
      "---\nname: [broken\ndescription: bad\n---\nBAD_BODY_MARKER\n",
    )
    const host = createHost(directory)
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-inline": { description: "Inline", template: "INLINE_BODY" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-inline" })).rejects.toThrow("could not be resolved")
    await expect(runSkill(host, { name: "qa-bad" })).rejects.toThrow("could not be resolved")
    expect(host.permissionCalls).toHaveLength(0)
    expect(access.bodyReads([badFile])).toBe(0)
  })

  test("#given a project skill with non-string owner metadata #when any skill is invoked #then discovery fails closed without permission or body read", async () => {
    const directory = tempProject()
    const badOwnerFile = writeRootSkillFile(
      directory,
      ".opencode/skills/qa-bad-owner/SKILL.md",
      "---\nname: qa-bad-owner\ndescription: Bad owner\nagent: [atlas]\n---\nBAD_OWNER_BODY_MARKER\n",
    )
    const host = createHost(directory)
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-inline": { description: "Inline", template: "INLINE_BODY" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })
    await host.sessions.dispatch("context", event)

    expect(event.tools.skill?.description).not.toContain("qa-bad-owner")
    await expect(runSkill(host, { name: "qa-inline" })).rejects.toThrow("could not be resolved")
    await expect(runSkill(host, { name: "qa-bad-owner" })).rejects.toThrow("could not be resolved")
    expect(host.permissionCalls).toHaveLength(0)
    expect(access.bodyReads([badOwnerFile])).toBe(0)
  })

  test("#given metadata read fails with EACCES #when any skill is invoked #then discovery fails closed without permission or body read", async () => {
    const directory = tempProject()
    const skillFile = writeSkillFile(directory, ".opencode/skills", "qa-eacces", {
      description: "Eacces",
      body: "EACCES_BODY_MARKER",
    })
    const originalOpen = fs.openSync.bind(fs)
    const openSpy = spyOn(fs, "openSync")
    openSpy.mockImplementation(
      unsafeTestValue<typeof fs.openSync>((path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (typeof path === "string" && sameFile(path, skillFile)) {
          throw Object.assign(new Error("EACCES: synthetic metadata denial"), { code: "EACCES" })
        }
        return originalOpen(path, flags, mode)
      }),
    )
    onTestFinished(() => openSpy.mockRestore())
    const host = createHost(directory)
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-inline": { description: "Inline", template: "INLINE_BODY" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-inline" })).rejects.toThrow("could not be resolved")
    expect(host.permissionCalls).toHaveLength(0)
    expect(access.bodyReads([skillFile])).toBe(0)
  })

  test.each(["root", "nested"] as const)(
    "#given a project %s skill link escaping the project #when any skill is invoked #then discovery fails closed without body read",
    async (layout) => {
      const directory = tempProject()
      const outside = mkdtempSync(join(tmpdir(), "omo-v2-skill-link-outside-"))
      onTestFinished(() => rmSync(outside, { recursive: true, force: true }))
      const outsideFile = writeSkillFile(outside, ".", "qa-escape", {
        description: "Escape",
        body: "ESCAPE_BODY_MARKER",
      })
      const opencodeDir = join(directory, ".opencode")
      mkdirSync(opencodeDir, { recursive: true })
      const linkPath = layout === "root" ? join(opencodeDir, "skills") : join(opencodeDir, "skills", "escape")
      if (layout === "nested") mkdirSync(dirname(linkPath), { recursive: true })
      if (!tryDirectoryLink(outside, linkPath)) return
      const host = createHost(directory)
      const access = watchBodyAccess()
      const cleanup = await registerSkillTool(
        host.ctx,
        configWith({ skills: { "qa-inline": { description: "Inline", template: "INLINE_BODY" } } }),
      )
      onTestFinished(async () => {
        await cleanup?.()
      })

      await expect(runSkill(host, { name: "qa-inline" })).rejects.toThrow("could not be resolved")
      expect(host.permissionCalls).toHaveLength(0)
      expect(access.bodyReads([outsideFile])).toBe(0)
    },
  )

  test("#given file skills with frontmatter owner and config owner overlay #when invoked #then permission precedes owner check and denial reads no body", async () => {
    const directory = tempProject()
    const ownedFile = writeSkillFile(directory, ".claude/skills", "qa-file-owned", {
      description: "Owned file skill",
      agent: "atlas",
      body: "OWNED_FILE_BODY",
    })
    const overlayFile = writeSkillFile(directory, ".opencode/skills", "qa-file-overlay", {
      description: "Overlay file skill",
      body: "OVERLAY_FILE_BODY",
    })
    const host = createHost(directory)
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(
      host.ctx,
      configWith({ skills: { "qa-file-overlay": { agent: "oracle" } } }),
    )
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })
    await host.sessions.dispatch("context", event)

    expect(event.tools.skill?.description).not.toContain("<name>/qa-file-owned</name>")
    expect(event.tools.skill?.description).not.toContain("<name>/qa-file-overlay</name>")
    await expect(runSkill(host, { name: "qa-file-owned" }, { agent: "sisyphus" })).rejects.toThrow(
      'Skill "qa-file-owned" is restricted to agent "atlas"',
    )
    expect(host.permissionCalls).toHaveLength(1)
    expect(host.permissionCalls[0]?.resources).toEqual(["qa-file-owned"])
    expect(access.bodyReads([ownedFile])).toBe(0)
    expect(resultText(await runSkill(host, { name: "qa-file-owned" }, { agent: "atlas" }))).toContain("OWNED_FILE_BODY")
    expect(access.bodyReads([ownedFile])).toBeGreaterThan(0)
    await expect(runSkill(host, { name: "qa-file-overlay" }, { agent: "sisyphus" })).rejects.toThrow(
      'Skill "qa-file-overlay" is restricted to agent "oracle"',
    )
    expect(access.bodyReads([overlayFile])).toBe(0)
  })

  test("#given a file skill disabled by config #when invoked #then it is suppressed without permission or body read", async () => {
    const directory = tempProject()
    const skillFile = writeSkillFile(directory, ".opencode/skills", "qa-file-disabled", {
      description: "Disabled file skill",
      body: "DISABLED_FILE_BODY",
    })
    const host = createHost(directory)
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(host.ctx, configWith({ disabled_skills: ["qa-file-disabled"] }))
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-file-disabled" })).rejects.toThrow("not found")
    expect(host.permissionCalls).toHaveLength(0)
    expect(access.bodyReads([skillFile])).toBe(0)
  })

  test("#given a file skills enable allowlist #when listed and invoked #then only allowed names resolve", async () => {
    const directory = tempProject()
    const enabledFile = writeSkillFile(directory, ".opencode/skills", "qa-file-enabled", {
      description: "Enabled file skill",
      body: "ENABLED_FILE_BODY",
    })
    const excludedFile = writeSkillFile(directory, ".opencode/skills", "qa-file-excluded", {
      description: "Excluded file skill",
      body: "EXCLUDED_FILE_BODY",
    })
    const host = createHost(directory)
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(host.ctx, configWith({ skills: { enable: ["qa-file-enabled"] } }))
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })
    await host.sessions.dispatch("context", event)

    expect(event.tools.skill?.description).toContain("<name>/qa-file-enabled</name>")
    expect(event.tools.skill?.description).not.toContain("<name>/qa-file-excluded</name>")
    await expect(runSkill(host, { name: "qa-file-excluded" })).rejects.toThrow("not found")
    expect(access.bodyReads([excludedFile])).toBe(0)
    expect(resultText(await runSkill(host, { name: "qa-file-enabled" }))).toContain("ENABLED_FILE_BODY")
    expect(access.bodyReads([enabledFile])).toBeGreaterThan(0)
  })

  test("#given a project file skill changes while permission is pending #when allowed #then stale fails without reading the changed body", async () => {
    const directory = tempProject()
    const skillFile = writeSkillFile(directory, ".opencode/skills", "qa-file-changing", {
      description: "Changing file skill",
      body: "BEFORE_FILE_MARKER",
    })
    const host = createHost(directory)
    const access = watchBodyAccess()
    host.setPermissionHandler(async () => {
      writeFileSync(skillFile, "---\nname: qa-file-changing\ndescription: Changed\n---\nAFTER_FILE_CHANGED_MARKER\n")
    })
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-file-changing" })).rejects.toThrow("changed during authorization")
    expect(host.permissionCalls).toHaveLength(1)
    expect(access.bodyReads([skillFile])).toBe(0)
  })

  test("#given allowed, denied and unrelated file skills #when one is allowed #then only the allowed body is read", async () => {
    const directory = tempProject()
    const allowedFile = writeSkillFile(directory, ".opencode/skills", "qa-file-allowed", {
      description: "Allowed file",
      body: "ALLOWED_FILE_BODY",
    })
    const deniedFile = writeSkillFile(directory, ".opencode/skills", "qa-file-denied", {
      description: "Denied file",
      body: "DENIED_FILE_BODY",
    })
    const unrelatedFile = writeSkillFile(directory, ".opencode/skills", "qa-file-unrelated", {
      description: "Unrelated file",
      body: "UNRELATED_FILE_BODY",
    })
    const host = createHost(directory, {
      permission: async (input) => {
        if (Array.isArray(input.resources) && input.resources.includes("qa-file-denied")) {
          throw new Error("Permission denied: skill")
        }
      },
    })
    const access = watchBodyAccess()
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "qa-file-denied" })).rejects.toThrow("Permission denied: skill")
    expect(access.bodyReads([deniedFile])).toBe(0)
    expect(resultText(await runSkill(host, { name: "qa-file-allowed" }))).toContain("ALLOWED_FILE_BODY")
    expect(access.bodyReads([allowedFile])).toBeGreaterThan(0)
    expect(access.bodyReads([deniedFile])).toBe(0)
    expect(access.bodyReads([unrelatedFile])).toBe(0)
  })
})

describe("OpenCode 2 preview skill tool commands", () => {
  test("#given a project command #when invoked with user_message #then V1 command output and substitutions are returned without permission assert", async () => {
    const directory = tempProject()
    const commandFile = writeRootSkillFile(
      directory,
      ".opencode/commands/qa-cmd.md",
      "---\ndescription: QA project command\nargument-hint: <target>\n---\nEcho ${user_message} and $ARGUMENTS.\n",
    )
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    const result = await runSkill(host, { name: "qa-cmd", user_message: "ship it" })
    const text = resultText(result)

    expect(text).toContain("# /qa-cmd Command")
    expect(text).toContain("**Description**: QA project command")
    expect(text).toContain("**Usage**: /qa-cmd <target>")
    expect(text).toContain("**Arguments**: ship it")
    expect(text).toContain("**Scope**: opencode-project")
    expect(text).toContain("Echo ship it and ship it.")
    expect(result).toMatchObject({ output: { directory: dirname(commandFile), content: text } })
    expect(host.permissionCalls).toHaveLength(0)

    const unsubstituted = resultText(await runSkill(host, { name: "/qa-cmd" }))
    expect(unsubstituted).toContain("${user_message}")
    expect(unsubstituted).toContain("$ARGUMENTS")
  })

  test("#given a builtin command without a same-name skill #when invoked #then V1 builtin command output is returned", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    const text = resultText(await runSkill(host, { name: "goal", user_message: "Ship it" }))

    expect(text).toContain("# /goal Command")
    expect(text).toContain("**Arguments**: Ship it")
    expect(text).toContain("**Scope**: builtin")
    expect(text).toContain("<user-task>\nShip it\n</user-task>")
    expect(host.permissionCalls).toHaveLength(0)
  })

  test("#given project and user command sources share a name #when invoked #then the higher-priority V1 command wins", async () => {
    const directory = tempProject()
    writeRootSkillFile(
      directory,
      ".claude/commands/qa-command-prio.md",
      "---\ndescription: Claude project command\n---\nCLAUDE_COMMAND_BODY\n",
    )
    writeRootSkillFile(
      directory,
      ".opencode/commands/qa-command-prio.md",
      "---\ndescription: Opencode project command\n---\nOPENCODE_COMMAND_LOSER_BODY\n",
    )
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    const text = resultText(await runSkill(host, { name: "qa-command-prio" }))
    expect(text).toContain("CLAUDE_COMMAND_BODY")
    expect(text).toContain("**Scope**: project")
    expect(text).not.toContain("OPENCODE_COMMAND_LOSER_BODY")
  })

  test("#given disabled_commands #when described and invoked #then only builtin command names are suppressed", async () => {
    const directory = tempProject()
    writeRootSkillFile(
      directory,
      ".opencode/commands/qa-keep-command.md",
      "---\ndescription: Keep command\n---\nKEEP_COMMAND_BODY\n",
    )
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith({ disabled_commands: ["goal"] }))
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })
    await host.sessions.dispatch("context", event)

    expect(event.tools.skill?.description).toContain("<name>/qa-keep-command</name>")
    expect(event.tools.skill?.description).not.toContain("<name>/goal</name>")
    await expect(runSkill(host, { name: "goal" })).rejects.toThrow("not found")
    expect(resultText(await runSkill(host, { name: "qa-keep-command" }))).toContain("KEEP_COMMAND_BODY")
  })

  test("#given an unknown name with a command partial match #when invoked #then V1 wording includes slash-prefixed command names", async () => {
    const directory = tempProject()
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })

    await expect(runSkill(host, { name: "hand" })).rejects.toThrow(
      'Skill or command "hand" not found. Did you mean: /handoff?',
    )
    await expect(runSkill(host, { name: "missing" })).rejects.toThrow(
      /Skill or command "missing" not found\. Available: .*\/goal/,
    )
  })

  test("#given context description #when commands are available #then command items are listed with V1 formatting", async () => {
    const directory = tempProject()
    writeRootSkillFile(
      directory,
      ".opencode/commands/qa-described-command.md",
      "---\ndescription: Described project command\nargument-hint: <arg>\n---\nDESCRIBED_COMMAND_BODY\n",
    )
    const host = createHost(directory)
    const cleanup = await registerSkillTool(host.ctx, configWith())
    onTestFinished(async () => {
      await cleanup?.()
    })
    const event = contextEvent("sisyphus", { description: "native", input: { type: "object" } })

    await host.sessions.dispatch("context", event)

    const description = event.tools.skill?.description ?? ""
    expect(description).toContain("<name>/qa-described-command</name>")
    expect(description).toContain("Described project command")
    expect(description).toContain("<argument><arg></argument>")
    expect(description).toContain("<name>/goal</name>")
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
