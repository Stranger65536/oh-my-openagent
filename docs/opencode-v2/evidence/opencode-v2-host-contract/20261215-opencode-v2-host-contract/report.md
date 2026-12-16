# Task 3: OpenCode 2.5.1 public child-session contract

ASSIGNMENT_ID: OMO-V2-HOST-CONTRACT. Bead: `issue-.3`. Base: `f2af21a30a6215302e484b5a220f908a3b0e7312`.

Seven of nine rows are verified. Two are blocked by host-owned parent reporting. No row in the full run is pending. The experiment determines the Task 3 contract; Task 4 remains blocked on quiet linked completion and quiet explicit cancellation.

## Commands and identity

From `<worktrees>/opencode-v2-host-contract` in PowerShell with Node `v24.22.3`:

```powershell
$hostExe = "$env:LOCALAPPDATA/Temp/opencode/omo-fanout-20261215/opencode-2.5.1/opencode.exe"
$evidence = ".omo/evidence/20261215-opencode-v2-host-contract"
node script/qa/opencode-v2-fanout.mjs --host $hostExe --expect host-contract --evidence-dir $evidence
node script/qa/opencode-v2-fanout.mjs --host $hostExe --expect host-contract --evidence-dir $evidence --cases idle,busy,reload,nativeidle,nativebusy,restart
node script/qa/opencode-v2-fanout.mjs --host $hostExe --expect host-contract --evidence-dir $evidence --cases sync,cancel
```

Full `run-MdFPYE` exited **1** because two required rows were host-blocked; native controls and isolation passed. Same-code positive repeat `run-9nFFGY` exited **0** for the selected cases. Minimal blocker replay `run-ykWZaj` exited **1** for the same two blockers and reconfirmed `wait-and-result`. Selective repeats mark unselected rows pending. `node --check` passed for the driver, fixture helper and probe plugin; `git diff --check` and per-file no-index whitespace checks reported no findings. The live QA driver assertions are the test boundary for this change; no separate unit suite was added or run.

The repository's `graphify update .` exceeded its 20-second foreground limit and made no output after detaching. Its own process tree and transient lock were cleaned up; the final untracked inventory contains only the three probe source files.

`opencode.exe --version` returned `opencode v2.5.1`, SHA-256 `d0861603553b7c5d247c7ade3b012cfada9214fd3d12b48dc43c64299e33b049`. SDK release source commit `d98c6c183c72d0f9aa66108721b2a27c04936df2`. The fixture uses the binary's bundled Promise plugin implementation, and its type annotation refers to the public `@opencode/plugin/promise/plugin` interface. No package installation or OmO build is involved. Both receipts validated the following immutable input fingerprints again at teardown:

| Input | SHA-256 |
| --- | --- |
| `script/qa/opencode-v2-fanout.mjs` | `4bd4547ab37f525e5c329cc3ae7952c9bc732f712110acc5bf06dc83b2b0d812` |
| `script/qa/opencode-v2-child-fixture.mjs` | `ab9a846f8abdce73e9e72f999961ada24ac291c3bf5392a3f7482b9a9ba06f76` |
| `script/qa/fixtures/opencode-v2-child-probe/index.ts` | `0bdf7748cfd62bef96437328399fdbf88511396975d08bea6cb0c15c418dc2b8` |

## Decisive observations

Sequence indices below identify observations in `run-MdFPYE/events.json`. Receipts include full synthetic IDs, tool returns, transcript results, terminal states, notices and API status codes.

| Row | Status | Public API and evidence |
| --- | --- | --- |
| `child-link` | verified | `ctx.session.create({ id, parentID, title })` and `GET /api/session?parentID=...` agree on four distinct child sessions and the parent's location. Parent `<session-id>`, child IDs `ses_ses_d86836d99ffegaYf4IxZJAOshe_idle_1` through `_4`. Four provider requests were all held before first release (starts 34, 43, 45, 46; releases 83–86). |
| `idempotent-admission` | verified | Repeated `create` with a changed title returned the unmodified session. Repeated `ctx.session.prompt({ sessionID, id, text, delivery: "queue" })` with changed text returned the original receipt. The post-completion HTTP replay also returned the original text and ID; cross-session reuse returned `409`. One inbox enqueue, one delivery, one user message, one model start and one successful result per child. Original admissions `msg_ses_d86836d99ffegaYf4IxZJAOshe_idle_1` through `_4`. |
| `idle-parent` | verified | Parent's first execution succeeded before release. OpenCode was the sole wake owner: the plugin returned admission IDs without prompting the parent. Four persisted notices correlate to the four child IDs and results, and all four reached one new parent model request at 149. |
| `busy-parent` | verified | Parent request #2 opened at 217 and stayed held through child success at 236. Release 238 and close 239 preceded request #3 at 240 with one correlated notice. The original parent stream wasn't interrupted and there were no overlapping parent requests. |
| `wait-and-result` | verified | While the child provider stream was held, `ctx.session.wait({sessionID})` had not resolved. After release, the SDK returned void, the SSE terminal event was `session.execution.succeeded`, and SDK `context` plus `GET /api/session/{sessionID}/message` agreed on assistant `<message-id>`, correlated with the one admitted user message and model response. HTTP wait returned `204`; it is a session-wide barrier, not a result or admission-specific receipt. |
| `sync-notification` | host-blocked | `call_qa_sync` returned `QA-RESULT-sync-1` from the actual child. The host separately inserted `<message-id>`, which carried the same result and child ID. Parent call #2 at 304 received both the tool result and the persisted notice. There was one parent execution and two model requests total in this case; the duplicate delivery did **not** require a third request or a distinct execution. The zero-independent-notices condition still failed. |
| `cancel` | host-blocked | A session-scoped `ctx.permission.assert` deny for the synthetic stop action at 386 left all four child and parent streams held. An allowed targeted `ctx.session.interrupt({sessionID, resume:false})` returned `interrupted:true` (426); its provider connection closed without finishing (419), and its terminal event was user interruption (432). Repeat HTTP interrupt returned `false`, with no successful target result or model retry. Parent and other three child streams continued and all three sibling results reported once. Host also delivered target notice `<message-id>` with `state="cancelled"`, contrary to quiet cancel. No OmO slot logic or production ownership authority was exercised; the probe observed held work after denial and termination before release. |
| `reload` | verified | Changed the local fixture config's plugin option while the child stream was held. Old instance cleanup at 583; the replacement alone observed terminal event `evt_2797ca658001boPOgjgjV0EneT` (SDK delivery 597). One child provider start, one result, one correlated report, and the parent's later provider request used the new tool revision. |
| `restart` | verified, managed service | `serve --service` stopped forcibly while one child stream was held and its next `queue` admission was accepted (`200`) but unreadable from the delivered transcript (`404`). Same-DB managed successor resumed the original provider request (starts 796 then 840) and ran the original queued ID once after it (start 844), with no new prompt submitted after restart. Two original user IDs and both successful assistant results persisted; terminal event `evt_2797cd0a50018R9Rp2SAip7e7f`. One host report contained the *last* result of the execution, even though both turns are individually collectable in the child transcript. Managed recovery retries the in-flight model request; there is no exactly-once provider execution guarantee across process death. |

Native `subagent` controls passed independently with one notice each: idle `<message-id>`, busy `<message-id>`. They do not implement OmO's named tool semantics. An earlier foreground `serve` iteration reopened the original transcript but did not restart the held request in the wait interval. That run's live V2 count changed concurrently, so it isn't counted as isolation or a recovery pass. The pinned [restart implementation](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/session/execution/restart.ts) documents that automatic orphan recovery runs at managed boot, and unregistered servers sharing a DB do not sweep. Foreground, standalone and other topologies are outside the verified restart guarantee.

## Smallest public changes to unblock the adapter

1. Add an admission-scoped parent notification policy to the public [`session.prompt`](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/plugin/skill/opencode/api/session/prompt.md) HTTP and Promise operations: default current behavior, and an explicit silent mode for synchronous work. Persist the policy with the admitted ID so retries and managed recovery preserve it. Silence suppresses both persisted notice and wake while retaining linkage, inherited restrictions and child transcript. A per-session immutable toggle would prevent using the same owned child for later sync/async continuations; scope to an accepted turn/admission or expose an equivalent atomic action. Simply adding another plugin-side result notification would duplicate host-owned delivery.
2. Add a public quiet-stop option to [`session.interrupt`](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/plugin/skill/opencode/api/session/interrupt.md), bound to the expected active execution or admission so a racing newer turn cannot be cancelled/silenced. If the matching stop wins, its terminal settlement must suppress the cancellation notice/wake atomically. Preserve `interrupted:false` for no matching live execution and keep using a terminal event or wait before recycling capacity. No stop-path override of an already delivered completion.

The [pinned create description](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/plugin/skill/opencode/api/session/index.md) explicitly ties parent reports to linked children; none of the create/prompt/interrupt schemas here exposes the two controls. The [pinned settlement](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/session/execution/subagent-report.ts) creates the notice for ordinary linked success and interruption. A staged revert only affects waking and remains a separate host state. Native/private job scheduling wasn't used as a workaround. If foreground recovery becomes a requirement, it also needs a supported recovery mechanism with single-owner coordination; the verified managed path requires no recovery extension.

## Isolation, cleanup and captures

The parent QA runner only read the live SQLite DB in `readOnly` mode. In the full and positive runs V1 count `1 → 1` and V2 count `177 → 177`; in the blocker replay V1 count `1 → 1` and V2 count `178 → 178`. Every live config hash or absence (`opencode.json[c]`, `cli.json[c]`, `omo.json[c]`) matched before/after. Child environment was an explicit allowlist with isolated HOME, USERPROFILE, four XDG paths, AppData, temp, project, config, DB and service lease. `debug paths db` returned exactly each run's `iso/data/opencode/opencode.db` before writing fixture config or loading the plugin. All prompt/model calls went to the synthetic `127.0.0.1` Responses provider. Managed lease URL and PID were checked against the spawned successor; the Basic auth values, provider headers, DB contents, inherited environment and raw process logs are omitted from captures. Win32 `taskkill /T /F` returned `0` for all seven isolated processes in these three runs; the intentionally killed hosts exited `1`. Fixtures closed and their sandbox trees were removed.

| Capture | SHA-256 |
| --- | --- |
| `run-MdFPYE/result.json` | `e5835c9f61c276ac52a01c9025b1faea915b969a8380e4478c7fd61163f5e4c5` |
| `run-MdFPYE/events.json` | `4359f53c8fed8fe956652191e47cb004d59439878c29595f60239227d2c7fe98` |
| `run-9nFFGY/result.json` | `0c26776625a5c5901659f4a12e7ef93928d2ae0fc242ca21be38873d9e2a6a34` |
| `run-9nFFGY/events.json` | `250a8fb9e0513586e6db7adee8f44d137cd0a6d9213e5344e99a584e5134ad89` |
| `run-ykWZaj/result.json` | `33902a8bec26440c957a9d86d9bf132a9d537a7785efd5c473cb9776e020f401` |
| `run-ykWZaj/events.json` | `eaef50d8f85388ce88c30ad25e10da48fdb1af56450714328c43d1681c766075` |
