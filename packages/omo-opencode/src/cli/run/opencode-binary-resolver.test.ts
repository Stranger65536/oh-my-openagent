/// <reference types="bun-types" />

import { describe, expect, it } from "bun:test"
import { delimiter, join, posix, win32 } from "node:path"
import {
  buildPathWithBinaryFirst,
  collectCandidateBinaryPaths,
  findWorkingOpencodeBinary,
  withWorkingOpencodePath,
} from "./opencode-binary-resolver"

describe("collectCandidateBinaryPaths", () => {
  it("includes Bun.which results first and removes duplicates", () => {
    // given
    const pathEnv = ["/bad", "/good"].join(posix.delimiter)
    const which = (command: string): string | undefined => {
      if (command === "opencode") return "/bad/opencode"
      return undefined
    }

    // when
    const candidates = collectCandidateBinaryPaths(pathEnv, which, "darwin")

    // then
    expect(candidates[0]).toBe("/bad/opencode")
    expect(candidates).toContain("/good/opencode")
    expect(candidates.filter((candidate) => candidate === "/bad/opencode")).toHaveLength(1)
  })

  it("uses target Windows PATH rules when the target platform is Windows", () => {
    // given
    const pathEnv = ["C:\\bad", "C:\\good"].join(win32.delimiter)
    const which = (): undefined => undefined

    // when
    const candidates = collectCandidateBinaryPaths(pathEnv, which, "win32")

    // then
    expect(candidates).toContain(win32.join("C:\\good", "opencode.exe"))
  })
})

describe("findWorkingOpencodeBinary", () => {
  it("returns the first runnable candidate", async () => {
    // given
    const pathEnv = ["/bad", "/good"].join(posix.delimiter)
    const which = (command: string): string | undefined => {
      if (command === "opencode") return "/bad/opencode"
      return undefined
    }
    const probe = async (binaryPath: string) => binaryPath === "/good/opencode" ? "2.5.1" : undefined

    // when
    const resolved = await findWorkingOpencodeBinary(pathEnv, { probe, which, platform: "darwin" })

    // then
    expect(resolved).toEqual({ path: "/good/opencode", version: "2.5.1" })
  })

  it("skips a candidate that cannot be spawned", async () => {
    // given
    const binaryPath = join("/definitely-missing", "opencode")

    // when
    const resolved = await findWorkingOpencodeBinary("", { which: () => binaryPath })

    // then
    expect(resolved).toBeUndefined()
  })
})

describe("buildPathWithBinaryFirst", () => {
  it("prepends the binary directory and avoids duplicate entries", () => {
    // given
    const binaryPath = "/good/opencode"
    const pathEnv = ["/bad", "/good", "/other"].join(delimiter)

    // when
    const updated = buildPathWithBinaryFirst(pathEnv, binaryPath)

    // then
    expect(updated).toBe(["/good", "/bad", "/other"].join(delimiter))
  })
})

describe("withWorkingOpencodePath", () => {
  it("temporarily updates PATH while starting the server", async () => {
    // given
    const originalPath = process.env.PATH
    process.env.PATH = ["/bad", "/other"].join(delimiter)
    const finder = async () => ({ path: "/good/opencode", version: "2.5.1" })
    let observedPath = ""

    // when
    await withWorkingOpencodePath(async () => {
      observedPath = process.env.PATH ?? ""
    }, undefined, finder)

    // then
    expect(observedPath).toBe(["/good", "/bad", "/other"].join(delimiter))
    expect(process.env.PATH).toBe(["/bad", "/other"].join(delimiter))
    process.env.PATH = originalPath
  })

  it("restores PATH when server startup fails", async () => {
    // given
    const originalPath = process.env.PATH
    process.env.PATH = ["/bad", "/other"].join(delimiter)
    const finder = async () => ({ path: join("/good", "opencode"), version: "2.5.1" })

    // when
    let thrown: Error | undefined
    try {
      await withWorkingOpencodePath(async () => {
        throw new Error("boom")
      }, undefined, finder)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      thrown = error
    }

    // then
    expect(thrown?.message).toBe("boom")
    expect(process.env.PATH).toBe(["/bad", "/other"].join(delimiter))
    process.env.PATH = originalPath
  })
})
