# Lane 11 implementation plan

Requirements: lane 11 and the stock API receipt in the roster worktree. Task tracking is under `issue-.20`.

Exercise the ordinary CLI entry against an authenticated loopback HTTP fixture in `run-v2.test.ts`. Capture pre-edit failures for new, resumed, failed, and interrupted runs. Assert process stdout and exit status, the public create/admission shapes, and correlation across prior messages and pages.

Extend `server-connection.ts` and `opencode-binary-resolver.ts` to select V2 via the resolved executable version for owned startup and `/api/info` for attach. Keep the existing port selection, auth ownership, and V1 SDK. Implement V2 owned launch/readiness and public JSON HTTP in `v2-server-connection.ts` and `v2-http.ts`.

Branch in `runner.ts` on the detected connection. Adapt `v2-run.ts` for session lookup/create, accepted prompt, cancellation, and result handling. Reconcile the durable, paginated public transcript in `v2-transcript.ts`. Preserve the V1 SDK, event handlers, and prompt gate. Send progress directly to stderr in JSON mode; reuse the existing JSON shape and completion hook.

Verify the new fixture, the whole CLI run test directory, the adapter typecheck, `git diff --check`, and graph refresh where available. Record exact evidence and remaining full-host QA in `task-1-report.md`.
