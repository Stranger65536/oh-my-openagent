# Lane 10 implementation plan

Source: `opencode-v2-roster/.omo/evidence/20261216-opencode-v2-parity-next/plan.md`, lane 10. Tracking: `issue-.20.1`.

1. Add a typed test host for the two public tool phases. Extend `register-agents.test.ts` to use it, and add `write-existing-file-guard.test.ts` to drive preview setup, the hook chain, and a disk-backed stock-tool stand-in. Assert the exact tool error and byte preservation; one-use successful Read; no grant on denied Read or changed target; one winner on concurrent overwrites; native denial after a guard allow; fresh, `.omo`, explicit bypass and canonical aliases; cross-session expiration; validation/disable/preview gates; and registration rollback. Capture RED before production edits.
2. Add `write-existing-file-guard.ts` with the pinned public `execute.before` and `execute.after` contracts. Inspect local metadata only, preserve the native executor and policy, accept the stock `path` argument, and strip any extra `overwrite` field from a cloned input. Track bounded same-session grants; require a completed file Read of the same canonical target; consume before dispatch and invalidate other sessions as V1 does.
3. In `server-entry.ts`, use one validated config gate for both registrations and unwind the guard, JSON recovery and roster on failure or cleanup. Run the focused test, existing preview and V1 guard tests, package typecheck and whitespace checks. Record the evidence and public-hook limits in `task-1-report.md`. Live stock QA is a separate stage.

## Independent review follow-up

Extend `write-existing-file-guard.test.ts` with a deterministic interleaving of a pending Read and an admitted Write across sessions, then a fixture rooted in `.omo/plans`. Capture both RED failures before editing the guard. In `write-existing-file-guard.ts`, discard pending Reads of the admitted canonical target from other sessions and check `.omo` in the canonical absolute path after containment. Re-run the focused suite, preview and V1 guard regressions, adapter typecheck and whitespace checks. Record the follow-up evidence in `task-1-report.md`.
