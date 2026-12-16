/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { PACKAGE_NAME } from "../constants"
import { findPluginEntry } from "./plugin-entry"
import { LEGACY_PLUGIN_NAME, PLUGIN_NAME } from "../../../shared/plugin-identity"

type PluginEntryResult = {
  entry: string
  isPinned: boolean
  pinnedVersion: string | null
  configPath: string
} | null

function normalizePathForAssertion(filePath: string): string {
  return filePath.replaceAll("\\", "/").replaceAll("/private/var/", "/var/")
}

function runFindPluginEntry(
  directory: string,
  envOverrides: Record<string, string | undefined> = {},
): PluginEntryResult {
  const originalEnvironment = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(envOverrides)) {
    originalEnvironment.set(key, process.env[key])
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }

  try {
    return findPluginEntry(directory)
  } finally {
    for (const [key, value] of originalEnvironment) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

describe("findPluginEntry", () => {
  let temporaryDirectory: string
  let configPath: string
  let originalConfigDir: string | undefined

  beforeEach(() => {
    originalConfigDir = process.env.OPENCODE_CONFIG_DIR
    temporaryDirectory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omo-plugin-entry-test-")))
    const emptyConfigDirectory = path.join(temporaryDirectory, "empty-config")
    fs.mkdirSync(emptyConfigDirectory, { recursive: true })
    process.env.OPENCODE_CONFIG_DIR = emptyConfigDirectory

    const opencodeDirectory = path.join(temporaryDirectory, ".opencode")
    fs.mkdirSync(opencodeDirectory, { recursive: true })
    configPath = path.join(opencodeDirectory, "opencode.json")
  })

  afterEach(() => {
    if (originalConfigDir === undefined) {
      delete process.env.OPENCODE_CONFIG_DIR
    } else {
      process.env.OPENCODE_CONFIG_DIR = originalConfigDir
    }
    fs.rmSync(temporaryDirectory, { recursive: true, force: true })
  })

  test("returns unpinned for bare package name", async () => {
    // #given plugin is configured without a tag
    fs.writeFileSync(configPath, JSON.stringify({ plugin: [PACKAGE_NAME] }))

    // #when plugin entry is detected
    const result = runFindPluginEntry(temporaryDirectory)

    // #then entry is not pinned
    expect(result).not.toBeNull()
    expect(result?.isPinned).toBe(false)
    expect(result?.pinnedVersion).toBeNull()
  })

  test("returns unpinned for latest dist-tag", async () => {
    // #given plugin is configured with latest dist-tag
    fs.writeFileSync(configPath, JSON.stringify({ plugin: [`${PACKAGE_NAME}@latest`] }))

    // #when plugin entry is detected
    const result = runFindPluginEntry(temporaryDirectory)

    // #then latest is treated as channel, not pin
    expect(result).not.toBeNull()
    expect(result?.isPinned).toBe(false)
    expect(result?.pinnedVersion).toBe("latest")
  })

  test("returns unpinned for beta dist-tag", async () => {
    // #given plugin is configured with beta dist-tag
    fs.writeFileSync(configPath, JSON.stringify({ plugin: [`${PACKAGE_NAME}@beta`] }))

    // #when plugin entry is detected
    const result = runFindPluginEntry(temporaryDirectory)

    // #then beta is treated as channel, not pin
    expect(result).not.toBeNull()
    expect(result?.isPinned).toBe(false)
    expect(result?.pinnedVersion).toBe("beta")
  })

  test("returns pinned for explicit semver", async () => {
    // #given plugin is configured with explicit version
    fs.writeFileSync(configPath, JSON.stringify({ plugin: [`${PACKAGE_NAME}@3.5.2`] }))

    // #when plugin entry is detected
    const result = runFindPluginEntry(temporaryDirectory)

    // #then explicit semver is treated as pin
    expect(result).not.toBeNull()
    expect(result?.isPinned).toBe(true)
    expect(result?.pinnedVersion).toBe("3.5.2")
  })

  test("finds preferred plugin entry", async () => {
    // #given preferred plugin entry is configured
    fs.writeFileSync(configPath, JSON.stringify({ plugin: [PLUGIN_NAME] }))

    // #when plugin entry is detected
    const result = runFindPluginEntry(temporaryDirectory)

    // #then preferred entry is returned
    expect(result?.entry).toBe(PLUGIN_NAME)
    expect(result?.isPinned).toBe(false)
    expect(result?.pinnedVersion).toBeNull()
  })

  test("finds legacy plugin entry", async () => {
    // #given legacy plugin entry is configured
    fs.writeFileSync(configPath, JSON.stringify({ plugin: [LEGACY_PLUGIN_NAME] }))

    // #when plugin entry is detected
    const result = runFindPluginEntry(temporaryDirectory)

    // #then legacy entry is returned
    expect(result?.entry).toBe(LEGACY_PLUGIN_NAME)
    expect(result?.isPinned).toBe(false)
    expect(result?.pinnedVersion).toBeNull()
  })

  test("finds preferred plugin entry with pinned version", async () => {
    // #given preferred plugin entry includes semver version
    fs.writeFileSync(configPath, JSON.stringify({ plugin: [`${PLUGIN_NAME}@3.15.0`] }))

    // #when plugin entry is detected
    const result = runFindPluginEntry(temporaryDirectory)

    // #then preferred versioned entry is returned
    expect(result?.entry).toBe(`${PLUGIN_NAME}@3.15.0`)
    expect(result?.isPinned).toBe(true)
    expect(result?.pinnedVersion).toBe("3.15.0")
  })

  test("returns null for unrelated plugin entry", async () => {
    // #given unrelated plugin entry is configured
    fs.writeFileSync(configPath, JSON.stringify({ plugin: ["some-other-plugin"] }))

    // #when plugin entry is detected
    const result = runFindPluginEntry(temporaryDirectory)

    // #then no matching entry is returned
    expect(result).toBeNull()
  })

  test.each([
    ["oh-my-openagent", "oh-my-openagent", false, null],
    ["oh-my-opencode@beta", "oh-my-opencode@beta", false, "beta"],
    ["oh-my-openagent@^5.1.0", "oh-my-openagent@^5.1.0", false, "^5.1.0"],
    ["oh-my-openagent@5.1.0", "oh-my-openagent@5.1.0", true, "5.1.0"],
    [
      { package: "oh-my-opencode@5.1.0-beta.2+build", options: { fixture: "ignored" } },
      "oh-my-opencode@5.1.0-beta.2+build",
      true,
      "5.1.0-beta.2+build",
    ],
  ])("recognizes native entry %j with the existing pin semantics", (native, entry, isPinned, pinnedVersion) => {
    fs.writeFileSync(configPath, JSON.stringify({ plugins: [native] }))

    expect(runFindPluginEntry(temporaryDirectory)).toEqual({ entry, isPinned, pinnedVersion, configPath })
  })

  test("ignores native lookalikes, source specifiers, and malformed options before a supported entry", () => {
    const entry = "oh-my-openagent@5.1.0"
    fs.writeFileSync(configPath, JSON.stringify({
      plugins: [
        "oh-my-openagent-extra@9.0.0",
        "@example/oh-my-openagent@9.0.0",
        "oh-my-openagent@https://example.invalid/plugin.tgz",
        "oh-my-openagent@npm:another-package@9.0.0",
        "oh-my-openagent@fixture.tgz",
        "oh-my-openagent@..",
        { package: "oh-my-openagent@9.0.0", options: [] },
        { package: entry },
      ],
    }))

    expect(runFindPluginEntry(temporaryDirectory)?.entry).toBe(entry)
  })

  test("keeps legacy entries first within a file and project configs before the user config", () => {
    const userConfigPath = path.join(process.env.OPENCODE_CONFIG_DIR!, "opencode.json")
    fs.writeFileSync(userConfigPath, JSON.stringify({ plugin: ["oh-my-opencode@3.0.0"] }))
    fs.writeFileSync(configPath, JSON.stringify({
      plugins: ["oh-my-openagent@2.0.0"],
      plugin: ["oh-my-opencode@1.0.0"],
    }))

    expect(runFindPluginEntry(temporaryDirectory)?.pinnedVersion).toBe("1.0.0")

    fs.writeFileSync(configPath, JSON.stringify({
      plugin: ["another-plugin"],
      plugins: ["oh-my-openagent@2.0.0"],
    }))
    expect(runFindPluginEntry(temporaryDirectory)?.pinnedVersion).toBe("2.0.0")
  })

  test("falls back to the user pin when a legacy tuple precedes a project dist tag", () => {
    const userConfigPath = path.join(temporaryDirectory, "empty-config", "opencode.json")
    fs.writeFileSync(userConfigPath, JSON.stringify({ plugin: ["oh-my-opencode@3.0.0"] }))
    fs.writeFileSync(configPath, JSON.stringify({
      plugin: [["some-plugin", {}], "oh-my-openagent@beta"],
    }))

    expect(runFindPluginEntry(temporaryDirectory)).toEqual({
      entry: "oh-my-opencode@3.0.0",
      configPath: userConfigPath,
      isPinned: true,
      pinnedVersion: "3.0.0",
    })
  })

  test("uses the project's native exact pin when a legacy tuple stops the legacy scan", () => {
    const userConfigPath = path.join(temporaryDirectory, "empty-config", "opencode.json")
    fs.writeFileSync(userConfigPath, JSON.stringify({ plugin: ["oh-my-opencode@latest"] }))
    fs.writeFileSync(configPath, JSON.stringify({
      plugin: [["some-plugin", {}], "oh-my-openagent@beta"],
      plugins: [{ package: "oh-my-openagent@5.1.0", options: {} }],
    }))

    expect(runFindPluginEntry(temporaryDirectory)).toEqual({
      entry: "oh-my-openagent@5.1.0",
      configPath,
      isPinned: true,
      pinnedVersion: "5.1.0",
    })
  })

  test("reads user config from profile dir even when OPENCODE_CONFIG_DIR changes after import", async () => {
    // #given profile-specific user config after module import
    const profileConfigDir = path.join(temporaryDirectory, "profiles", "today")
    fs.mkdirSync(profileConfigDir, { recursive: true })
    fs.writeFileSync(path.join(profileConfigDir, "opencode.json"), JSON.stringify({ plugin: [`${PACKAGE_NAME}@beta`] }))

    // #when plugin entry is detected
    const result = runFindPluginEntry(path.join(temporaryDirectory, "workspace"), {
      OPENCODE_CONFIG_DIR: profileConfigDir,
    })

    // #then profile dir is respected
    expect(result).not.toBeNull()
    expect(normalizePathForAssertion(result?.configPath ?? "")).toBe(
      normalizePathForAssertion(path.join(profileConfigDir, "opencode.json")),
    )
    expect(result?.pinnedVersion).toBe("beta")
  })
})
