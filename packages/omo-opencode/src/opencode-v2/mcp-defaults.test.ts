import { expect, onTestFinished, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { createMcpTestHost } from "./mcp-test-host"
import { opencodeV2Server } from "./server-entry"
import { createSessionHookTestHost } from "./session-hook-test-host"
import { createToolHookTestHost } from "./tool-hook-test-host"

function fixture({
  native,
  options = { experimentalV2: true },
}: {
  native?: Parameters<typeof createMcpTestHost>[0]
  options?: Plugin.Context["options"]
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-mcp-"))
  const configDir = join(directory, ".omo")
  const configFile = join(configDir, "omo.json")
  mkdirSync(configDir)
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))

  const host = createMcpTestHost(native)
  const context = {
    app: { version: "2.5.1" },
    options,
    location: { directory },
    mcp: host.mcp,
    tool: createToolHookTestHost().tool,
    session: createSessionHookTestHost().session,
    agent: { async transform() { return { async dispose() {} } } },
    model: {
      async list() { return { data: [] } },
      async default() { return { data: undefined } },
    },
    event: { async *subscribe() { yield* [] } },
  } as Plugin.Context

  return {
    ...host,
    write(config: unknown = {}) {
      writeFileSync(configFile, JSON.stringify({ "[opencode]": config }))
    },
    async setup() {
      const cleanup = await opencodeV2Server.setup(context)
      let dispose = cleanup
      const stop = async () => {
        const active = dispose
        dispose = undefined
        await active?.()
      }
      onTestFinished(stop)
      return stop
    },
  }
}

const nativeEnabled = {
  type: "remote", url: "http://127.0.0.1:1001/native", oauth: false, disabled: false, headers: { "x-source": "native" },
} as const
const nativeDisabled = { type: "local", command: ["fixture", "mcp"], disabled: true } as const
const companion = { type: "remote", url: "http://127.0.0.1:1002/companion", disabled: false } as const

test("adds only missing remote MCP defaults while existing native rows remain intact", async () => {
  // given
  const host = fixture({ native: { websearch: nativeEnabled, context7: nativeDisabled } })
  host.write()

  // when
  const stop = await host.setup()

  // then
  expect(host.snapshot()).toEqual({
    websearch: nativeEnabled,
    context7: nativeDisabled,
    grep_app: { type: "remote", url: "https://mcp.grep.app", disabled: false, oauth: false },
  })
  await stop()
  expect(host.snapshot()).toEqual({ websearch: nativeEnabled, context7: nativeDisabled })
})

test.each([true, false])("keeps a companion in either order during preview reload (companion first: %s)", async (first) => {
  // given
  const host = fixture({ native: { websearch: nativeEnabled, context7: nativeDisabled } })
  const otherLocation = fixture()
  const addCompanion = () => host.mcp.transform((editor) => editor.set("context7", companion))
  if (first) await addCompanion()
  host.write()
  otherLocation.write()

  // when
  const stop = await host.setup()
  if (!first) await addCompanion()
  await otherLocation.setup()

  // then
  expect(host.snapshot()).toMatchObject({ websearch: nativeEnabled, context7: companion, grep_app: { type: "remote" } })
  expect(otherLocation.snapshot().context7).toMatchObject({ type: "remote", url: "https://mcp.context7.com/mcp" })

  await stop()
  expect(host.snapshot()).toEqual({ websearch: nativeEnabled, context7: companion })
  host.write({ disabled_mcps: ["websearch", "context7", "grep_app"] })
  await host.setup()
  expect(host.snapshot()).toEqual({ websearch: nativeEnabled, context7: companion })
  expect(otherLocation.snapshot().grep_app).toMatchObject({ type: "remote", url: "https://mcp.grep.app" })
})

test.each([
  { label: "preview off", options: { experimentalV2: false }, config: {} },
  { label: "preview unset", options: {}, config: {} },
  { label: "invalid OmO config", options: { experimentalV2: true }, config: { disabled_mcps: "websearch" } },
])("leaves only native rows with $label", async ({ options, config }) => {
  // given
  const host = fixture({ options, native: { websearch: nativeEnabled } })
  host.write(config)

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual({ websearch: nativeEnabled })
})

test.each([
  { label: "Exa needs no key", provider: "exa", key: undefined, url: "https://mcp.exa.ai/mcp?tools=web_search_exa" },
  { label: "Exa forwards an optional key", provider: "exa", key: "synthetic-exa-key", url: "https://mcp.exa.ai/mcp?tools=web_search_exa" },
  { label: "Tavily is skipped without a key", provider: "tavily", key: undefined, url: undefined },
  { label: "Tavily uses its required key", provider: "tavily", key: "synthetic-tavily-key", url: "https://mcp.tavily.com/mcp/" },
])("builds websearch with V1 provider settings: $label", async ({ provider, key, url }) => {
  // given
  const env = provider === "exa" ? "EXA_API_KEY" : "TAVILY_API_KEY"
  if (key === undefined) delete process.env[env]
  else process.env[env] = key
  const host = fixture()
  host.write({ websearch: { provider }, disabled_mcps: ["context7", "grep_app"] })

  // when
  await host.setup()

  // then
  expect(host.snapshot()).toEqual(url === undefined ? {} : {
    websearch: {
      type: "remote", url, disabled: false, oauth: false,
      ...(key === undefined ? {} : { headers: { Authorization: `Bearer ${key}` } }),
    },
  })
})
