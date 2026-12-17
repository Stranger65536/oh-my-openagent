import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SkillDefinition } from "../../../types"
import { configEntryToLoadedSkill } from "./config-skill-entry-loader"

describe("configEntryToLoadedSkill frontmatter metadata fallback", () => {
  let fixtureRoot = ""
  let configDir = ""

  beforeAll(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), "config-skill-entry-loader-metadata-"))
    configDir = join(fixtureRoot, "config")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, "ownerless-skill.md"),
      ["---", "agent: atlas", "description: Frontmatter description", "---", "Ownerless body"].join("\n"),
      "utf8",
    )
  })

  afterAll(() => {
    rmSync(fixtureRoot, { recursive: true, force: true })
  })

  test("uses frontmatter agent and description fallback for ownerless from entries", () => {
    //#given
    const entry: SkillDefinition = { from: "./ownerless-skill.md" }

    //#when
    const loaded = configEntryToLoadedSkill("ownerless-skill", entry, configDir)

    //#then
    expect(loaded?.definition.agent).toBe("atlas")
    expect(loaded?.definition.description).toBe("(config - Skill) Frontmatter description")
  })

  test("keeps explicit config agent and description ahead of frontmatter metadata", () => {
    //#given
    const entry: SkillDefinition = {
      from: "./ownerless-skill.md",
      agent: "sisyphus",
      description: "Config description",
    }

    //#when
    const loaded = configEntryToLoadedSkill("ownerless-skill", entry, configDir)

    //#then
    expect(loaded?.definition.agent).toBe("sisyphus")
    expect(loaded?.definition.description).toBe("(config - Skill) Config description")
  })
})
