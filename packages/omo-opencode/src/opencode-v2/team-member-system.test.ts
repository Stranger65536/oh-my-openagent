import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import {
  cleanupWithTeamMemberSystemHook,
  registerTeamMemberSystemHook,
  TEAM_MEMBER_SYSTEM_KEY,
  teamMemberPromptMetadata,
} from "./team-member-system"

type ContextEvent = {
  system: Array<{ type: "text"; text: string }>
  messages: Array<{ role: string; metadata?: Record<string, unknown> }>
}

describe("OpenCode 2 team member system hook", () => {
  test("prompt metadata carries non-empty team system content only", () => {
    expect(teamMemberPromptMetadata(undefined)).toBeUndefined()
    expect(teamMemberPromptMetadata("")).toBeUndefined()
    expect(teamMemberPromptMetadata("CATEGORY_CONTEXT")).toEqual({ [TEAM_MEMBER_SYSTEM_KEY]: "CATEGORY_CONTEXT" })
  })

  test("context hook appends the latest user turn system content once and disposes", async () => {
    // given
    let handler: ((event: ContextEvent) => void) | undefined
    let disposed = false
    const session = unsafeTestValue<Plugin.Context["session"]>({
      hook: async (_name: string, callback: (event: ContextEvent) => void) => {
        handler = callback
        return {
          dispose: async () => {
            disposed = true
          },
        }
      },
    })

    // when
    const cleanup = await registerTeamMemberSystemHook({ session })
    const event: ContextEvent = {
      system: [],
      messages: [{ role: "user", metadata: { [TEAM_MEMBER_SYSTEM_KEY]: "CATEGORY_CONTEXT" } }],
    }
    handler?.(event)
    handler?.(event)
    const other: ContextEvent = { system: [], messages: [{ role: "user", metadata: {} }] }

    // then
    expect(event.system).toEqual([{ type: "text", text: "CATEGORY_CONTEXT" }])
    expect(event.system).toHaveLength(1)
    handler?.(other)
    expect(other.system).toEqual([])
    await cleanup?.()
    expect(disposed).toBe(true)
    const afterCleanup: ContextEvent = {
      system: [],
      messages: [{ role: "user", metadata: { [TEAM_MEMBER_SYSTEM_KEY]: "LATE_CONTEXT" } }],
    }
    handler?.(afterCleanup)
    expect(afterCleanup.system).toEqual([])
  })

  test("returns no cleanup when the host session has no hook surface", async () => {
    expect(
      await registerTeamMemberSystemHook({ session: unsafeTestValue<Plugin.Context["session"]>({}) }),
    ).toBeUndefined()
  })

  test("aggregates setup and cleanup failures and keeps cleanup idempotent", async () => {
    const hookError = new Error("hook setup failed")
    const disposeError = new Error("dispose failed")
    const failingHook = unsafeTestValue<Plugin.Context["session"]>({
      hook: async () => {
        throw hookError
      },
    })
    await expect(cleanupWithTeamMemberSystemHook({ session: failingHook }, async () => undefined)).rejects.toBe(
      hookError,
    )
    let disposeCalls = 0
    const aggregate = cleanupWithTeamMemberSystemHook({ session: failingHook }, async () => {
      disposeCalls += 1
      throw disposeError
    })
    await expect(aggregate).rejects.toMatchObject({ errors: [hookError, disposeError] })
    expect(disposeCalls).toBe(1)

    let hookDisposeCalls = 0
    const session = unsafeTestValue<Plugin.Context["session"]>({
      hook: async () => ({
        dispose: async () => {
          hookDisposeCalls += 1
        },
      }),
    })
    let mainDisposeCalls = 0
    const cleanup = await cleanupWithTeamMemberSystemHook({ session }, async () => {
      mainDisposeCalls += 1
      throw disposeError
    })
    await expect(cleanup()).rejects.toThrow("OpenCode 2 team cleanup failed")
    await cleanup()
    expect(mainDisposeCalls).toBe(1)
    expect(hookDisposeCalls).toBe(1)

    const syncCleanup = await cleanupWithTeamMemberSystemHook({ session }, () => {
      throw disposeError
    })
    await expect(syncCleanup()).rejects.toMatchObject({ errors: [disposeError] })
  })
})
