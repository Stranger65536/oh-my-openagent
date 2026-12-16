import { describe, expect, it } from "bun:test"
import type { Context, SlotClaim } from "@opencode/plugin/tui/context"
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildOverviewLines, readSessionGoals } from "./tui-overview"
import { registerTuiSlots } from "./tui-view"

type OverviewData = Context["data"]
type NativeJobs = ReturnType<OverviewData["job"]["list"]>

type SessionRecord = {
  readonly id: string
  readonly title?: string
  readonly agent?: string
  readonly model?: {
    readonly providerID: string
    readonly id: string
    readonly variant?: string
  }
  readonly tokens?: {
    readonly input: number
    readonly output: number
    readonly reasoning: number
    readonly cache: { readonly read: number; readonly write: number }
  }
  readonly outcome?: "succeeded" | "failed" | "interrupted"
}

function withDirectory(run: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-overview-"))
  try {
    run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function writeGoals(directory: string, payload: unknown, sessionID = "ses_parent"): string {
  const path = join(directory, ".omo", "ulw-loop", sessionID, "goals.json")
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, typeof payload === "string" ? payload : JSON.stringify(payload))
  return path
}

function overviewData(input: {
  readonly session?: SessionRecord
  readonly status?: "idle" | "running"
  readonly jobs?: NativeJobs | (() => NativeJobs)
} = {}): OverviewData {
  const jobs = input.jobs ?? []
  return {
    session: {
      get: (id: string) => input.session?.id === id ? input.session : undefined,
      status: () => input.status ?? "idle",
    },
    job: {
      list: typeof jobs === "function" ? jobs : () => jobs,
    },
  } as unknown as OverviewData
}

describe("OpenCode 2 TUI live overview", () => {
  describe("goal mirror", () => {
    it("#given no mirror file #when the overview is built #then goals are cleanly empty", () => {
      withDirectory((directory) => {
        // when
        const lines = buildOverviewLines(overviewData({ session: { id: "ses_parent" } }), directory, "ses_parent")

        // then
        expect(readSessionGoals(directory, "ses_parent")).toEqual({ kind: "none" })
        expect(lines).toContain("OmO goals: none")
        expect(lines).not.toContain("OmO goals: unavailable")
      })
    })

    it("#given a cleared mirror #when read #then goals are empty", () => {
      withDirectory((directory) => {
        // given
        writeGoals(directory, { version: 1, goals: [] })

        // when
        const state = readSessionGoals(directory, "ses_parent")

        // then
        expect(state).toEqual({ kind: "none" })
      })
    })

    it.each([
      ["broken JSON", "{"],
      ["an unsupported version", JSON.stringify({ version: 2, goals: [] })],
      ["missing goals", JSON.stringify({ version: 1 })],
      ["a non-string activeGoalId", JSON.stringify({ version: 1, activeGoalId: 7, goals: [] })],
      ["an incomplete goal entry", JSON.stringify({ version: 1, goals: [{ id: "g1", title: "Goal" }] })],
      ["a non-object root", JSON.stringify([])],
    ])("#given %s #when the mirror is read #then goals are unavailable", (_label, payload) => {
      withDirectory((directory) => {
        // given
        writeGoals(directory, payload)

        // when
        const state = readSessionGoals(directory, "ses_parent")
        const lines = buildOverviewLines(overviewData({ session: { id: "ses_parent" } }), directory, "ses_parent")

        // then
        expect(state).toEqual({ kind: "unavailable" })
        expect(lines).toContain("OmO goals: unavailable")
      })
    })

    it("#given a live goal mirror #when read #then it counts goals and resolves the active goal", () => {
      withDirectory((directory) => {
        // given
        writeGoals(directory, {
          version: 1,
          activeGoalId: "g2",
          goals: [
            { id: "g1", title: "Finish overview", status: "complete", successCriteria: [] },
            { id: "g2", title: "Ship live TUI overview", status: "in_progress", successCriteria: [] },
          ],
        })

        // when
        const state = readSessionGoals(directory, "ses_parent")

        // then
        expect(state).toEqual({
          kind: "live",
          goalsDone: 1,
          goalsTotal: 2,
          activeGoal: { title: "Ship live TUI overview", status: "in_progress" },
        })
      })
    })

    it("#given no activeGoalId #when read #then the first in-progress goal is active", () => {
      withDirectory((directory) => {
        // given
        writeGoals(directory, {
          version: 1,
          goals: [
            { id: "done", title: "Done goal", status: "complete", successCriteria: [] },
            { id: "active", title: "Fallback active goal", status: "in_progress", successCriteria: [] },
          ],
        })

        // when
        const state = readSessionGoals(directory, "ses_parent")

        // then
        expect(state).toMatchObject({
          kind: "live",
          goalsDone: 1,
          goalsTotal: 2,
          activeGoal: { title: "Fallback active goal", status: "in_progress" },
        })
      })
    })

    it("#given a non-local workspace #when the overview is built #then local goal state is unavailable", () => {
      withDirectory((directory) => {
        writeGoals(directory, {
          version: 1,
          activeGoalId: "g1",
          goals: [{ id: "g1", title: "Local goal", status: "in_progress", successCriteria: [] }],
        })
        const lines = buildOverviewLines(overviewData({ session: { id: "ses_parent" } }), directory, "ses_parent", false)
        expect(lines).toContain("OmO goals: unavailable")
        expect(lines.join("\n")).not.toContain("Local goal")
      })
    })

    it("#given the mirror changes #when read again #then the overview reflects live transitions", () => {
      withDirectory((directory) => {
        // given
        const goalsPath = writeGoals(directory, {
          version: 1,
          activeGoalId: "g1",
          goals: [{ id: "g1", title: "Ship live TUI overview", status: "in_progress", successCriteria: [] }],
        })
        const data = overviewData({ session: { id: "ses_parent" } })

        // when
        const active = buildOverviewLines(data, directory, "ses_parent")
        writeGoals(directory, {
          version: 1,
          activeGoalId: "g1",
          goals: [{ id: "g1", title: "Ship live TUI overview", status: "complete", successCriteria: [] }],
        })
        const complete = buildOverviewLines(data, directory, "ses_parent")
        writeGoals(directory, {
          version: 1,
          activeGoalId: "g2",
          goals: [
            { id: "g1", title: "Ship live TUI overview", status: "complete", successCriteria: [] },
            { id: "g2", title: "Verify stock QA", status: "in_progress", successCriteria: [] },
          ],
        })
        const next = buildOverviewLines(data, directory, "ses_parent")
        unlinkSync(goalsPath)
        const cleared = buildOverviewLines(data, directory, "ses_parent")

        // then
        expect(active).toContain("OmO goals: 0/1 complete")
        expect(active).toContain("OmO goal: Ship live TUI overview · in progress")
        expect(complete).toContain("OmO goals: 1/1 complete")
        expect(complete).toContain("OmO goal: Ship live TUI overview · complete")
        expect(next).toContain("OmO goals: 1/2 complete")
        expect(next).toContain("OmO goal: Verify stock QA · in progress")
        expect(cleared).toContain("OmO goals: none")
      })
    })

    it("#given an unsafe session id #when read #then it refuses the path without reading outside state", () => {
      withDirectory((directory) => {
        // given
        writeGoals(directory, {
          version: 1,
          goals: [{ id: "escape", title: "Escaped goal", status: "in_progress", successCriteria: [] }],
        }, "../escape")

        // when / then
        expect(readSessionGoals(directory, "../escape")).toEqual({ kind: "unavailable" })
        expect(readSessionGoals(directory, "ses/../../escape")).toEqual({ kind: "unavailable" })
      })
    })

    it("#given a multi-line control-bearing title #when formatted #then the goal line is single-line and truncated", () => {
      withDirectory((directory) => {
        // given
        writeGoals(directory, {
          version: 1,
          goals: [{
            id: "g1",
            title: `  Ship\n\tlive   overview \u001b[31mRED ${"x".repeat(60)}`,
            status: "in_progress",
            successCriteria: [],
          }],
        })

        // when
        const line = buildOverviewLines(overviewData({ session: { id: "ses_parent" } }), directory, "ses_parent")
          .find((candidate) => candidate.startsWith("OmO goal: "))

        // then
        expect(line).toBeDefined()
        if (!line) throw new Error("Missing goal line")
        expect(line).toContain("Ship live overview")
        expect(line).toContain("· in progress")
        expect(line).toContain("...")
        expect(line).not.toMatch(/[\n\t\u001b]/)
        expect(line.length).toBeLessThan(90)
      })
    })
  })

  describe("native details", () => {
    it("#given a known session and jobs #when overview lines are built #then they list session, usage and job details", () => {
      withDirectory((directory) => {
        // given
        const jobs: NativeJobs = [
          {
            kind: "subagent",
            id: "job_1",
            sessionID: "ses_parent",
            status: "running",
            time: { started: 1 },
            childSessionID: "ses_child",
            agent: "qa-reviewer",
            description: "Review changes",
          },
          {
            kind: "shell",
            id: "job_2",
            sessionID: "ses_parent",
            status: "completed",
            time: { started: 1, completed: 2 },
            shellID: "sh_1",
            command: "npm test",
          },
          {
            kind: "image",
            id: "job_3",
            sessionID: "ses_parent",
            status: "running",
            time: { started: 1 },
            path: "chart.png",
            model: "image-model",
          },
          { kind: "video", id: "job_4", sessionID: "ses_parent", status: "running", time: { started: 1 }, path: "clip.mp4" },
          { kind: "codemode", id: "job_5", sessionID: "ses_parent", status: "running", time: { started: 1 } },
        ]
        let currentJobs = jobs
        const data = overviewData({
          session: {
            id: "ses_parent",
            title: "QA Parent",
            agent: "qa-main",
            model: { providerID: "openai", id: "gpt-fake", variant: "high" },
            tokens: { input: 80, output: 40, reasoning: 0, cache: { read: 0, write: 0 } },
            outcome: "succeeded",
          },
          status: "running",
          jobs: () => currentJobs,
        })

        // when
        const lines = buildOverviewLines(data, directory, "ses_parent")
        currentJobs = jobs.slice(0, 1)
        const updated = buildOverviewLines(data, directory, "ses_parent")

        // then
        expect(lines).toContain("Native session: QA Parent · running · succeeded")
        expect(lines).toContain("Native model: qa-main · openai/gpt-fake (high) · 120 tokens")
        expect(lines).toContain("Native running jobs: 5")
        expect(lines).toContain("Native job: subagent running · Review changes (qa-reviewer · ses_child)")
        expect(lines).toContain("Native job: shell completed · npm test")
        expect(lines).toContain("Native job: image running · chart.png")
        expect(lines).toContain("Native jobs: +2 more")
        expect(updated).toContain("Native running jobs: 1")
        expect(updated).not.toContain("Native jobs: +2 more")
      })
    })

    it("#given an unknown session #when overview lines are built #then native details are unavailable while goals render", () => {
      withDirectory((directory) => {
        // given
        writeGoals(directory, {
          version: 1,
          goals: [{ id: "g1", title: "Ship live TUI overview", status: "in_progress", successCriteria: [] }],
        })

        // when
        const lines = buildOverviewLines(overviewData(), directory, "ses_parent")

        // then
        expect(lines).toContain("Native session: unavailable")
        expect(lines).toContain("Native running jobs: unavailable")
        expect(lines).toContain("OmO goals: 0/1 complete")
        expect(lines).toContain("OmO goal: Ship live TUI overview · in progress")
      })
    })

    it("#given a failing job list #when overview lines are built #then jobs are unavailable without throwing", () => {
      withDirectory((directory) => {
        // given
        const data = overviewData({
          session: { id: "ses_parent" },
          jobs: () => { throw new Error("job list unavailable") },
        })

        // when
        const lines = buildOverviewLines(data, directory, "ses_parent")

        // then
        expect(lines).toContain("Native running jobs: unavailable")
        expect(lines).toContain("Native session: ses_parent · idle")
      })
    })

    it("#given a session without optional details #when overview lines are built #then defaults are shown", () => {
      withDirectory((directory) => {
        // when
        const lines = buildOverviewLines(overviewData({ session: { id: "ses_parent" } }), directory, "ses_parent")

        // then
        expect(lines).toContain("Native session: ses_parent · idle")
        expect(lines).toContain("Native model: default · default")
        expect(lines).toContain("Native running jobs: 0")
      })
    })
  })

  describe("slot wiring", () => {
    it("#given live goals and native jobs #when panel and sidebar render #then both show overview state", () => {
      withDirectory((directory) => {
        // given
        const goalsPath = writeGoals(directory, {
          version: 1,
          activeGoalId: "g1",
          goals: [{ id: "g1", title: "Ship live TUI overview", status: "in_progress", successCriteria: [] }],
        })
        const jobs: NativeJobs = [
          {
            kind: "subagent",
            id: "job_1",
            sessionID: "ses_parent",
            status: "running",
            time: { started: 1 },
            childSessionID: "ses_child",
            agent: "qa-reviewer",
            description: "Review changes",
          },
          {
            kind: "shell",
            id: "job_2",
            sessionID: "ses_parent",
            status: "running",
            time: { started: 1 },
            shellID: "sh_1",
            command: "npm test",
          },
        ]
        const host = overviewHost({ directory, sessionID: "ses_parent", status: "running", jobs })
        const solid = fakeSolid()
        const disposers = registerTuiSlots(host.context, solid.runtime, true, directory)
        try {
          const panelClaim = host.slots.find((claim) => claim.append === "session.panel")
          if (!panelClaim || panelClaim.append !== "session.panel") throw new Error("Missing panel claim")
          const panelBox = resolveFake(panelClaim.render({
            name: "omo-session",
            sessionID: "ses_parent",
            width: 110,
            presentation: "panel",
            focused: false,
            focus: () => undefined,
            close: () => undefined,
            toggleFullscreen: () => undefined,
          })) as FakeNode

          // when
          const initial = collectFakeLines(panelBox)

          // then
          expect(initial).toContain("OmO session overview")
          expect(initial).toContain("Native session: QA Parent · running")
          expect(initial).toContain("Native model: qa-main · openai/gpt-fake (high) · 120 tokens")
          expect(initial).toContain("OmO goals: 0/1 complete")
          expect(initial).toContain("OmO goal: Ship live TUI overview · in progress")
          expect(initial).toContain("Native running jobs: 2")
          expect(initial).toContain("Native job: subagent running · Review changes (qa-reviewer · ses_child)")
          expect(initial).toContain("Native job: shell running · npm test")
          expect(initial).toContain("/omo-children")
          expect(initial).toContain("/omo-side: open a standalone side session")

          const sidebarClaim = host.slots.find((claim) => claim.append === "sidebar.content")
          if (!sidebarClaim || sidebarClaim.append !== "sidebar.content") throw new Error("Missing sidebar claim")
          const sidebarLines = collectFakeLines(resolveFake(sidebarClaim.render({ sessionID: "ses_parent" })) as FakeNode)

          // then sidebar shows the shared overview without panel-only actions
          expect(sidebarLines).toContain("OmO")
          expect(sidebarLines).toContain("OmO goals: 0/1 complete")
          expect(sidebarLines).toContain("Native session: QA Parent · running")
          expect(sidebarLines).not.toContain("/omo-children")

          // when the mirror transitions and becomes malformed
          writeFileSync(goalsPath, JSON.stringify({
            version: 1,
            activeGoalId: "g2",
            goals: [
              { id: "g1", title: "Ship live TUI overview", status: "complete", successCriteria: [] },
              { id: "g2", title: "Verify stock QA", status: "in_progress", successCriteria: [] },
            ],
          }))
          const updated = collectFakeLines(panelBox)
          writeFileSync(goalsPath, "{")
          const malformed = collectFakeLines(panelBox)

          // then the reactive overview accessor reads fresh state
          expect(updated).toContain("OmO goals: 1/2 complete")
          expect(updated).toContain("OmO goal: Verify stock QA · in progress")
          expect(malformed).toContain("OmO goals: unavailable")
          expect(malformed).toContain("Native session: QA Parent · running")
        } finally {
          for (const dispose of disposers) dispose()
        }
      })
    })

    it("#given the overview timer #when the plugin disposes #then the interval is registered and cleared", () => {
      withDirectory((directory) => {
        // given
        const originalSetInterval = globalThis.setInterval
        const originalClearInterval = globalThis.clearInterval
        const intervals: Array<{ readonly callback: () => void; readonly ms: number }> = []
        const cleared: unknown[] = []
        globalThis.setInterval = ((callback: () => void, ms: number) => {
          intervals.push({ callback, ms })
          return 77 as unknown as ReturnType<typeof setInterval>
        }) as unknown as typeof setInterval
        globalThis.clearInterval = ((id: unknown) => {
          cleared.push(id)
        }) as unknown as typeof clearInterval
        const host = overviewHost({ directory, sessionID: "ses_parent", status: "idle", jobs: [] })
        try {
          // when
          const disposers = registerTuiSlots(host.context, fakeSolid().runtime, true, directory)
          intervals[0]?.callback()
          for (const dispose of disposers) dispose()
        } finally {
          globalThis.setInterval = originalSetInterval
          globalThis.clearInterval = originalClearInterval
        }

        // then
        expect(intervals).toHaveLength(1)
        expect(intervals[0]?.ms).toBe(1_000)
        expect(cleared).toEqual([77])
      })
    })
  })
})

type FakeNode = {
  readonly kind: string
  readonly props: Record<string, unknown>
  readonly children: unknown[]
}

function fakeSolid() {
  const runtime = {
    createElement: (kind: string): FakeNode => ({ kind, props: {}, children: [] }),
    setProp: (node: FakeNode, name: string, value: unknown) => {
      node.props[name] = value
    },
    insert: (node: FakeNode, content: unknown) => {
      node.children.push(content)
    },
  }
  return { runtime: runtime as unknown as typeof import("@opentui/solid") }
}

function resolveFake(value: unknown): unknown {
  let current = value
  while (typeof current === "function") {
    current = (current as () => unknown)()
  }
  if (!Array.isArray(current)) return current
  const resolved: unknown[] = []
  for (const item of current) {
    const value = resolveFake(item)
    if (Array.isArray(value)) resolved.push(...value)
    else resolved.push(value)
  }
  return resolved
}

function collectFakeLines(node: FakeNode): string[] {
  if (node.kind === "text") {
    return [flattenFakeText(resolveFake(node.children))]
  }
  const resolved = resolveFake(node.children)
  const children = Array.isArray(resolved) ? resolved : [resolved]
  return children.flatMap((child) =>
    child && typeof child === "object" && "kind" in child ? collectFakeLines(child as FakeNode) : [],
  )
}

function flattenFakeText(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number") return String(value)
  if (Array.isArray(value)) return value.map(flattenFakeText).join("")
  return ""
}

function overviewHost(input: {
  readonly directory: string
  readonly sessionID: string
  readonly status: "idle" | "running"
  readonly jobs: NativeJobs
}) {
  const slots: SlotClaim[] = []
  const session = {
    id: input.sessionID,
    projectID: "project",
    title: "QA Parent",
    agent: "qa-main",
    model: { providerID: "openai", id: "gpt-fake", variant: "high" },
    tokens: { input: 80, output: 40, reasoning: 0, cache: { read: 0, write: 0 } },
    location: { directory: input.directory },
    time: { created: 1, updated: 2 },
  }
  const context = {
    data: {
      session: {
        get: (sessionID: string) => sessionID === input.sessionID ? session : undefined,
        status: () => input.status,
      },
      job: { list: () => input.jobs },
    },
    keymap: { dispatch: () => undefined },
    ui: {
      router: { current: () => ({ type: "session", sessionID: input.sessionID }) },
      panel: { current: () => undefined },
      slot: (claim: SlotClaim) => {
        slots.push(claim)
        return () => {
          const index = slots.indexOf(claim)
          if (index >= 0) slots.splice(index, 1)
        }
      },
    },
  } as unknown as Context
  return { context, slots }
}
