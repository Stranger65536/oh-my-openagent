# Lane 11 review fixes

Beads: `issue-.20`. Use the existing worktree and leave changes uncommitted.

Write regressions in `run-v2.test.ts` for a lost accepted POST response, SIGINT while that response is lost, and delivery racing the timeout DELETE. Exercise `server-connection.test.ts` with a real launcher process and independent listener, and authenticated discovery through the default attach probe. Capture RED first.

Retain a stable public message ID in `v2-run.ts` before POST, recover only by correlated evidence on an ambiguous response, and re-read after DELETE; adjust `v2-transcript.ts` for a missing server timestamp. Make `v2-server-connection.ts` own the launcher tree, check the PID from public `v2-http.ts` info, and await process closure through `server-connection.ts`, `types.ts`, and the V2 branch of `runner.ts`. For an authorization-shaped V2 probe failure, allow V1 fallback only after successful positive legacy health identification.

Capture focused GREEN, the whole CLI suite, adapter typecheck and diff check. Re-run the isolated stock smoke and update `task-1-report.md`.
