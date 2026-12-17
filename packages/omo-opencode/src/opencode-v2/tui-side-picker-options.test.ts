import { describe, expect, test } from "bun:test"

import { buildSidePickerOptions, parseSidePickerValue } from "./tui-side-picker-options"

describe("OpenCode 2 side picker options", () => {
  test("#given retained sides and a side current session #when options build #then Main numbered sides and New side are distinct with current preselected", () => {
    // given
    const sides = [
      { id: "ses_side_1", title: "BTW · first retained question", description: "Idle · ses_side_1" },
      { id: "ses_side_2", title: "BTW · second retained question", description: "Succeeded · ses_side_2" },
    ]

    // when
    const result = buildSidePickerOptions({
      parent: { id: "ses_parent", title: "Main implementation" },
      currentSessionID: "ses_side_2",
      sides,
    })

    // then
    expect(result.options.map((option) => option.title)).toEqual([
      "Main · Main implementation",
      "OmO side #1 · first retained question",
      "OmO side #2 · second retained question",
      "New OmO side",
    ])
    expect(result.options.map((option) => option.category)).toEqual([
      "Main conversation",
      "Retained OmO side sessions",
      "Retained OmO side sessions",
      "Actions",
    ])
    expect(result.options.map((option) => option.value)).toEqual([
      "session:ses_parent",
      "session:ses_side_1",
      "session:ses_side_2",
      "new:ses_parent",
    ])
    expect(result.options.map((option) => option.description)).toEqual([
      "ses_parent",
      "Idle · ses_side_1",
      "Succeeded · ses_side_2",
      "Start another retained side conversation",
    ])
    expect(result.current).toBe("session:ses_side_2")
  })

  test("#given the main session is current #when options build #then Main is preselected", () => {
    // given
    const sides = [{ id: "ses_side", title: "Side", description: "Idle · ses_side" }]

    // when
    const result = buildSidePickerOptions({
      parent: { id: "ses_parent", title: "Main" },
      currentSessionID: "ses_parent",
      sides,
    })

    // then
    expect(result.current).toBe("session:ses_parent")
  })

  test("#given untitled rows #when options build #then readable fallbacks replace empty labels", () => {
    // given
    const sides = [
      { id: "ses_side", title: "BTW · ", description: "Idle · ses_side" },
      { id: "ses_side_2", title: " \n ", description: "Idle · ses_side_2" },
    ]

    // when
    const result = buildSidePickerOptions({
      parent: { id: "ses_parent", title: " \n " },
      currentSessionID: "ses_missing",
      sides,
    })

    // then
    expect(result.options[0]?.title).toBe("Main · Untitled conversation")
    expect(result.options[1]?.title).toBe("OmO side #1 · Untitled side")
    expect(result.options[2]?.title).toBe("OmO side #2 · Untitled side")
    expect(result.current).toBe("session:ses_parent")
  })

  test("#given no retained sides #when options build #then an explanatory disabled row points to New side", () => {
    // given / when
    const result = buildSidePickerOptions({
      parent: { id: "ses_parent", title: "Main" },
      currentSessionID: "ses_parent",
      sides: [],
    })

    // then
    expect(result.options).toEqual([
      expect.objectContaining({ title: "Main · Main", value: "session:ses_parent" }),
      expect.objectContaining({
        title: "No retained OmO side sessions yet",
        value: "empty",
        description: "Choose New side to start one",
        disabled: true,
      }),
      expect.objectContaining({ title: "New OmO side", value: "new:ses_parent" }),
    ])
  })

  test("#given picker values #when parsed #then session and new selections resolve and malformed values fail closed", () => {
    expect(parseSidePickerValue("session:ses_side")).toEqual({ type: "session", sessionID: "ses_side" })
    expect(parseSidePickerValue("new:ses_parent")).toEqual({ type: "new", parentSessionID: "ses_parent" })
    expect(parseSidePickerValue("session:")).toBeUndefined()
    expect(parseSidePickerValue("new:")).toBeUndefined()
    expect(parseSidePickerValue("empty")).toBeUndefined()
    expect(parseSidePickerValue("ses_side")).toBeUndefined()
  })
})
