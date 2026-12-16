# Stock OpenCode 2.5.1: four-child Code Mode probe

**Result: both lanes verified.** The unmodified Windows x64 binary ran four concurrent `agent()` calls with exact-once synchronous result delivery. A separate parent interruption stopped all four running children without a parent completion notice.

This ran on the stock `build` parent and `general` children, with `experimental.codemode_agents: true` in sandbox config. The mock sent one `execute` tool call that awaited `Promise.all` over four `agent()` calls. No OmO plugin was loaded. OpenCode binary SHA-256: `d0861603553b7c5d247c7ade3b012cfada9214fd3d12b48dc43c64299e33b049`. Tracking: `issue-.15`.

| Lane | Verified behavior |
| --- | --- |
| Completion | Four distinct linked sessions and four simultaneously held provider requests, before any response was released. All children succeeded. The parent's only `execute` result contained the four ordered markers, one copy of each. The next actual parent model request contained exactly that tool output with the matching call ID. The persisted parent execution succeeded, with no separate wake or child completion notice in the transcript or model input. |
| Interruption | Four linked provider requests were held when the public parent interrupt returned `interrupted: true`. None of the four responses was released; all four connections closed mid-request. Public execution events and transcripts showed interruption for each child and the parent. The parent made no follow-up model request and received no child result or completion notice. |
| Closure and isolation | After both lanes all eight child transcripts remained readable; new prompts to those children returned `409` with the matching child ID and a closed/read-only error. The public running-job query for each parent and descendants returned no jobs. The driver watched through settlement and an additional bounded 600 ms quiet window. The sandbox DB path was confirmed by the pinned binary. The live V1 and V2 session counts stayed `1` and `183`; tracked live config hashes and all input fingerprints matched before and after. Both loopback listeners refused connections after teardown. |

The decisive [result](run-9maQqe/result.json), [events](run-9maQqe/events.json), [sandbox config](run-9maQqe/config.json) and [hashes](SHA256SUMS) accompany the [driver](probe.mjs). Event 16 shows the completion barrier; event 64 shows the interruption barrier. Other run directories were probe development attempts, including corrections to the public message shape and closed-session HTTP status.

## Reproduce

From this worktree on Windows, with Node 24 and the sibling `opencode-v2-host-contract` worktree retained for its read-only snapshot, SSE and teardown helpers:

```powershell
$hostExe = "$env:LOCALAPPDATA/Temp/opencode/omo-fanout-20261215/opencode-2.5.1/opencode.exe"
node .omo/evidence/20261215-opencode-v2-codemode/probe.mjs $hostExe
```

The probe captures synthetic messages and response markers, public events, and before/after config hashes. It omits real credentials and does not copy the raw server log into the receipt.

## Implication for OmO

This supports a stock-host synchronous fan-out workflow where the parent calls Code Mode directly. It does not demonstrate an OmO `task` implementation, individual quiet cancellation while the other children continue, reusable handles across runs, or recovery after host restart. The linked-session parity dependency (`issue-.11`) stays open.
