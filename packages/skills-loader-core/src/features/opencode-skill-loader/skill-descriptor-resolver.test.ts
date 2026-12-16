import { describe, expect, it } from "bun:test"
import {
  loadAuthorizedSkill,
  resolveSkillDescriptor,
  type SkillDescriptor,
  type SkillDescriptorRow,
  type SkillDescriptorSnapshot,
} from "./skill-descriptor-resolver"

function descriptor(name: string, fields: Partial<Omit<SkillDescriptor, "name">> = {}): SkillDescriptor {
  return { name, kind: "discovered", scope: "project", sourceId: name, revision: "r1", ...fields }
}

function snapshot(
  rows: readonly SkillDescriptorRow[],
  options: Partial<SkillDescriptorSnapshot> = {},
): SkillDescriptorSnapshot {
  return {
    location: "project-a",
    generation: "g1",
    base: { complete: true, rows },
    native: { complete: true, rows: [] },
    ...options,
  }
}

function inMemorySource(initial: SkillDescriptorSnapshot | undefined) {
  let current = initial
  const reads: string[] = []
  return {
    reads,
    replace: (next: SkillDescriptorSnapshot) => {
      current = next
    },
    readSnapshot: () => current,
    loadBody({ descriptor }: { descriptor: SkillDescriptor }) {
      reads.push(descriptor.sourceId)
      return `Body of ${descriptor.sourceId}`
    },
  }
}

const request = { name: "/Lint", location: "project-a", agent: "atlas" }

describe("descriptor-only selection", () => {
  for (const [name, names, winner] of [
    ["GIT-MASTER", ["git", "git-master"], "git-master"],
    ["git-master", ["git", "nested/git-master"], "git"],
    ["/LINT", ["Tools/Lint"], "Tools/Lint"],
    ["tools/lint", ["Tools/Lint", "Other/Lint"], "Tools/Lint"],
    ["lint", ["Lint", "lint", "Tools/Lint"], "Lint"],
  ] as const) {
    it(`selects ${winner} for ${name} in ${names.join(", ")}`, () => {
      const current = snapshot(names.map((candidate) => descriptor(candidate)))

      expect(resolveSkillDescriptor(current, name)).toMatchObject({ kind: "selected", descriptor: { name: winner } })
    })
  }

  it("orders config sources and scopes, keeps the first equal-rank filesystem row, then applies exact owner overlays", () => {
    const host = descriptor("config-only", { kind: "host-path", scope: "config", sourceId: "host/file" })
    const from = descriptor("config-key", {
      kind: "config-entry",
      scope: "config",
      owner: "hephaestus",
      sourceId: "other-name.md",
    })
    const first = descriptor("lint", { scope: "opencode-project", sourceId: "first" })
    const current = snapshot(
      [
        descriptor("config-only", { kind: "omo-path", scope: "config" }),
        host,
        from,
        { kind: "ineligible", name: "lint" },
        first,
        descriptor("lint", { scope: "opencode-project", sourceId: "second" }),
        descriptor("lint", { scope: "project" }),
        descriptor("lint", { kind: "config-entry", scope: "config", sourceId: "inline" }),
        descriptor("lint", { kind: "builtin", scope: "builtin" }),
      ],
      {
        ownerOverrides: new Map([
          ["lint", "atlas"],
          ["CONFIG-KEY", "other"],
        ]),
      },
    )

    expect(resolveSkillDescriptor(current, "config-only")).toEqual({ kind: "selected", descriptor: host })
    expect(resolveSkillDescriptor(current, "config-key")).toEqual({ kind: "selected", descriptor: from })
    expect(resolveSkillDescriptor(current, "other-name")).toEqual({ kind: "proven-miss" })
    expect(resolveSkillDescriptor(current, "lint")).toEqual({
      kind: "selected",
      descriptor: { ...first, owner: "atlas" },
    })
  })

  it("keeps config entries over same-scope paths and builtins over equal-rank shared rows", () => {
    const inline = descriptor("inline", { kind: "config-entry", scope: "config" })
    const builtin = descriptor("built", { kind: "builtin", scope: "builtin" })
    const current = snapshot([
      descriptor("inline", { kind: "host-path", scope: "config" }),
      inline,
      descriptor("built", { scope: "shared" }),
      builtin,
    ])

    expect(resolveSkillDescriptor(current, "inline")).toEqual({ kind: "selected", descriptor: inline })
    expect(resolveSkillDescriptor(current, "built")).toEqual({ kind: "selected", descriptor: builtin })
  })

  it("applies the provider gate only to the V1 provider-filtered sources", () => {
    const current = snapshot([
      descriptor("dev-browser"),
      descriptor("playwright", { kind: "config-entry", scope: "config" }),
    ])

    expect(resolveSkillDescriptor(current, "dev-browser")).toEqual({ kind: "suppressed" })
    expect(
      resolveSkillDescriptor(snapshot(current.base.rows, { browserProvider: "dev-browser" }), "playwright"),
    ).toMatchObject({ kind: "selected", descriptor: { kind: "config-entry" } })
  })

  it("applies alias disables and an exact case-sensitive allowlist to base and native rows", () => {
    const current = snapshot([descriptor("Tools/Lint"), descriptor("git")], {
      disabled: new Set(["GIT-MASTER"]),
      enable: ["git", "tools/lint", "format"],
      native: {
        complete: true,
        rows: [
          descriptor("git", { kind: "native", scope: "config" }),
          descriptor("Format", { kind: "native", scope: "config" }),
        ],
      },
    })

    for (const name of ["git-master", "lint", "format"]) {
      expect(resolveSkillDescriptor(current, name)).toEqual({ kind: "suppressed" })
    }
    expect(resolveSkillDescriptor(current, "missing")).toEqual({ kind: "proven-miss" })
  })

  it("uses complete native metadata to resolve a base ambiguity without shadowing a base winner", async () => {
    const native = descriptor("lint", { kind: "native", scope: "config" })
    const first = descriptor("Tools/Lint")
    const second = descriptor("Other/Lint")
    const current = snapshot([first, second], {
      native: { complete: true, rows: [{ kind: "unresolved", name: "TOOLS/LINT" }, native] },
    })

    expect(resolveSkillDescriptor(snapshot([first, second]), "lint")).toEqual({ kind: "ambiguous" })
    expect(resolveSkillDescriptor(current, "lint")).toEqual({ kind: "selected", descriptor: native })
    expect(resolveSkillDescriptor(current, "tools/lint")).toEqual({ kind: "selected", descriptor: first })
    expect(resolveSkillDescriptor(snapshot([first], { native: { complete: false, rows: [native] } }), "lint")).toEqual({
      kind: "selected",
      descriptor: first,
    })
    const source = inMemorySource(current)
    expect(await loadAuthorizedSkill(request, source, () => "allow")).toEqual({
      kind: "loaded",
      descriptor: native,
      body: "Body of lint",
    })
    expect(source.reads).toEqual(["lint"])
  })

  it("deduplicates native names case-insensitively before matching the qualified tail", () => {
    const first = descriptor("Native/Lint", { kind: "native", scope: "config" })
    const duplicate = descriptor("native/lint", { kind: "native", scope: "config" })
    const unresolved: SkillDescriptorRow = { kind: "unresolved", name: duplicate.name }
    const unresolvedFirst = snapshot([], { native: { complete: true, rows: [unresolved, first] } })
    const suppressedFirst = snapshot([], {
      enable: [duplicate.name],
      native: { complete: true, rows: [first, unresolved] },
    })

    expect(resolveSkillDescriptor(unresolvedFirst, "lint")).toEqual({ kind: "indeterminate" })
    expect(resolveSkillDescriptor(suppressedFirst, "lint")).toEqual({ kind: "indeterminate" })
    for (const later of [duplicate, unresolved]) {
      const acceptedFirst = snapshot([], { native: { complete: true, rows: [first, later] } })
      expect(resolveSkillDescriptor(acceptedFirst, "lint")).toEqual({ kind: "selected", descriptor: first })
    }

    const excluded: SkillDescriptorRow = { kind: "unresolved", name: first.name }
    const allowedSecond = snapshot([], {
      enable: [duplicate.name],
      native: { complete: true, rows: [excluded, duplicate] },
    })
    const excludedOnly = snapshot([], {
      enable: [duplicate.name],
      native: { complete: true, rows: [excluded] },
    })
    const unknownFirst = snapshot([], {
      enable: [duplicate.name],
      native: { complete: true, rows: [{ kind: "unresolved" }, duplicate] },
    })
    expect(resolveSkillDescriptor(allowedSecond, "lint")).toEqual({ kind: "selected", descriptor: duplicate })
    expect(resolveSkillDescriptor(excludedOnly, "lint")).toEqual({ kind: "suppressed" })
    expect(resolveSkillDescriptor(unknownFirst, "lint")).toEqual({ kind: "indeterminate" })
  })
})

describe("descriptor authorization boundary", () => {
  for (const kind of ["omo-path", "host-path"] as const) {
    it(`checks the owner of the first configured file in ${kind}`, async () => {
      const first = descriptor("lint", { kind, scope: "config", sourceId: "first/lint.md", owner: "atlas" })
      const second = descriptor("lint", { kind, scope: "config", sourceId: "second/lint.md", owner: "hephaestus" })
      const source = inMemorySource(snapshot([first, second]))

      expect(await loadAuthorizedSkill(request, source, () => "allow")).toEqual({
        kind: "loaded",
        descriptor: first,
        body: "Body of first/lint.md",
      })
      expect(source.reads).toEqual(["first/lint.md"])
    })
  }

  it("loads the requested skill when an unrelated config entry has an empty key", async () => {
    const empty = descriptor("", { kind: "config-entry", scope: "config", sourceId: "config/empty" })
    const winner = descriptor("lint")
    const current = snapshot([empty, winner])
    const source = inMemorySource(current)
    const asked: string[] = []

    const result = await loadAuthorizedSkill(request, source, ({ descriptor }) => {
      asked.push(descriptor.name)
      return "allow"
    })

    expect(result).toEqual({ kind: "loaded", descriptor: winner, body: "Body of lint" })
    expect(asked).toEqual(["lint"])
    expect(source.reads).toEqual(["lint"])
    expect(resolveSkillDescriptor(current, "")).toEqual({ kind: "selected", descriptor: empty })
  })

  it("requests authority on the effective name and loads only the selected body after approval", async () => {
    // given
    const winner = descriptor("Tools/Lint", { owner: "atlas", sourceId: "selected.md" })
    const source = inMemorySource(
      snapshot([
        descriptor("unrelated", { sourceId: "unrelated.md" }),
        { kind: "unresolved", name: "Other/format" },
        winner,
      ]),
    )
    const approval = Promise.withResolvers<"allow">()
    const asked: string[] = []

    // when
    const result = loadAuthorizedSkill(request, source, (binding) => {
      asked.push(binding.descriptor.name)
      return approval.promise
    })

    // then
    expect(asked).toEqual(["Tools/Lint"])
    expect(source.reads).toEqual([])
    approval.resolve("allow")
    expect(await result).toEqual({ kind: "loaded", descriptor: winner, body: "Body of selected.md" })
    expect(source.reads).toEqual(["selected.md"])
  })

  for (const [reason, agent, decision] of [
    ["host denial", "atlas", "deny"],
    ["owner mismatch", "Atlas", "allow"],
    ["missing agent", undefined, "allow"],
  ] as const) {
    it(`loads nothing on ${reason}, including any lower-ranked candidate`, async () => {
      const current = snapshot([descriptor("Lint", { owner: "atlas" }), descriptor("Lint", { scope: "user" })])
      const source = inMemorySource(current)

      expect(await loadAuthorizedSkill({ ...request, agent }, source, () => decision)).toEqual({ kind: "denied" })
      expect(source.reads).toEqual([])
    })
  }

  for (const [reason, current] of [
    ["unavailable snapshot", undefined],
    ["unknown effective name", snapshot([descriptor("lint"), { kind: "unresolved" }])],
    ["malformed descriptor for the requested name", snapshot([descriptor("lint", { revision: "" })])],
    ["malformed source rank", snapshot([descriptor("lint", { kind: "host-path", scope: "opencode-project" })])],
    ["incomplete base", snapshot([], { base: { complete: false, rows: [] } })],
    [
      "incomplete native retry",
      snapshot([descriptor("A/lint"), descriptor("B/lint")], {
        native: { complete: false, rows: [descriptor("lint", { kind: "native", scope: "config" })] },
      }),
    ],
    [
      "unresolved native name matching an allowlist-excluded base row",
      snapshot([descriptor("Lint")], {
        enable: ["lint"],
        native: {
          complete: true,
          rows: [{ kind: "unresolved", name: "lint" }, descriptor("lint", { kind: "native", scope: "config" })],
        },
      }),
    ],
    ["wrong location", snapshot([descriptor("lint")], { location: "project-b" })],
  ] as const) {
    it(`loads nothing for ${reason}`, async () => {
      const source = inMemorySource(current)
      let asks = 0

      const result = await loadAuthorizedSkill(request, source, () => {
        asks++
        return "allow"
      })

      expect(result).toEqual({ kind: "indeterminate" })
      expect(asks).toBe(0)
      expect(source.reads).toEqual([])
    })
  }

  for (const [kind, current] of [
    ["suppressed", snapshot([descriptor("lint")], { disabled: new Set(["lint"]) })],
    ["ambiguous", snapshot([descriptor("A/lint"), descriptor("B/lint")])],
    ["proven-miss", snapshot([descriptor("format")])],
  ] as const) {
    it(`does not authorize or read a ${kind}`, async () => {
      const source = inMemorySource(current)
      let asks = 0

      const result = await loadAuthorizedSkill(request, source, () => {
        asks++
        return "allow"
      })

      expect(result).toEqual({ kind })
      expect(asks).toBe(0)
      expect(source.reads).toEqual([])
    })
  }

  for (const [changedField, replacement] of [
    ["revision", snapshot([descriptor("lint", { revision: "r2" })])],
    ["replacement", snapshot([descriptor("lint", { sourceId: "replacement" })])],
    ["owner", snapshot([descriptor("lint", { owner: "hephaestus" })])],
    ["generation", snapshot([descriptor("lint")], { generation: "g2" })],
    ["policy", snapshot([descriptor("lint")], { disabled: new Set(["lint"]) })],
    ["inventory", snapshot([descriptor("lint"), { kind: "unresolved", name: "lint" }])],
    ["location", snapshot([descriptor("lint")], { location: "project-b" })],
  ] as const) {
    it(`does not apply an approval after a change to ${changedField}`, async () => {
      const source = inMemorySource(snapshot([descriptor("lint")]))
      const approval = Promise.withResolvers<"allow">()
      const result = loadAuthorizedSkill(request, source, () => approval.promise)

      source.replace(replacement)
      approval.resolve("allow")

      expect(await result).toEqual({ kind: "stale" })
      expect(source.reads).toEqual([])
    })
  }
})
