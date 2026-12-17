import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { classifyKeywordSession, createKeywordSessionPolicy } from "./keyword-session-policy"

type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>

function sessionInfo(id: string, extra: Record<string, unknown> = {}): SessionInfo {
  return unsafeTestValue<SessionInfo>({ id, ...extra })
}

function policyFor(lookup: (sessionID: string) => Promise<SessionInfo>, isActive: () => boolean = () => true) {
  const calls: string[] = []
  const session = unsafeTestValue<Pick<Plugin.Context["session"], "get">>({
    get: async ({ sessionID }: { sessionID: string }) => {
      calls.push(sessionID)
      return lookup(sessionID)
    },
  })
  return { policy: createKeywordSessionPolicy(session, isActive), calls }
}

describe("keyword session policy", () => {
  test.each([
    { label: "main session", info: sessionInfo("ses_main"), expected: "main" },
    { label: "linked child session", info: sessionInfo("ses_child", { parentID: "ses_main" }), expected: "child" },
    {
      label: "linked child with side metadata",
      info: sessionInfo("ses_child", { parentID: "ses_main", metadata: { omoV2SideParentID: "ses_main" } }),
      expected: "child",
    },
    {
      label: "V2 unlinked side session",
      info: sessionInfo("ses_side", { metadata: { omoV2SideParentID: "ses_main" } }),
      expected: "side",
    },
    {
      label: "V1 unlinked side session",
      info: sessionInfo("ses_side", {
        metadata: { omo_btw_side: { version: 1, parent_session_id: "ses_main", boundary_message_id: "msg_1" } },
      }),
      expected: "side",
    },
    {
      label: "empty parentID on root session",
      info: sessionInfo("ses_main", { parentID: "" }),
      expected: "main",
    },
    {
      label: "malformed side metadata",
      info: sessionInfo("ses_main", { metadata: { omoV2SideParentID: "not-a-session" } }),
      expected: "main",
    },
  ])("classifies $label", ({ info, expected }) => {
    expect(classifyKeywordSession(info, String(info.id))).toBe(expected)
  })

  test("rejects missing or mismatched session identity", () => {
    expect(classifyKeywordSession(sessionInfo("ses_other"), "ses_main")).toBeUndefined()
    expect(classifyKeywordSession(unsafeTestValue<SessionInfo>(undefined), "ses_main")).toBeUndefined()
  })

  test("caches successful lookups and forgets or clears them on lifecycle events", async () => {
    const { policy, calls } = policyFor(async (sessionID) => sessionInfo(sessionID))
    expect(await policy.kind("ses_main")).toBe("main")
    expect(await policy.kind("ses_main")).toBe("main")
    expect(calls).toEqual(["ses_main"])

    policy.forget("ses_main")
    expect(await policy.kind("ses_main")).toBe("main")
    expect(calls).toEqual(["ses_main", "ses_main"])

    policy.clear()
    expect(await policy.kind("ses_main")).toBe("unknown")
    expect(calls).toEqual(["ses_main", "ses_main"])
  })

  test("does not cache lookup failures or inactive results", async () => {
    let active = true
    let shouldFail = true
    const failed = policyFor(
      async (sessionID) => {
        if (shouldFail) throw new Error("fixture lookup failure")
        return sessionInfo(sessionID)
      },
      () => active,
    )
    expect(await failed.policy.kind("ses_main")).toBe("unknown")
    shouldFail = false
    expect(await failed.policy.kind("ses_main")).toBe("main")

    const paused = policyFor(
      async (sessionID) => sessionInfo(sessionID),
      () => active,
    )
    active = false
    expect(await paused.policy.kind("ses_main")).toBe("unknown")
    expect(paused.calls).toEqual([])
  })

  test("returns unknown without a public session.get implementation", async () => {
    const policy = createKeywordSessionPolicy(unsafeTestValue<Pick<Plugin.Context["session"], "get">>({}), () => true)
    expect(await policy.kind("ses_main")).toBe("unknown")
  })

  test("evicts the oldest cached session beyond the bound", async () => {
    const { policy, calls } = policyFor(async (sessionID) => sessionInfo(sessionID))
    for (let index = 0; index < 256; index += 1) {
      expect(await policy.kind(`ses_${index}`)).toBe("main")
    }
    expect(calls).toHaveLength(256)
    expect(await policy.kind("ses_0")).toBe("main")
    expect(calls).toHaveLength(256)
    expect(await policy.kind("ses_256")).toBe("main")
    expect(calls).toHaveLength(257)
    expect(await policy.kind("ses_0")).toBe("main")
    expect(calls).toHaveLength(258)
  })
})
