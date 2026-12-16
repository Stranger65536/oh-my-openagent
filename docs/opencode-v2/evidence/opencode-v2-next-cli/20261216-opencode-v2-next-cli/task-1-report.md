# Lane 3: headless OmO run on stock OpenCode 2.5.1

Local changes in worktree `opencode-v2-next-cli`, base `0614f9cc09`, parent task `issue-.21`. Changes are uncommitted.

## Descendant activation during a second link scan

`v2-completion.ts` retains the related session IDs found during the first traversal. Refreshed activity is intersected with those IDs locally. If a new unknown active ID requires the bounded second traversal, the runner retains the links from both walks and takes a fresh activity sample after the second. Only related activity blocks completion; unrelated churn never triggers a third traversal. `run-v2.test.ts` starts an already linked grandchild during the second traversal, after an unrelated ID caused the rescan, and checks that neither the JSON result nor the completion hook is delivered before release.

| Review verification | Observed result | Artifact |
| --- | --- | --- |
| Targeted RED | 2 pass, 1 fail. The second-scan grandchild started, but no waiting poll followed. The first-scan and unrelated-activity controls already passed. | `late-descendant-red.txt` |
| Targeted GREEN and V2 CLI suite | All 3 targeted scenarios passed. The full `run-v2.test.ts` file then passed all 23 tests (89 assertions), including no early stdout or hook delivery during the second scan and exactly one hook receipt once idle. | `late-descendant-green.txt`, `late-descendant-run-v2.txt` |
| Pinned Bun 1.4.4 focused CLI, discovery, startup SIGINT and binary resolver tests, repeated unchanged | Both runs: 67 pass, 1 POSIX-only skip, 5 fail. Two automatic-bind fixtures and the stalled-version SIGINT fixture failed temporary directory cleanup with Windows `EPERM`; the global teardown reported those leftovers. The protected explicit-port fixture received HTTP 503 on the first run and did not record the expected contender port on the repeat. Those failures are in connection/startup fixtures before, or independent of, V2 completion. | `late-descendant-focused.txt`, `late-descendant-focused-repeat.txt` |
| Adapter typecheck and `git diff --check` | Exit 0 for both; 2,385 typechecked files. Untracked source files also passed whitespace checks. | `late-descendant-typecheck.txt`, `late-descendant-diff-check.txt` |
| Isolated stock 2.5.1: `stock-smoke.mjs late-descendant-stock-smoke.json --drop-response --linked-child` | Exit 0, including a real linked child without a registered job, native todo/background completion, real Ctrl+C, owned/attach, and lost-response recovery. The sandbox was removed; config hashes and sampled live counts (1 V1, 246 V2) were unchanged. The precise second-scan interleaving was verified by the CLI fixture. | `late-descendant-stock-smoke.json`, `late-descendant-stock-smoke.txt` |
| `graphify update .` | Exit 0. Refreshed the graph and returned generated files to ignored evidence. | `late-descendant-graphify.txt`, `graphify-out/` |

## Final scoped review follow-up

`v2-completion.ts` still refreshes activity after a negative linked-session scan. The refreshed parent is checked directly, and only newly active IDs that match the run's descendant tree can block completion. A new candidate causes at most one additional paginated link walk per completion check. Changing unrelated IDs no longer reset the quiet period. `run-v2.test.ts` gives an attached server idle descendants and a different unrelated active ID on every read, then checks the single JSON result and `--on-complete` receipt.

| Final review verification | Observed result | Artifact |
| --- | --- | --- |
| Targeted RED | 0 pass, 1 fail. Activity refreshed multiple times under continuous unrelated churn, but the CLI never settled and the fixture circuit breaker returned exit 143. | `final-review-red.txt` |
| Targeted GREEN | 2 pass, 0 fail. Unrelated churn now allows exit 0 with one result and one hook invocation. The existing test still waits when a linked grandchild starts during the final paginated scan. | `final-review-green.txt` |
| Pinned Bun 1.4.4 focused CLI, connection, startup SIGINT and binary resolver tests | 70 pass, 1 POSIX-only skip, 0 fail (227 assertions). | `final-review-focused.txt` |
| Adapter typecheck and `git diff --check` | Exit 0 for both; 2,385 typechecked files. Untracked source files also passed whitespace checks. | `final-review-typecheck.txt`, `final-review-diff-check.txt` |
| Isolated stock 2.5.1: `stock-smoke.mjs final-review-stock-smoke.json --drop-response --linked-child` | Exit 0. Stock linked-child gating, native todo and background completion, real Ctrl+C, owned/attach, and lost-response recovery passed. The sandbox was removed; sampled config hashes and live counts (1 V1, 245 V2) were unchanged. Unrelated churn itself was exercised in the CLI regression fixture. | `final-review-stock-smoke.json`, `final-review-stock-smoke.txt` |
| `graphify update .` | Exit 0. Refreshed the graph and returned generated files to ignored evidence. | `final-review-graphify.txt`, `graphify-out/` |

## Scoped re-review follow-up

- `v2-run.ts` and `v2-http.ts`: A retryable exact-ID DELETE or its reconciliation read can fail without ending SIGINT cleanup early. The runner keeps checking the original ID until the existing three-second deadline. A failed request cannot confirm the deletion of an observed queue item. Permanent errors still report unconfirmed cancellation; no prompt is reposted. The added case returns one HTTP 503 and an immediate message 404 before allowing the original POST to commit.
- `v2-completion.ts`: After a negative paginated descendant scan, read activity again and invalidate the quiet check if the set of active IDs changed. The strengthened `run-v2.test.ts` fixture starts the grandchild during the final link walk, holds it through another completion poll, and checks that neither stdout nor the completion hook fires before release.

| Scoped re-review verification | Observed result | Artifact |
| --- | --- | --- |
| Targeted RED | 1 pass, 2 fail: HTTP 204 control passed; HTTP 503 case returned 130 without issuing the interrupt; the grandchild started during the walk and the runner returned without another poll. | `re-review-red.txt` |
| Targeted GREEN | 3 pass, 0 fail (18 assertions). Original prompt posted once in each cancellation case; both recovered and interrupted. The child case waited, kept stdout and the hook quiet, and produced one successful result and one hook receipt after release. | `re-review-green.txt` |
| Pinned Bun 1.4.4: focused CLI, discovery, startup SIGINT and binary tests | 69 pass, 1 POSIX-only skip, 0 fail (223 assertions). | `re-review-focused.txt` |
| Adapter typecheck and `git diff --check` | Exit 0 for both; 2,385 typechecked files. The two untracked source files also passed whitespace checks. | `re-review-typecheck.txt`, `re-review-diff-check.txt` |
| Isolated stock 2.5.1: `stock-smoke.mjs re-review-stock-smoke.json --drop-response --linked-child` | Exit 0. Confirmed linked activity without a registered job delayed the real parent's result, and reran native todo/background, real Ctrl+C, owned/attach and lost-response checks. Sandbox removed; config hashes and live counts (1 V1, 245 V2) unchanged. The exact 503 and link-walk race orderings are verified by the deterministic CLI fixture. | `re-review-stock-smoke.json`, `re-review-stock-smoke.txt` |
| `graphify update .` | Exit 0. Refreshed the graph and returned the generated files to ignored evidence. | `re-review-graphify.txt`, `graphify-out/` |

## Independent review follow-up

| Finding | Fix and observed regression coverage |
| --- | --- |
| SIGINT during delayed admission (`v2-run.ts`, `v2-http.ts`) | A DELETE response of 204 proves nothing if the exact ID was absent. The runner checks the public inbox for the ID, deletes exact queued input, and keeps checking for delivery within the same three-second budget. It interrupts a still-attributable execution and reports unconfirmed cancellation if the admission remains absent. The fixture released the original held POST only after the first DELETE and a second missing message read. The follow-up delivered and interrupted the original ID with one prompt POST. A permanently absent ID returned 130 and reported the uncertainty, with no session-wide interrupt. |
| Todo snapshot changes while checking activity (`v2-transcript.ts`, `v2-completion.ts`) | The projection records its newest transcript message ID. After the final quiet activity check, a one-message transcript read must match that watermark. Both directions are covered: a continuation that completes the todo changes exit 1 to 0, and a continuation that adds a pending todo changes exit 0 to 1. The original turn still owns the summary and count. |
| Active same-host linked descendants without jobs (`v2-completion.ts`, `v2-http.ts`) | The runner checks the public activity map against descendants discovered through paginated `parentID` lists, only when other sessions are active. `run-v2.test.ts` holds a grandchild on the second branch page, leaves an unrelated session active, and proves stdout and `--on-complete` stay quiet until the child is released. |

| Review verification | Observed result | Artifact |
| --- | --- | --- |
| Review-only regressions before implementation | 0 pass, 5 fail: missed late interruption; no unconfirmed-cancellation diagnostic; wrong codes for both todo races; premature linked-child result. | `review-red.txt` |
| Review-only regressions after implementation | 5 pass, 0 fail (19 assertions), including checks for no early stdout and no hook execution before child release. | `review-green.txt` |
| Pinned Bun 1.4.4 focused CLI, connection, startup SIGINT and binary resolver tests | 68 pass, 1 POSIX-only skip, 0 fail. | `review-focused.txt` |
| Pinned Bun: `bun test packages/omo-opencode/src/cli/run` | 247 pass, 1 POSIX-only skip, 1 fail in the same global `.bun-4143746266-b40495bfee7752e2.dll` teardown; no behavioral failures. | `review-run-tests.txt` |
| Adapter typecheck and diff check | Exit 0 for both; 2,385 typechecked files. The two untracked source files also passed whitespace checks. | `review-typecheck.txt`, `review-diff-check.txt` |
| Stock 2.5.1: `stock-smoke.mjs review-stock-smoke.json --drop-response --linked-child` | Exit 0. A manually created public linked session had a held provider call, was in `/api/session/active`, and had no public background job. The parent CLI reported waiting for the linked child before release and returned success with the child inactive. The original stock checks (native todos, background continuation, real Windows Ctrl+C, lost admission response) also passed. The private sandbox was removed, config hashes matched, and live counts stayed at 1 V1 and 245 V2. | `review-stock-smoke.json`, `review-stock-smoke.txt` |
| `graphify update .` | Exit 0. Refreshed the graph to 163,923 nodes and returned the generated files to ignored evidence. | `review-graphify.txt`, `graphify-out/` |

## Changed paths

All source paths below are under `packages/omo-opencode/src/cli/run/`.

| Path | Behavior |
| --- | --- |
| `v2-progress.ts`, `v2-http.ts` | `--verbose` subscribes to authenticated public SSE before admission, with a one-second handshake budget. Delivery correlation gates text deltas, tool starts, and retries. `--json --verbose` emits structured progress lines on stderr alongside ordinary diagnostics, and stdout remains one final `RunResult`. Human verbose mode reports delivery, tool and waiting states and prints the reconciled answer once. Closed, unavailable or malformed SSE falls back to reading the transcript. |
| `v2-completion.ts`, `v2-transcript.ts` | A successful direct turn waits for running and unconsumed public background jobs (including descendant jobs), queued non-user input, and active parent or linked descendant sessions. Two quiet observations guard the job-to-continuation handoff, and the transcript watermark guards the final todo snapshot. The latest completed stock native `todowrite` defines the session's todo list, honoring the staged revert boundary. An unfinished list after settlement returns exit 1 without injecting a prompt. The original admission owns the result message count and summary. |
| `v2-run.ts`, `v2-http.ts`, `runner.ts` | SIGINT aborts the client read/admission immediately, then has three seconds to reconcile the known ID, delete queued input, or interrupt the still-attributable execution. A terminal turn waiting on related work is not interrupted again. Safe reads retry bounded transient errors; an ambiguous inbox deletion still rechecks exact delivery and the prompt is never reposted. The V2 signal handler stays installed through owned cleanup, with an interrupted or cleanup-failure JSON result as appropriate. V1 run logic is retained. |
| `run-v2.test.ts` | Expanded the existing CLI subprocess/HTTP fixture with correlated SSE and lost stream, running/unconsumed jobs and queued/active continuation, durable native todo updates, read and DELETE failures, held admission, and signal racing completion. |

## RED and GREEN

| Verification | Observed result | Artifact |
| --- | --- | --- |
| Pinned Bun 1.4.4: `bun test packages/omo-opencode/src/cli/run/run-v2.test.ts`, before implementation | 7 pass, 7 fail. Missing progress and settlement, a pending native todo returned success, transcript and ambiguous DELETE HTTP 503 returned failure, SIGINT during held admission missed the four-second circuit breaker (fixture exit 143), and a signal at settlement incorrectly returned 0. | `red.txt` |
| Focused refinement RED | The running-only job filter let the first inbox read happen before a completed-but-unconsumed job cleared; an unacknowledged SSE stream emitted no fallback diagnostic. Both added assertions failed before their fixes. | `refinement-red.txt` |
| Pinned Bun: `bun test` on `run-v2.test.ts`, `server-connection.test.ts`, `startup-sigint.test.ts`, `opencode-binary-resolver.test.ts` | 63 pass, 1 POSIX-only skip, 0 fail (196 assertions). An earlier run concurrent with typecheck timed out the first child before it made an HTTP request; that receipt is retained separately. | `focused-green.txt`, `green-first.txt` |
| Pinned Bun: `bun test packages/omo-opencode/src/cli/run` | 242 pass, 1 POSIX-only skip, 1 failure only in the global teardown for `.bun-4143746266-b40495bfee7752e2.dll` (exit 1). The prior CLI lane recorded the same DLL on this runner. No `run` behavioral test failed. | `run-tests.txt` |
| Pinned Bun: `bun test packages/omo-opencode/src/cli` | 941 pass, 3 skip, 22 fail (exit 1). Failures: 2 timeouts in `native-wording-guard.test.ts`; 16 installer tests requiring symlink creation (`legacy-omo-bin.test.ts`, `repair-legacy-omo-bin.test.ts`, `run-native-install.test.ts`, `verify-omo-command.test.ts`); 3 service-auth setup failures because the bundle contains two `public_keys_hex` literals (`accounts-closed.test.ts`, `closed-device-login.test.ts`, `state-file-cli.test.ts`); 1 global DLL teardown failure. The 21 failures outside `run` were not separately baselined in this lane. | `cli-tests.txt` |
| Pinned Bun: `bun check --no-script --all -p packages/omo-opencode/tsconfig.json`; `git diff --check` | Exit 0 for both; 2,385 typechecked files. | `typecheck.txt`, `diff-check.txt` |
| `graphify update .` | Exit 0. Rebuilt the AST graph (163,918 nodes); extraction warnings outside the edited paths. Generated graph files were moved to ignored evidence. | `graphify.txt`, `graphify-out/` |

`SHA256SUMS` covers the decisive logs and the stock receipt. A pinned-Bun socket-reset probe also confirmed a loopback `ECONNRESET` is a `TypeError`, which falls within the read retry classification.

## Isolated stock QA

Ran `node .omo/evidence/20261216-opencode-v2-next-cli/stock-smoke.mjs stock-smoke.json --drop-response` with `OMO_QA_PYTHON` set to the local Python executable for the Windows console signal driver. The stock 2.5.1 executable and Bun 1.4.4 matched the prior lane's binary hashes. The local Responses fixture made no real provider requests.

- Owned create and authenticated resume exited 0. The owned port closed and resume used the same ID. One correlated final result was parsed from stdout, with actual delivery, text delta, and tool progress observed on stderr.
- Provider rejection returned exit 1. Native `todowrite` with an unfinished item returned exit 1; completing that item in the same session returned exit 0.
- The background shell fixture could only exit after OmO reported `waiting: background jobs`. The resumed parent provider was held until OmO reported `waiting: session activity`. The original answer and its two assistant messages remained the result; the completion hook wrote exactly one record with the expected session, exit code and message count.
- A real `CTRL_C_EVENT` was sent to the CLI's private Windows console after a stock text delta and before provider completion. OmO exited 130 with one failure result, the provider connection closed, and the public transcript showed `idle/outcome:"interrupted"`.
- A loopback proxy discarded the accepted admission response. OmO recovered by the exact caller message ID and exited 0.

Artifacts: `stock-smoke.mjs`, `send-ctrl-c.py`, `stock-smoke.json`, and `stock-smoke.txt`. The sandbox had private HOME/USERPROFILE, AppData, XDG, temp and DB paths. `debug paths db` matched the sandbox database. It was removed; sandbox config and sampled live config hashes were unchanged, and read-only live counts remained 1 V1 and 242 V2. The receipt omits credentials and authorization headers; prompts, provider output and job data are synthetic.

## Remaining gaps

- The public interrupt endpoint is session-wide. An execution can change between the transcript check and the interrupt request; atomic execution-ID cancellation requires a stock API change. An admission that commits after the bounded cancellation window, or an unreachable host, cannot be confirmed stopped. Unconfirmed cancellation is reported on stderr with exit 130. No blanket job/child cancellation is sent, and attached hosts remain running.
- Completion covers same-host parent and linked descendant activity, the stock background job list, and publicly visible queued handoffs. The public activity map does not prove that work in another server process or work without observable linkage has settled. The observations are not atomic. The CLI does not infer child failures or guarantee delivery of an idle child's output. A later synthetic continuation outcome does not replace the original run's attributed result, and overlapping input before the direct terminal outcome remains ambiguous.
- Native todo projection applies to published completed `todowrite` input, including persisted items on resume. There is no stock public OmO todo/plan/goal/team or continuation-marker bridge. A quiet session with unfinished todos fails rather than scheduling V1-style continuation; an already active or queued stock continuation can settle them. No durable SSE replay is assumed.
- Stock 2.5.1 has no todo snapshot endpoint. In the absence of a recent completed `todowrite`, completion may need to page through the session transcript to establish that there are no native todos. Throughput on long remote transcripts was not measured.
- Config and OAuth commands are outside this slice. `config migrate` still handles local OmO config migration; stock V2 effective-config import/write behavior and plugin/provider/integration registration were not exercised. Existing `mcp oauth login/logout/status` target the OmO OAuth provider/token store; stock V2 host credential interoperability and login/status/revocation have not been established. There are no placeholder handlers.
- Startup errors before the host is identified and CLI argument errors retain the existing diagnostic path. The single JSON-result contract applies after V2 connection selection. No packaged entry point, POSIX stock run, or Linux/macOS console signal was exercised in this lane.
