# Task 3 review follow-up: fresh real-host evidence

ASSIGNMENT_ID: OMO-V2-HOST-CONTRACT. Worktree HEAD `f2af21a30a6215302e484b5a220f908a3b0e7312`. Earlier captures and `report.md` remain unchanged.

**Result:** all seven review findings addressed. The pinned OpenCode 2.5.1 full run has seven verified rows, two reproduced host blockers, zero pending rows and zero evidence errors. The blockers still prevent Task 4.

## Reproduction

Windows PowerShell from the task worktree, Node `v24.22.3`:

```powershell
$hostExe = "$env:LOCALAPPDATA/Temp/opencode/omo-fanout-20261215/opencode-2.5.1/opencode.exe"
$e = ".omo/evidence/20261215-opencode-v2-host-contract"
node script/qa/opencode-v2-fanout.mjs --host $hostExe --expect host-contract --evidence-dir $e
node script/qa/opencode-v2-fanout.mjs --host $hostExe --expect host-contract --evidence-dir $e --cases sync,cancel
node script/qa/opencode-v2-fanout.mjs --host $hostExe --expect host-contract --evidence-dir $e --cases idle,busy,reload,nativeidle,nativebusy,restart
node "$e/phase6-controls.mjs" $hostExe
node --test script/qa/opencode-v2-child-fixture.test.mjs
```

| Run | Expected / observed exit | Decisive result |
| --- | --- | --- |
| `run-WyDYJ4` | `1 / 1` | `child-link`, `idempotent-admission`, `idle-parent`, `busy-parent`, `wait-and-result`, `reload`, `restart` verified. `sync-notification`, `cancel` host-blocked. Native idle/busy controls verified. |
| `run-jaQ3NK` | `1 / 1` | Selected `sync,cancel` reproduced both host blockers, `wait-and-result` verified. Unselected rows pending. |
| `run-7lL47H` | `0 / 0` | All selected positive rows and native controls verified, including managed-service restart. |
| `controls-wEUuF1` | `0 / 0` (outer control driver) | Assertions checked child exits `0, 0, 1, 1, 1, 1` for absent DB, absent V2 table, invalid DB, resolved-wait, EOF and malformed-frame controls respectively. |

## Review assertions and observations

1. **Wait.** The plugin starts the actual `ctx.session.wait` promise, then announces start, reports its resolution separately and only then reads context. The driver held the provider for a 500 ms observation window. Full-run event sequence: wait start 286, provider release 290, wait resolution 292, context result 304. The barrier returned void and both read surfaces agreed on the assistant ID. The disposable immediate `Promise.resolve(undefined)` stand-in (`controls-wEUuF1/receipts/run-EMIWJS`) was rejected with `SDK wait resolved while the provider was still held`; both affected rows stayed pending. The primary fixture makes no substitution.
2. **Parent model input.** Idle and busy host requests, plus native controls, now assert each expected child ID, `completed` state and exact result from the same notice, while retaining persisted-report assertions. The full-run idle wake carried four tuples, `_idle_1` to `_idle_4` with `QA-RESULT-idle-1` to `QA-RESULT-idle-4`; the busy follow-up carried its one exact tuple. The focused provider test detects a correct result elsewhere in model input paired with the wrong notice body.
3. **Stable IDs.** SDK observations include the caller's create and message IDs. Both initial and replayed responses must match exactly. Late retry compares to the caller's message ID; one inbox admission, delivery, user message and provider start are still required.
4. **SSE integrity.** Unexpected EOF, read/disconnect errors and malformed frames invalidate the run and downgrade selected claims to pending, retaining captured observations. Owned stop aborts the reader before process teardown. The EOF and parser controls (`run-Xs9vRB`, `run-lSEWtB`) exited 1 with `valid:false`, `stream-error`, selected control pending and unchanged observer snapshots; full managed stop/restart had no stream errors. The focused reader test also sees a valid frame followed by unexpected EOF.
5. **Identity.** Before/after SHA-256 equality now includes the imported `fake-openai-events.mjs`; the sandbox copy must hash to the fingerprinted probe before loading. Pinned SDK source remains `d98c6c183c72d0f9aa66108721b2a27c04936df2`. Captures do not include provider headers, service registration secrets, raw process logs or DB contents.
6. **Windows cleanup.** An already-exited process fails confirmation without invoking `taskkill` against its old PID, covered with a real owned child. A failed Windows tree command also fails cleanup even if fallback direct termination succeeds. Normal stop requires `/T /F` status 0 and waits for the owned child to close; duplicate stop calls reuse that outcome. All seven normal host terminations across the three fresh real runs recorded success; cleanup removed each sandbox. Unconfirmed termination retains the QA result and invalidates its run.
7. **Live snapshot preflight.** An empty observer data home stayed absent (`database:"absent"`, counts `null/null`); a present DB with an empty V1 table and no V2 table recorded `0/null`, not `0/0`. A corrupt synthetic DB produced a failed `read-only live snapshot` receipt, no service commands and no isolation pass. All three real runs used read-only counts `1 → 1` and `181 → 181` and unchanged live config hashes. DB resolution remained exact inside each sandbox; all model requests used the loopback provider.

### Host blockers remain

- `sync-notification`: tool call `call_qa_sync` returned the result, and host notice `<message-id>` carried the same result separately. One parent execution, two provider requests, with the notice in the second. The focused replay reproduced it.
- `cancel`: the denied stop left active work held; the targeted stop returned `interrupted:true`, produced user interruption, and the sibling work finished. The extra host cancellation notice was `<message-id>`; the replay produced a second independent reproduction.
- No workaround was used. The required public changes remain durable silent completion for a linked admission and quiet interrupt for the expected execution. Restart verification remains limited to `serve --service`, which can repeat an interrupted provider attempt while preserving its original admission.

## Artifact identity and checks

| Input | SHA-256 |
| --- | --- |
| `opencode.exe` (`opencode v2.5.1`) | `d0861603553b7c5d247c7ade3b012cfada9214fd3d12b48dc43c64299e33b049` |
| `script/qa/opencode-v2-fanout.mjs` | `b322179800358bd088f4f5a6ea419e30e617e9e0079519fde70d61af0aae7cf1` |
| `script/qa/opencode-v2-child-fixture.mjs` | `e4771541a9346e2e5c57a11738fbb8899ae1acb6aaebfdbf108b745381486270` |
| `script/qa/fixtures/opencode-v2-child-probe/index.ts` | `40862f97b1ec296e421a32073f2502b838024dc2387aeb61f15f6e1935f71698` |
| `.agents/skills/opencode-qa/scripts/lib/fake-openai-events.mjs` | `e860cdd07787b4463bb1d87c8258e48a11af0a2cf542c1a3691b61d364f46b05` |

Focused regression tests are in `script/qa/opencode-v2-child-fixture.test.mjs`: pre-fix Node exit 1 (`phase6-unit-red.txt`), post-fix Node exit 0, 4/4 (`phase6-unit-green.txt`). Default Bun invocation could not start the repository preload (`@oh-my-opencode/utils` missing from this detached worktree); the focused test file also passed 4/4 under Bun 1.4.5 with `bun test --config="<evidence>/phase6-bunfig.toml" script/qa/opencode-v2-child-fixture.test.mjs`. Node syntax and per-file whitespace checks passed for all four files. Graphify exceeded the bounded invocation and its owned process tree and transient lock were removed.

| Capture | SHA-256 |
| --- | --- |
| `run-WyDYJ4/result.json` | `1f0bf4f969379c010ca17c52b95666a4f0ac6304d2ad26d508e4be12227ee5c0` |
| `run-WyDYJ4/events.json` | `fc979e875c00e0c0f1959bfafeDEA5ae3dc566d4432bed86cd52a043d5c23806` |
| `run-jaQ3NK/result.json` | `71ae470e980a0f4ef9793ad4187f892f324980bf560abdfE120b00f75a5d208f` |
| `run-jaQ3NK/events.json` | `e99357efead6f69f112101f148ebfd1ee073dcf79a90b46e48e6997e82e1db75` |
| `run-7lL47H/result.json` | `78f1d9a1a9d69550a8522866b92a88a5cc3c985d68504eb7181960e9fed32802` |
| `run-7lL47H/events.json` | `6b55a629941ec4745e07f0d12610f00a48fe92b7abf6263614243d3904094e91` |
| `controls-wEUuF1/controls.json` | `418492cf44c2f901d14ea7a23866179d8e059e1a517e04622a80e598cfb44f12` |
