# Task 1: OpenCode 2 JSON recovery

Implemented in `opencode-v2-json-recovery` and left uncommitted for review.

## Changed paths

- `packages/omo-opencode/src/hooks/json-error-recovery/hook.ts` and `index.ts`: export the shared V1 marker; V1 recovery behavior is unchanged.
- `packages/omo-opencode/src/opencode-v2/json-error-recovery.ts`: pure `execute.after` transform and gated registration. For multipart results with multiple matches, append to the last matching text part once; a marker in any text part suppresses recovery.
- `packages/omo-opencode/src/opencode-v2/server-entry.ts`: register recovery alongside the roster and dispose both on unload or partial setup failure.
- `packages/omo-opencode/src/opencode-v2/json-error-recovery.test.ts` and `register-agents.test.ts`: cover V1 parity, stock event shapes, preservation, gates, disposal, and setup rollback.

## Verification

| Command | Result | Capture |
| --- | --- | --- |
| `bun test packages/omo-opencode/src/opencode-v2/json-error-recovery.test.ts packages/omo-opencode/src/opencode-v2/register-agents.test.ts packages/omo-opencode/src/hooks/json-error-recovery/index.test.ts` | RED: 53 passed, 12 expected failures before recovery and registration were implemented. GREEN: 65 passed, 0 failed. | `task-1-red.txt`, `task-1-green.txt` |
| `bun test packages/omo-opencode/src/opencode-v2 packages/omo-opencode/src/index.export-shape.test.ts packages/omo-opencode/src/hooks/json-error-recovery/index.test.ts` | 69 passed, 0 failed. | `task-1-preview-tests.txt` |
| `bun check --no-script --all -p packages/omo-opencode/tsconfig.json` | No type errors across 2,376 files. | `task-1-typecheck.txt` |
| `git diff --check` | Passed. Git reported a line-ending warning on the existing candidate's `bun.lock`. | |
| `bun test --only-failures` | Additional root run exited 1: 50,783 passed, 1,489 skipped, 1,461 failed, 34 errors. The log lists no failures in the three focused suites. Other failures include lazycodex launcher checks, missing generated skills, an SDK bundle-size limit, and Windows symlink permission errors. This run started before the review fix. | `task-1-root-tests.txt` |

The focused tests exercised the installed 2.5.1 SDK types and a fake host. Independent review and live stock OpenCode 2.5.1 QA with session DB isolation are Tasks 2 and 3 respectively.

`graphify update .` refreshed `graph.json` and `GRAPH_REPORT.md` under the local, untracked `graphify-out/` directory. The graph exceeded the HTML visualization size limit after the review fix.

## Review fix: model catalog cycle

- `packages/omo-opencode/src/opencode-v2/register-agents.ts` now returns the validator's `valid` flag alongside the roster config. Initial load and roster refresh retain the roster's existing acceptance rules.
- `packages/omo-opencode/src/opencode-v2/server-entry.ts` requires `valid` before passing config to JSON recovery. Both features share a single validation pass.
- `packages/omo-opencode/src/opencode-v2/register-agents.test.ts` supplies `"models": {"worker": {"model": "worker"}}` with `experimentalV2` enabled. Sisyphus still resolves `fixture/worker`, the tool result stays unchanged, and the tool hook is never registered.

| Command | Result | Capture |
| --- | --- | --- |
| `bun test packages/omo-opencode/src/opencode-v2/register-agents.test.ts -t "model catalog cycle"` | RED: the roster assertion passed, then the tool result unexpectedly included the V1 reminder. | `task-1-review-red.txt` |
| Original three-file command above | GREEN: 66 passed, 0 failed. | `task-1-review-green.txt` |
| Broader preview command above | 70 passed, 0 failed. | `task-1-review-preview-tests.txt` |
| `bun check --no-script --all -p packages/omo-opencode/tsconfig.json` | No type errors across 2,376 files. | `task-1-review-typecheck.txt` |
| `git diff --check` | Passed, with the candidate's existing `bun.lock` line-ending warning. | |

Live stock QA remains Task 3. The review fix is uncommitted.
