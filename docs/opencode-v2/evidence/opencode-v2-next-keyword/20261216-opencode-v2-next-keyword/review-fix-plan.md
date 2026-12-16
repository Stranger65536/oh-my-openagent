# Keyword preview review fixes

1. Extend `packages/omo-opencode/src/opencode-v2/keyword-hooks.test.ts` to reproduce a completed Plan turn followed by a Build turn and a skill attachment that quotes the exact Team Mode appendix. Observe both fail on the existing adapter and capture the short RED output.
2. Change `packages/omo-opencode/src/opencode-v2/keyword-hooks.ts` to derive original agent eligibility from the stock ordered transcript independently of current model rendering. Shape only the identifiable human prompt text. Preserve provider retry behavior and prompt/metadata storage.
3. Extend the local stock fixture with an actual Plan to Build switch and native skill attachment. Rerun focused keyword, V2, V1 detector/chat and V2 run tests, adapter typecheck, diff check and isolated stock QA. Update `task-1-report.md` with the exact evidence and remaining limits.
