# Lane 1: HOK-01 keyword preview

Implemented in `opencode-v2-next-keyword` at `0614f9cc09`. The patch is uncommitted and ready for integration.

## Changed paths

- `packages/omo-opencode/src/opencode-v2/keyword-hooks.ts`: public `session.hook("prompt")` admits enabled keyword types with session- and message-bound metadata. `session.hook("context")` checks the active request window against stock stored **user** records, revalidates admitted types against the original text, originating agent and current settings, and renders guidance with the resolved model. No transcript rewrite or persistent side store. A literal user `/stop-continuation` ends explicit carry-forward from that point.
- `packages/omo-opencode/src/opencode-v2/server-entry.ts`: registers both hooks only for the opt-in preview with a valid config. Preserves roster, JSON recovery and write guard cleanup and rolls back registrations on setup failure.
- `packages/omo-opencode/src/hooks/keyword-detector/{constants,detector,hook}.ts`: share matching, the continuation marker and the stop regex. V1 keeps its existing hook behavior and still renders prompt text through the same owners.
- `packages/omo-opencode/src/opencode-v2/{keyword-hooks.test,session-hook-test-host,register-agents.test,write-existing-file-guard.test}.ts`: V2 boundary tests and host fixture wiring.

Existing V2 `run` admits the original text at `/api/session/:id/prompt`, so it uses the same hooks when attached to an opted-in preview. No second injection path or CLI change was needed.

## RED/GREEN on Bun 1.4.4 (`38afee6c8`)

| Check | Result | Evidence |
| --- | --- | --- |
| New keyword boundary tests before production edits | 4 negative controls passed, 7 tests failed: missing guidance, restoration, model routing, system default, enabled Team guidance and registration rollback. | [`red.log`](red.log) |
| Stock skill part ordering follow-up before fix | 1 failed: guidance was attached to skill text rather than the stored human text. | [`attachment-red.log`](attachment-red.log) |
| `bun test packages/omo-opencode/src/opencode-v2/keyword-hooks.test.ts --reporter=dot` | 12 passed | [`focused-green.log`](focused-green.log) |
| `bun test packages/omo-opencode/src/opencode-v2 packages/omo-opencode/src/hooks/keyword-detector packages/omo-opencode/src/cli/run/run-v2.test.ts --reporter=dot` | 211 passed across 14 files | [`green.log`](green.log) |
| `bun test packages/omo-opencode/src/plugin/chat-message.test.ts --reporter=dot` | 37 passed | [`v1-chat.log`](v1-chat.log) |
| `bun check --no-script --all -p packages/omo-opencode/tsconfig.json` | No errors in 2,385 files | [`typecheck.log`](typecheck.log) |
| `git diff --check` and `git diff --no-index --check -- NUL <new file>` | Clean | Worktree check |

### Independent review follow-up

- A completed Plan turn now remains ineligible after a switch to Build. The adapter walks native assistant and agent-switch records to determine the original turn's agent separately from the resolved request model. When a switch's prior agent is unknown and no assistant establishes it, the adapter skips that historical turn.
- A skill quoting the exact Team appendix no longer suppresses expansion. Stock places embedded skill text first; the adapter finds the human slot from the stored skill parts and expands it only if the original human text is still there. This also leaves already-expanded request drafts alone.

| Check after review | Result | Evidence |
| --- | --- | --- |
| Focused tests before fixes | Both review regressions failed; the other 11 tests passed. | [`review-red.log`](review-red.log) |
| Focused keyword tests after fixes | 13 passed | [`review-focused-green.log`](review-focused-green.log) |
| All `opencode-v2` tests | 90 passed across 5 files | [`review-v2.log`](review-v2.log) |
| V2, V1 detector/chat and V2 run suites in one command | 249 passed across 15 files | [`review-green.log`](review-green.log) |
| Adapter typecheck | No errors in 2,385 files | [`review-typecheck.log`](review-typecheck.log) |
| Tracked and new source whitespace | Clean | [`review-diff-check.log`](review-diff-check.log) |

### Re-review: earlier context hooks

The previous exact-text check could skip the appendix but still seed carry-forward. When an earlier hook rewrites the human part, the adapter now appends full guidance in its own request-only text part. It preserves the rewritten text, recognizes its own fallback part if the same draft is revisited, and applies the continuation marker on later turns with the full guidance already in request history.

| Check after re-review | Result | Evidence |
| --- | --- | --- |
| Focused tests before fix | The earlier-hook regression failed; 13 controls passed. | [`re-review-red.log`](re-review-red.log) |
| Focused keyword tests after fix | 14 passed | [`re-review-focused-green.log`](re-review-focused-green.log) |
| V2, V1 detector/chat and V2 run suites | 250 passed across 15 files | [`re-review-green.log`](re-review-green.log) |
| Adapter typecheck | No errors in 2,385 files | [`re-review-typecheck.log`](re-review-typecheck.log) |
| Tracked and new source whitespace | Clean | [`re-review-diff-check.log`](re-review-diff-check.log) |

## Stock OpenCode 2.5.1 evidence

[`stock-plugin.ts`](stock-plugin.ts) loads the actual V2 server entry and adds QA-only request classification, a bounded synthetic retry, and a public success event subscriber. Build and drive from the lane root:

```text
bun build .omo/evidence/20261216-opencode-v2-next-keyword/stock-plugin.ts --target=bun --format=esm --outfile .omo/evidence/20261216-opencode-v2-next-keyword/stock-plugin.bundle.js
node .omo/evidence/20261216-opencode-v2-next-keyword/verify-stock.mjs
```

The driver stages the bundle and required shared skill files into an isolated disposable plugin directory. It calls stock `serve`, `POST /api/session/:id/prompt`, the public wait endpoint, and transcript reads against a loopback Responses fixture. The pin's public [`SessionPrompt` and `SessionContext` declarations](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/plugin/src/promise/session.ts) expose the admission metadata and request messages. Stock [transcript lowering](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/session/model-request.ts) strips metadata before provider dispatch.

[`stock-receipt.json`](stock-receipt.json) records **6 profiles, 14 checks, 18 public execution success events and zero failures** on the current code. The stock GPT ultrawork and Team user-part SHA-256 values `9a4a087e82a64e03d4a50cf40b212ef0b769dbf16f87adf958d59d764f867fdd` and `a753f124efe50ea2577945966398e21b993f0e854cbbc6cde655d74a05f55ed6` equal the prior packaged V1 oracle for the same synthetic inputs. The `429 → 200` retry carried identical user parts. The next turn and the first turn after an actual process restart both received the marker; the fresh session did not. Stored text stayed intact, metadata stayed off the provider wire, and a synthetic user-role prompt carrying valid-looking metadata did not activate. Opt-out by keyword list, hook name, invalid config and preview off produced no expansion; configured default ultrawork appeared on the system route only.

The first follow-up used `POST /api/session/:id/agent` to switch a settled Plan session to Build and verified that neither historical ultrawork guidance nor a continuation marker appeared in the Build request. A native skill attachment containing the exact Team guide arrived as its own unchanged provider text part while the subsequent human part received the full Team appendix. The second follow-up registered a real `context` hook before preview setup; the wire carried its prefixed user text and the exact separate Ultrawork appendix, then carried both again on a plain follow-up with one new continuation marker. All six sandbox trees and providers were closed; the paired read-only live SQLite counts were unchanged (`session=1`, `session_v2=244`), config digests agreed, and no non-fixture proxy requests occurred. Callback disposal and partial failure are covered at the typed hook boundary. Raw provider bodies, full prompts, credentials and auth headers are omitted from the receipt. See [`SHA256SUMS`](SHA256SUMS).

## Remaining parity gaps

- Full V1 lifetime policy remains open: there is no restoration after the activation leaves the request window, native `/stop-continuation` command or continuation cancellation, migration of existing V1 activation, or qualification of hot config reload and actual fork/deletion behavior. Stored activation survives process restart while in the active window, deliberately unlike V1's process-local state.
- Transcript records establish historical agent eligibility; the current model still routes replayed guidance, so model switches can change historical bytes compared with V1's admission-time injection. Full V1 main-session, background-task and delegated child policy remains open. If an earlier plugin rewrites or displaces the original human part, the preview preserves it and emits a separate appendix; a later plugin can still remove request parts.
- Team Mode and Hyperplan expand their shared guidance; Team tool registration and orchestration, skill availability, and toasts are separate. `think`, effort/model override, provider denial/fallback, and primary-versus-auxiliary generation policy beyond the primary `context` hook are out of scope.
- Evidence covers the built preview adapter entry on stock Windows and the requested scoped suites. The integrated npm package and full monorepo suite were not rerun here.
