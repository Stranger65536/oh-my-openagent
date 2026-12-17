import { describe, expect, test } from "bun:test"
import { validateAgentOrder } from "../shared/agent-ordering"
import { orderRosterEntries, resolveRosterDisplayName } from "./roster-ordering"

describe("OpenCode 2 roster display names", () => {
  test.each([
    ["sisyphus", "Sisyphus - ultraworker"],
    ["hephaestus", "Hephaestus - Deep Agent"],
    ["prometheus", "Prometheus - Plan Builder"],
    ["atlas", "Atlas - Plan Executor"],
    ["sisyphus-junior", "Sisyphus-Junior"],
    ["metis", "Metis - Plan Consultant"],
    ["momus", "Momus - Plan Critic"],
    ["athena", "Athena - Council"],
    ["athena-junior", "Athena-Junior - Council"],
    ["oracle", "oracle"],
    ["librarian", "librarian"],
    ["explore", "explore"],
    ["multimodal-looker", "multimodal-looker"],
    ["council-member", "council-member"],
    ["qa-custom", "qa-custom"],
  ])("resolves canonical display name for %s", (id, expected) => {
    expect(resolveRosterDisplayName(id)).toBe(expected)
  })

  test("#given a displayName override #when resolved #then the override wins over the canonical name", () => {
    expect(resolveRosterDisplayName("sisyphus", { sisyphus: { displayName: "总指挥" } })).toBe("总指挥")
    expect(resolveRosterDisplayName("qa-custom", { "qa-custom": { displayName: "QA Custom Display" } })).toBe(
      "QA Custom Display",
    )
  })

  test("#given case-insensitive override keys #when resolved #then the override is matched", () => {
    expect(resolveRosterDisplayName("sisyphus", { SISYPHUS: { displayName: "Lead" } })).toBe("Lead")
    expect(resolveRosterDisplayName("QA-Custom", { "qa-custom": { displayName: "QA Custom" } })).toBe("QA Custom")
  })

  test("#given an override without a displayName or with an empty displayName #when resolved #then canonical names fall back", () => {
    expect(resolveRosterDisplayName("prometheus", { prometheus: { model: "fixture/worker" } })).toBe(
      "Prometheus - Plan Builder",
    )
    expect(resolveRosterDisplayName("prometheus", { prometheus: { displayName: "" } })).toBe(
      "Prometheus - Plan Builder",
    )
    expect(resolveRosterDisplayName("qa-custom", { "qa-custom": { displayName: "" } })).toBe("qa-custom")
  })
})

describe("OpenCode 2 roster ordering", () => {
  const entries = [
    ["qa-zeta", "zeta"],
    ["oracle", "oracle"],
    ["prometheus", "prometheus"],
    ["qa-alpha", "alpha"],
    ["atlas", "atlas"],
    ["hephaestus", "hephaestus"],
    ["sisyphus", "sisyphus"],
  ] as const

  const ids = (value: ReadonlyArray<readonly [string, string]>) => value.map(([id]) => id)

  test("#given no agent_order #when ordered #then canonical core order comes first and non-core agents follow alphabetically", () => {
    expect(ids(orderRosterEntries(entries, undefined))).toEqual([
      "sisyphus",
      "hephaestus",
      "prometheus",
      "atlas",
      "oracle",
      "qa-alpha",
      "qa-zeta",
    ])
  })

  test("#given only partial core agents #when ordered #then missing core agents are skipped", () => {
    const partial = entries.filter(([id]) => id === "atlas" || id === "sisyphus" || id === "oracle")
    expect(ids(orderRosterEntries(partial, undefined))).toEqual(["sisyphus", "atlas", "oracle"])
  })

  test("#given configured agent_order with names, duplicates, invalid entries and whitespace #when ordered #then valid names lead and defaults fill the rest", () => {
    const ordered = orderRosterEntries(entries, [
      " hephaestus ",
      "invalid-agent",
      "Atlas - Plan Executor",
      "",
      "hephaestus",
      "sisyphus",
    ])
    expect(ids(ordered)).toEqual(["hephaestus", "atlas", "sisyphus", "prometheus", "oracle", "qa-alpha", "qa-zeta"])
  })

  test("#given legacy and case-insensitive display names #when ordered #then they resolve to config keys", () => {
    const ordered = orderRosterEntries(entries, ["Sisyphus (Ultraworker)", "hephaestus - deep agent"])
    expect(ids(ordered).slice(0, 4)).toEqual(["sisyphus", "hephaestus", "prometheus", "atlas"])
  })

  test("#given a non-core known agent in agent_order #when ordered #then it leads before the default core agents", () => {
    const ordered = orderRosterEntries(entries, ["oracle"])
    expect(ids(ordered).slice(0, 5)).toEqual(["oracle", "sisyphus", "hephaestus", "prometheus", "atlas"])
  })

  test("#given custom agent names in agent_order #when ordered #then unknown names are ignored", () => {
    const ordered = orderRosterEntries(entries, ["qa-zeta", "qa-alpha"])
    expect(ids(ordered)).toEqual(["sisyphus", "hephaestus", "prometheus", "atlas", "oracle", "qa-alpha", "qa-zeta"])
    expect(validateAgentOrder(["qa-zeta"]).invalid).toEqual(["qa-zeta"])
  })

  test("#given displayName overrides #when ordered #then non-core agents sort by their display names", () => {
    const overrides = {
      "qa-alpha": { displayName: "Zulu Custom" },
      "qa-zeta": { displayName: "Alpha Custom" },
    }
    expect(ids(orderRosterEntries(entries, undefined, overrides)).slice(4)).toEqual(["qa-zeta", "oracle", "qa-alpha"])
  })

  test("#given shuffled entry permutations #when ordered #then the result is deterministic", () => {
    const permutations = [
      [0, 1, 2, 3, 4, 5, 6],
      [6, 5, 4, 3, 2, 1, 0],
      [3, 0, 6, 2, 5, 1, 4],
    ]
    const results = permutations.map((order) =>
      ids(
        orderRosterEntries(
          order.map((index) => entries[index]),
          undefined,
        ),
      ),
    )
    for (const result of results) expect(result).toEqual(results[0])
  })
})
