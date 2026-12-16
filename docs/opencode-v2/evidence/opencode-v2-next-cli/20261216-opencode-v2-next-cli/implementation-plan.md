# Lane 3 implementation on 0614f9cc09

Use the assigned detached worktree and the parent Beads issue `issue-.21`. Follow the prior CLI lane's durable correlation contract and the stock 2.5.1 API audit.

1. Extend `run-v2.test.ts` at the real CLI/HTTP boundary. Reproduce loss of correlated progress, false successful completion with running jobs or queued continuation, ignored native todos, one failed read dropping the run, cancellation while admission is stalled, and deletion racing delivery. Keep the existing cases.
2. Add `v2-progress.ts` and extend `v2-http.ts` for a bounded, authenticated public event subscription and allowlisted progress. Keep one result on stdout; emit progress separately and rely on the transcript after disconnect. Add bounded retries for safe reads only.
3. Extend `v2-transcript.ts` to reuse public reverse pagination for the latest completed native `todowrite` (before the staged revert boundary). Use `v2-completion.ts` to wait for stock jobs, native queued continuation and parent activity; require consecutive quiet observations, and report pending native todos without injecting a prompt. Do not infer outcomes from SSE or status snapshots.
4. Update `v2-run.ts` and the V2 branch of `runner.ts` for cancellation of stalled reads/admission, bounded exact-ID cleanup after ambiguous deletion, and consistent JSON on a resolved V2 path. Keep the V1 run implementation intact.
5. Check focused and full CLI tests, adapter typecheck, diff, AST graph and isolated stock 2.5.1 QA. Record observations, unchanged live state, and unsupported parity in `task-1-report.md`.

Test gate: the subprocess suite owns V2 CLI output, exit, and public API interactions. Each new case checks a distinct observable regression at the existing seam. The local HTTP fixture controls HTTP responses and timing; no production test-only switch is needed.
