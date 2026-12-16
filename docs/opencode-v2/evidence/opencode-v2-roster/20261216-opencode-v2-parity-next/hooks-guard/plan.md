# Tool guard stock proof

Scope: Task E3 and representative HOK-12. Use the same synthetic tool-call sequence on the pinned V1 artifact and stock 2.5.1. Keep shell guards (HOK-11), other HOK-12 behaviors and comment/redirect/truncation (HOK-14) separate.

1. Verify host binaries, V1 archive and extracted server entry against their prior receipts. Prepare only isolated host config, data, cache, state, working directory and temp. Snapshot live counts read-only and hash the two known live config files before and after.
2. Add `probe-v1.mjs` for a normal synthetic JSON-error result and observation of V1 call phases; add `probe-v2.mjs` using the public Promise tool and permission context. Use a finite fixture-name list and an initially known file set, and only grant from successful native reads. Exercise no extra file reads in the V2 hook.
3. Drive top-level CLI calls with `verify-hooks.mjs` and a loopback-only Responses fixture. Assert provider-facing feedback, same-session identity, permission and before/after ordering, exact file bytes, hook off controls, and recoverability on invalid arguments. Contrast thrown and returned values. If cheap, re-drive after disposing a registration.
4. Write `report.md`, digest receipts, and mark any untested variants and mismatches explicitly.
