import { expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { version as installedVersion } from "../../../../../package.json"
import { getLocalVersion } from "./get-local-version"

test.each([
  { pinnedVersion: installedVersion, status: "pinned" },
  { pinnedVersion: "1.2.3", status: "pinned-mismatch" },
])("reports $status for a native exact pin without fetching", async ({ pinnedVersion, status }) => {
  // given
  const directory = mkdtempSync(join(tmpdir(), "omo-local-version-"))
  const fetcher = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"))
  const output = spyOn(console, "log").mockImplementation(() => {})
  try {
    const configDir = join(directory, ".opencode")
    mkdirSync(configDir)
    const entry = {
      package: `oh-my-openagent@${pinnedVersion}`,
      options: { directory: "C:\\", url: "https://example.invalid" },
    }
    writeFileSync(join(configDir, "opencode.jsonc"), `{
      // Native OpenCode 2 plugin registration
      "plugins": [${JSON.stringify(entry)}],
    }`)

    // when
    const exitCode = await getLocalVersion({ directory, json: true })

    // then
    expect(fetcher).not.toHaveBeenCalled()
    expect(exitCode).toBe(0)
    expect(output).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toEqual({
      currentVersion: installedVersion,
      latestVersion: null,
      isUpToDate: false,
      isLocalDev: false,
      isPinned: true,
      pinnedVersion,
      status,
    })
  } finally {
    output.mockRestore()
    fetcher.mockRestore()
    rmSync(directory, { recursive: true, force: true })
  }
})
