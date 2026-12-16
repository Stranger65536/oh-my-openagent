# Integrate the reviewed roster and doctor preview

Parent plan: `docs/superpowers/plans/2026-12-15-opencode-2-5-1-stock-production.md`, Tasks E/F. Source base: `f2af21a30a6215302e484b5a220f908a3b0e7312`.

1. Record the clean base, seed only the 17 already verified roster paths from `opencode-v2-roster` and the four doctor paths from `opencode-v2-stock-doctor`. Verify the byte manifest, review-diff identity, exact disjoint path sets, unchanged source trees and whitespace. This integration introduces no new product logic.
2. Run the frozen Bun install, the existing adapter roster/export/System test owners and adapter typecheck. Run the normal build and record `dist/index.js`, bundled CLI and TUI hashes. Retain receipts even on failure.
3. Reuse the existing host driver for stock 2.5.1 preview on/off and both V1 binaries. Verify the already established roster, model config, authorization, and V1 fan-out behavior on the integrated bundle. Use the CLI `doctor --json` driver against its built Bun entry and exact stock 2.5.1 / V1 hosts. Check binary and bundle identity, before/after database counts, targeted source config hashes and cleanup. Stop if inputs diverge.
4. On the built integration tree, run the unchanged wrapper/layout gate with the checksum-verified Bun 1.4.4 from the baseline investigation. Use its successful isolation pattern: separate private npm user and global configs, private cache, and local child PATH rooted at the same Bun executable. Record actual results and artifact identity. This is a package-layout preview check, independent of full installed release qualification.

Acceptance is the combined local preview on the pinned fixtures. Other parity rows and the release gate remain active. The original roster and doctor worktrees stay intact.

## Integration review follow-up

Two review findings affect the normal entry points. Keep V1 reporting intact.

1. Extend `checks/tuple-plugin-entries.test.ts` for the actual V2 local-directory URL, using a manifest in a directory with a space and a foreign manifest with an OmO-looking directory name as a control. Run RED. Reuse manifest-based local package identification from `checks/tui-plugin-config.ts` in `checks/system-plugin.ts` on V2, with correct local URL decoding and no remote inspection.
2. Extend the pruning test in `checks/config.test.ts` so V2 reports that the same incomplete config cannot update the preview roster. Run RED. Thread the already gathered host version from `runner.ts` through `checks/index.ts` to `checks/config.ts`; keep the runtime fail-closed policy and make the Configuration result reflect that policy, without claiming any running roster state. Extend the roster rejection/retention owner test for a valid model alongside a rejected value.
3. Re-run focused tests, adapter typecheck, build, and isolated integrated `doctor` with the same local-directory entry used by the live roster. Confirm the invalid-config diagnostic and cold/reload behavior on stock 2.5.1, plus normal opt-in, opt-out and V1 regressions. Freeze the new exact diff for scoped re-review.
