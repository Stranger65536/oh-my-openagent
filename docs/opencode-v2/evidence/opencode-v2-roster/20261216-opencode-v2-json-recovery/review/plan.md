# JSON error recovery port plan

Base: reviewed OpenCode 2.5.1 preview candidate from `opencode-v2-stock-preview-integration` (26 paths copied into `opencode-v2-json-recovery` worktree, uncommitted). V1 oracle: `packages/omo-opencode/src/hooks/json-error-recovery/hook.ts`.

## Task 1: Port V1 JSON recovery to the V2 preview

- Export `JSON_ERROR_REMINDER_MARKER` from the V1 hook so V1 and V2 use one marker.
- Add `packages/omo-opencode/src/opencode-v2/json-error-recovery.ts`:
  - pure `applyJsonErrorRecovery(event)` for completed stock `tool.hook("execute.after")` events; preserve V1 tool exclusions (case-insensitive), patterns, exact reminder, idempotency marker; only append to model-visible text content and never change `result.output` or `result.metadata`; ignore error events and non-text content.
  - `registerJsonErrorRecovery(ctx, config)`: register only when config is valid and `disabled_hooks` does not contain `"json-error-recovery"`; return cleanup that calls `registration.dispose()`.
- Wire registration in `server-entry.ts` beside `registerAgents`; always dispose both registrations on cleanup and on partial setup failure.
- Update the test host mock for `ctx.tool` in `register-agents.test.ts`.
- Add unit tests in `packages/omo-opencode/src/opencode-v2/json-error-recovery.test.ts` and a server-entry registration/gating test. Cover matching, exact reminder, excluded tools case-insensitively, disabled hooks, idempotency, non-matching/error/non-text results, structured output/metadata preservation, cleanup, and file/string content handling where applicable.
- Run the new test file and existing `register-agents.test.ts`, plus the existing V1 json-error-recovery test file. Keep the work uncommitted.

## Task 2: Independent review

Review the uncommitted diff for spec compliance, V1 behavior parity, stock public API fit, minimality and test quality. Fix any critical/important findings in the implementer worktree.

## Task 3: Stock OpenCode 2.5.1 QA

Build the preview in a temporary copy or use built candidate with the new source, then run an isolated stock Windows 2.5.1 CLI QA proving:
- enabled hook appends the V1 reminder to the next model-visible text result under the original call ID;
- V1 exclusions/marker and structured output/metadata are preserved;
- `disabled_hooks: ["json-error-recovery"]` matches native behavior;
- `experimentalV2` absent/false leaves native behavior unaffected;
- isolated DB/config proof and cleanup; save report + checksums under `.omo/evidence/20261216-opencode-v2-json-recovery/`.
