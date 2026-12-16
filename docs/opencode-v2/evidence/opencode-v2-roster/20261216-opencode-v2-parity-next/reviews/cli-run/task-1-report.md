# Lane 11: headless OmO run on stock OpenCode 2.5.1

Implemented in `opencode-v2-cli-run` on top of the supplied, uncommitted preview and JSON recovery overlay. The CLI uses only public HTTP with the request and response shapes from the 2.5.1 public schemas and pinned client declarations. No dependency changes.

## Explicit attach and stalled 401 follow-up

- `server-connection.ts`: Use the same typed startup collision classifier for automatic retry and explicit `--port` recovery. After explicit startup loses the bind, recheck that the port is occupied and use the authenticated attach path. The attached client's cleanup does not own or stop the competing server.
- `v2-http.ts`, `server-connection.ts`: A received HTTP error survives the V2 probe deadline while its body is incomplete. The connection boundary still checks the original caller signal and returns the caller's abort reason, including during the legacy health check.
- `server-connection.test.ts`: The explicit-port fixture withholds owned readiness until the launched contender exits, then confirms the attached client sees the protected competitor's PID and cleanup leaves it running. The discovery table covers stalled 401 bodies with confirmed V1, unconfirmed V1, and caller cancellation.

| Command or case | Observed result | Artifact |
| --- | --- | --- |
| Pinned Bun 1.4.4: `bun test packages/omo-opencode/src/cli/run/server-connection.test.ts` before changes | 38 pass, 2 fail. A headers-then-stalled 401 surfaced as `TimeoutError`, and the explicit-port startup race exited 1 on the post-cleanup `V2PortCollisionError`. The caller cancellation control passed. | `attach-final-red.txt` |
| Pinned Bun: `bun test` on the run V2, connection, binary resolver and startup SIGINT tests | 55 pass, 0 fail, 1 POSIX-only skip. The explicit client authenticated to the original requested port, and the competitor was reachable after cleanup. The stalled-body case retained status 401, method `GET`, and path `info`. | `attach-final-green.txt` |
| Pinned Bun: `bun test packages/omo-opencode/src/cli/run` | 234 pass, 1 POSIX-only skip, 1 existing global DLL teardown failure (`.bun-4143746266-b40495bfee7752e2.dll`); exit 1. No behavioral test failures. | `attach-final-cli-tests.txt` |
| `bun check --no-script --all -p packages/omo-opencode/tsconfig.json`; `git diff --check` | Both exit 0. No type errors in 2,381 files. Diff check reported the existing `bun.lock` line-ending warning. | `attach-final-typecheck.txt`, `attach-final-diff-check.txt` |
| `graphify update .` | Exit 0; refreshed the graph and moved generated files back under ignored evidence. | `attach-final-graphify.txt`, `graphify-out/` |
| `node .omo/evidence/20261216-opencode-v2-cli-run/smoke.mjs attach-final-stock-smoke.json --drop-response` | Isolated stock 2.5.1 direct owned startup, authenticated resume, provider failure, and lost-response recovery passed. Two extended runs with `--launcher` returned HTTP 503 at the `.cmd` startup probe after the direct cases passed. All sandboxes were removed; sampled live state was unchanged. | `attach-final-stock-smoke.json`, `attach-final-stock-smoke-503.json`, `attach-final-stock-smoke-503-repeat.json` |

## Final review edge cases

- `v2-http.ts`, `server-connection.test.ts`: Error JSON is optional. Non-success responses keep the status, method and endpoint in `V2HttpError`. Both empty and malformed `401` bodies preserve the original error when legacy health does not confirm V1.
- `v2-server-connection.ts`, `server-connection.test.ts`: After a failed child is shut down, check whether the port is still occupied. A competing server returning 401 with different credentials triggers the existing automatic retry; the competing listener remains running and the newly owned listener closes on cleanup.
- `opencode-binary-resolver.ts`, `opencode-process.ts`, `server-connection.ts`, `opencode-binary-resolver.test.ts`, `startup-sigint.test.ts`: Pass the startup abort signal into binary discovery, kill the owned probe tree, and await the child. Carry the detected version through startup, removing the duplicate `--version` invocation. Share the owned process-group/tree operations with `serve`.

| Command or case | Observed result | Artifact |
| --- | --- | --- |
| Pinned Windows Bun 1.4.4: `bun test packages/omo-opencode/src/cli/run/server-connection.test.ts packages/omo-opencode/src/cli/run/startup-sigint.test.ts` before fixes | 33 pass, 1 POSIX skip, 4 fail. The empty JSON 401 omitted typed method/path fields; malformed JSON replaced the 401 with `SyntaxError`. The protected competitor produced an unretried 401. SIGINT left the version launcher running past the test deadline. | `final-review-red.txt` |
| Pinned Windows Bun: `bun test` over `run-v2.test.ts`, `server-connection.test.ts`, `startup-sigint.test.ts`, `opencode-binary-resolver.test.ts` | 51 pass, 1 POSIX skip, 0 fail. Windows test injects SIGINT via IPC in the CLI subprocess, then observes exit 130 and a closed port from the actual `.cmd` launcher tree. | `final-review-green.txt` |
| Ubuntu WSL2 with pinned Linux Bun: `linux-sigint.sh <linux-bun-archive>` | RED: real PID-targeted SIGINT did not end the stalled version launcher within the deadline. GREEN: both readiness and version-probe cases passed, exiting 130 with the fixture listener closed. | `final-review-linux-red.txt`, `final-review-linux-green.txt` |
| Pinned Windows Bun: `bun test packages/omo-opencode/src/cli/run` | 230 pass, 1 POSIX skip, 1 existing global DLL teardown failure; exit 1. No behavioral test failures. | `final-review-cli-tests.txt` |
| `bun check --no-script --all -p packages/omo-opencode/tsconfig.json`; `git diff --check` | Both exit 0. Typecheck covered 2,381 files. Diff check reported the pre-existing `bun.lock` line-ending warning. | `final-review-typecheck.txt`, `final-review-diff-check.txt` |
| `graphify update .` | Exit 0; refreshed the AST graph and returned the generated output to ignored evidence. | `final-review-graphify.txt`, `graphify-out/` |
| `node .omo/evidence/20261216-opencode-v2-cli-run/smoke.mjs final-review-stock-smoke.json --launcher --drop-response` | Stock 2.5.1 smoke passed direct owned startup, authenticated resume, provider failure, `.cmd` process cleanup, and recovery of the accepted prompt after TCP response loss. The sandbox was removed and sampled live state was unchanged. | `final-review-stock-smoke.json` |

The Windows regression tests CLI signal handling and real launcher-tree termination, not Windows console event delivery; the WSL test sends an actual PID-targeted SIGINT. Stock interruption after admission remains session-wide.

## Scoped re-review fixes

- `server-connection.ts` and `server-connection.test.ts`: Default attach requires positive V1 health after every inconclusive V2 identity probe. V1 gets a separate bounded probe, including after a V2 timeout. An original V2 authorization error is retained if V1 identity cannot be established.
- `runner.ts` and `startup-sigint.test.ts`: Install the SIGINT handler during connection acquisition. Abort readiness and await cleanup before returning 130. The subprocess test waits until the detached listener handles `/api/info`, sends real SIGINT only to the CLI, and checks that the port no longer responds.
- `v2-server-connection.ts`, `server-connection.ts`, and `server-connection.test.ts`: Classify a foreign readiness PID as a typed port collision. Automatic selection retries on a new port after owned cleanup. The ordinary `createServerConnection` entry was exercised with a competing listener that took the first selected port and remained reachable after retry.

| Command or case | Observed result | Artifact |
| --- | --- | --- |
| Pinned Bun 1.4.4: `bun test packages/omo-opencode/src/cli/run/server-connection.test.ts` before fixes | 22 pass, 9 fail. Eight discovery cases either skipped health or incorrectly selected V1. The automatic-start test exited 1 after a different process answered the first port. | `re-review-red.txt` |
| Ubuntu WSL2, pinned Bun 1.4.4: `wsl -d Ubuntu -- bash .omo/evidence/20261216-opencode-v2-cli-run/linux-sigint.sh <linux-bun-archive>` | RED: exit 130 with the detached port still responding. GREEN: exit 130 and the port closed, 1 pass. The isolated fixture held readiness; it did not use a real OpenCode database. The Linux Bun archive's SHA-512 matched the registry integrity for `@oven/bun-linux-x64@1.4.4`. | `re-review-linux-red.txt`, `re-review-linux-green.txt`, `linux-sigint.sh` |
| Pinned Windows Bun: `bun test packages/omo-opencode/src/cli/run/run-v2.test.ts packages/omo-opencode/src/cli/run/server-connection.test.ts packages/omo-opencode/src/cli/run/startup-sigint.test.ts` | 38 pass, 0 fail, 1 POSIX-only skip; that case passed separately in WSL. | `re-review-green.txt` |
| Pinned Windows Bun: `bun test packages/omo-opencode/src/cli/run` | 224 pass, 1 POSIX-only skip, 1 failure in the existing global teardown for `.bun-4143746266-b40495bfee7752e2.dll`; exit 1. No behavioral test failures. | `re-review-cli-tests.txt` |
| Pinned Windows Bun: `bun check --no-script --all -p packages/omo-opencode/tsconfig.json`; `git diff --check` | Both exit 0. Typecheck covered 2,380 files. Diff check reported the pre-existing `bun.lock` line-ending warning. | `re-review-typecheck.txt`, `re-review-diff-check.txt` |
| `graphify update .` | Exit 0; refreshed the AST graph and moved the generated output back to ignored evidence. | `re-review-graphify.txt`, `graphify-out/` |
| `node .omo/evidence/20261216-opencode-v2-cli-run/smoke.mjs re-review-stock-smoke.json --launcher --drop-response` | Serial stock 2.5.1 smoke passed direct owned startup, authenticated resume, provider error, `.cmd` process cleanup, and accepted-response-loss recovery. An earlier parallel run returned an HTTP 503 during owned startup; its separate receipt is preserved. Both runs removed their sandboxes with sampled live state unchanged. | `re-review-stock-smoke.json`, `re-review-stock-smoke-parallel-503.json` |

The Linux regression proves SIGINT during startup, before a prompt. It does not change the stock session-wide interruption limitation once a turn has been admitted.

## Independent review fixes

- `v2-run.ts`, `v2-transcript.ts`, `run-v2.test.ts`: Generate a caller ID before POST. On an ambiguous response, look up that exact delivered message and reconcile its transcript. SIGINT retains the ID and never sends another prompt. Re-read the exact turn after a deadline-triggered inbox DELETE before declaring it undelivered.
- `v2-server-connection.ts`, `v2-http.ts`, `server-connection.ts`, `types.ts`, `server-connection.test.ts`: Check the public readiness PID against the spawned process or its OS-owned tree. On Windows, explicitly launch batch files through `cmd.exe` and await tree termination; on POSIX, use the owned process group. Await V2 cleanup before releasing startup credentials. An HTTP 401/403 from `/api/info` permits legacy fallback only after a positive V1 `/global/health` response through the same attach base.
- `.omo/evidence/20261216-opencode-v2-cli-run/smoke.mjs`: Added an isolated stock `.cmd` launch and a loopback proxy that drops a successful admission response on the TCP connection.

| Command or case | Observed result | Artifact |
| --- | --- | --- |
| Pinned Bun 1.4.4: `bun test packages/omo-opencode/src/cli/run/run-v2.test.ts packages/omo-opencode/src/cli/run/server-connection.test.ts` before fixes | 22 pass, 7 fail. Missing caller ID; no interrupt after lost admission; false undelivered exit; V1 reverse-proxy rejection; missing legacy identification on a protected V2 host; foreign PID accepted; child still listening after Windows launcher close. The initial response loss fixture used a truncated JSON body. | `review-red.txt` |
| Same focused command after fixes, with actual socket drops in the fixture | 29 pass, 0 fail, 109 assertions. The Windows launcher test ran. The timeout case advances only the child test's clock after the initial transcript request and delivers the marker as DELETE returns 204. | `review-green.txt` |
| `node .omo/evidence/20261216-opencode-v2-cli-run/smoke.mjs review-stock-smoke.json --launcher --drop-response` | Exit 0. Direct stock owned run, authenticated same-session resume, and provider rejection still work. Stock launched through `.cmd` exited and its port closed. A successful admission response was dropped exactly once; the CLI queried the public message by caller ID and returned the matching answer, without a second POST. Sandbox removed; live counts and sampled config hashes unchanged. | `review-stock-smoke.json` |
| Pinned Bun: `bun test packages/omo-opencode/src/cli/run` | 215 pass; the same pre-existing global teardown error for `.bun-4143746266-b40495bfee7752e2.dll`, exit 1. No behavioral test failures. Compare the unchanged roster receipt below. | `review-cli-tests.txt` |
| Pinned Bun: `bun check --no-script --all -p packages/omo-opencode/tsconfig.json` | Exit 0; no type errors in 2,380 files. | `review-typecheck.txt` |
| `git diff --check` | Exit 0; existing `bun.lock` line-ending warning. | `review-diff-check.txt` |
| `graphify update .` | Exit 0; incrementally rebuilt the graph. Generated output was moved back to ignored evidence. | `review-graphify.txt`, `graphify-out/` |

The stock interrupt endpoint remains session-wide; the transcript check cannot make it atomic. Recovery does not recreate a prompt that never arrived, and cannot confirm the fate of a request whose server acceptance occurs only after the bounded cancellation check. Stock Windows `.cmd` is verified; real Ctrl+C of a held stock turn and POSIX launcher QA remain pending. The first-implementation evidence below is kept as a historical baseline.

## Changed files

All source paths are under `packages/omo-opencode/src/cli/run/`.

| Path | Change |
| --- | --- |
| `opencode-binary-resolver.ts`, `server-connection.ts`, `types.ts` | Classify the selected binary with `--version` for owned mode; classify explicit or implicit attach with authenticated `/api/info`. Reuse the existing loopback credentials, private pane auth directory, port selection, and V1 SDK path. |
| `v2-server-connection.ts`, `v2-http.ts` | Spawn loopback `serve` directly, poll public HTTP readiness, clean up the owned process; use bounded public requests with no automatic redirects or prompt retries. |
| `runner.ts`, `agent-resolver.ts`, `v2-run.ts` | Route V2 to create or get, then admit the prompt with `delivery: "queue"`; adapt result, exit status, terminal completion hook and SIGINT. Route V2 JSON progress to stderr. |
| `v2-transcript.ts` | Reconcile by matching the accepted inbox ID to a persisted user message, scanning paginated transcript in reverse order and reading the first execution outcome after that delivery. An old idle record, absent active state, or 204 wait cannot produce success. Refuse attribution across overlapping input before an outcome. |
| `run-v2.test.ts` | Exercise the ordinary CLI in a subprocess against an authenticated public HTTP fixture. Verify create payload, resume with pagination, failure after old success, and public interrupt on the delivered prompt. |

## RED and GREEN evidence

| Command or case | Observed result | Artifact |
| --- | --- | --- |
| Pinned Bun 1.4.4: `bun test packages/omo-opencode/src/cli/run/run-v2.test.ts` before source changes | 0 pass, 4 fail. The create and resume tests recorded legacy `/session` requests, and no V2 transcript reads or interrupt were observed. | `red.txt` |
| Same command after implementation | 4 pass, 0 fail, 15 assertions. `JSON.parse` on the complete stdout proves one result without mixed progress. SIGINT delivery to the CLI process is synthetic via Bun IPC. | `green.txt` |
| Isolated stock owned-start smoke before correcting the version parse | Stock prints `opencode v2.5.1`. Comparing that unnormalized string selected the legacy startup and failed with `Timeout waiting for server to start after 5000ms`. | `stock-startup-red.json` |
| `node .omo/evidence/20261216-opencode-v2-cli-run/smoke.mjs` | Pinned stock Windows 2.5.1 and Bun 1.4.4. Owned create and authenticated turn exit 0 and the owned listener closes. Authenticated attachment resumes the same persisted ID and the provider sees the previous answer. A subsequent provider rejection exits 1 and emits one failure JSON result without reusing the old answer as success. The stored agent, model, and question deny rule were observed through the public session API. | `stock-smoke.json`, `smoke.mjs` |
| Pinned Bun 1.4.4: `bun test packages/omo-opencode/src/cli/run` | 208 passed (204 existing plus 4 new). Exit 1 from the global teardown's unexpected `.bun-4143746266-b40495bfee7752e2.dll` entry. In the unchanged roster worktree the same command yielded 204 passed and the identical teardown error. Installed Bun 1.4.5 also reproduced it. | `cli-tests.txt`, `cli-tests-roster-baseline.txt`, `cli-tests-bun-1.4.5.txt` |
| Pinned Bun 1.4.4: `bun check --no-script --all -p packages/omo-opencode/tsconfig.json` | Exit 0; no type errors in 2,380 files. | `typecheck.txt` |
| `git diff --check` | Exit 0. Existing `bun.lock` line-ending warning. | `diff-check.txt` |
| `graphify update .` | Exit 0; rebuilt the AST graph with extraction warnings outside the CLI change. Generated output moved under ignored evidence. | `graphify.txt`, `graphify-out/` |

The stock subprocesses used separate HOME, USERPROFILE, APPDATA, LOCALAPPDATA, XDG and temp directories, an explicit sandbox database path, and a local synthetic provider. `debug paths db` returned the sandbox path. The sandbox config hash and sampled live config hashes and session counts were unchanged; the sandbox was removed. Credentials and authorization headers are omitted. The synthetic fixture exercises interruption and paginated reconciliation that the quick stock smoke does not cover.

Key artifact SHA-256 digests:

```text
6670fbf3d1efb63c3b48c6028e8724236972047e9e107f1a962b0a09d4785878  red.txt
65e8c8511c0d8e66c47e5a9c845b419d6e8a7c6ee0212dd681c95df2b7c92a91  green.txt
fbe6bacb23b5c537b826e19f97c063555f8a43c2fd97a1f134cd2c058bb4ec40  stock-smoke.json
e6c5de975f07dee156c9daaabe4c4eb76c8adeb312459805efbce0f37b4baf0b  cli-tests.txt
e38723dfa46da37194a27c33d343b76c853924e009525f9a5cd265bf46db5bd0  cli-tests-roster-baseline.txt
2d257564e3fcb05dccd43c8c3ce23312376ee1b358d626490e49a8f91e1ab631  typecheck.txt
265b06a6736a0670a1a072c0f0c759ffc8faef58744b7e332582e1a14a28c07d  diff-check.txt
```

## Boundaries for the next QA stage

- The interrupt operation is session-wide. The CLI checks the durable transcript before making it and deletes its exact inbox item if still queued. There is no atomic expected admission/execution ID: another turn can start between the check and interrupt. Real Ctrl+C of a held stock provider with this patch is still pending.
- This slice completes the directly admitted execution. It does not implement V2 streamed progress, child or todo completion enforcement, or OmO continuation jobs. It relies on the durable transcript rather than volatile SSE. A missing or ambiguous transcript fails closed. A matched terminal interruption exits 130; the CLI also exits 130 when the user interrupts locally.
- Continuation uses the session's stored directory, agent, model and permissions. Conflicting explicit agent/model overrides are rejected rather than mutating a shared session; a newly created session stores the question deny rule. Interactive behavior of attached existing sessions, cold roster resolution and the reviewed plugin-enabled combination remain unverified.
- `--json` emits a result after V2 session/turn handling; failures before connection classification follow the existing CLI startup error path. The quick stock smoke covers a direct Windows executable, not all launch wrappers, platforms, or packaged entry points.
- An admission that has not delivered after 30 seconds gets an exact inbox deletion request. The revised recovery paths and their test coverage are described above.
