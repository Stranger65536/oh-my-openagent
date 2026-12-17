import { describe, expect, test } from "bun:test"
import type { ExecutorContext } from "./executor-types"
import { resolveCategoryExecution } from "./category-resolver"
import { resolveSubagentExecution } from "./subagent-resolver"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"

function createClient(
  agents: Array<{
    name: string
    mode: "primary" | "subagent" | "all"
    model?: string | { providerID: string; modelID: string }
  }>,
) {
  return unsafeTestValue<ExecutorContext["client"]>({
    app: { agents: async () => ({ data: agents }) },
    session: {},
    config: {},
  })
}

const CATEGORY_ARGS = {
  description: "Resolve category",
  load_skills: [],
  prompt: "Do the deep work.",
  run_in_background: false,
}

const SUBAGENT_ARGS = {
  description: "Resolve subagent",
  load_skills: [],
  prompt: "Do the work.",
  run_in_background: false,
  subagent_type: "atlas",
}

describe("delegate-task available models catalog", () => {
  test("resolves a gated category from the override catalog without the V1 connected-provider cache", async () => {
    //#given
    const override = new Set(["openai/gpt-6.3-astra"])

    //#when
    const withoutOverride = await resolveCategoryExecution(
      { ...CATEGORY_ARGS, category: "deep" },
      { client: createClient([]) },
      undefined,
      undefined,
    )
    const withOverride = await resolveCategoryExecution(
      { ...CATEGORY_ARGS, category: "deep" },
      { client: createClient([]), availableModelsCatalog: override },
      undefined,
      undefined,
    )

    //#then
    expect(withoutOverride.error).toContain("requires model")
    expect(withOverride.error).toBeUndefined()
    expect(withOverride.actualModel).toBe("openai/gpt-6.3-astra")
    expect(withOverride.categoryModel).toEqual({
      providerID: "openai",
      modelID: "gpt-6.3-astra",
      variant: "medium",
    })
  })

  test("resolves a subagent model against the override catalog", async () => {
    //#given
    const client = createClient([
      {
        name: "atlas",
        mode: "subagent",
        model: { providerID: "openai", modelID: "gpt-6.3-astra" },
      },
    ])
    const executorCtx: ExecutorContext = {
      client,
      manager: {} as never,
      directory: "/tmp/available-models-override",
      availableModelsCatalog: new Set(["openai/gpt-6.3-astra"]),
    }

    //#when
    const result = await resolveSubagentExecution(SUBAGENT_ARGS, executorCtx, "sisyphus", "", {
      allowPrimaryAgentDelegation: true,
    })

    //#then
    expect(result.error).toBeUndefined()
    expect(result.agentToUse).toBe("atlas")
    expect(result.categoryModel).toEqual({ providerID: "openai", modelID: "gpt-6.3-astra" })
  })
})
