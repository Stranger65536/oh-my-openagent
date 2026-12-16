# Task 3 execution at f2af21a30a6215302e484b5a220f908a3b0e7312

Task 1's tracked harness is absent at this base. Add the planned `script/qa/opencode-v2-fanout.mjs` entry for `--expect host-contract` only; reuse the repository's Responses SSE builders and the two prior drivers' Windows isolation method. Keep the claims in assertive real-host cases, with raw public session/event correlation limited to synthetic data.

Use `script/qa/fixtures/opencode-v2-child-probe/index.ts` as the local V2 server plugin. It calls the pinned Promise session API, exposes a probe-only model tool, and observes execution events without dispatching parent prompts. Use public HTTP/SSE to verify IDs, history, terminal events, notification owners, and provider barrier ordering. Add a separate driver module only if necessary to keep setup and cases readable.

Drive the idle, busy, sync, cancellation, reload, and restart cases on the pinned 2.5.1 binary with isolated auth and loopback transport. Before service boot, verify binary version, exact sandbox DB path and read-only live baseline. Verify live counts/config after service teardown, retain SHA-256 hashes and command/row receipts, and document any reproducible host gap. No commit, remote action, or Beads status change in this assignment.
