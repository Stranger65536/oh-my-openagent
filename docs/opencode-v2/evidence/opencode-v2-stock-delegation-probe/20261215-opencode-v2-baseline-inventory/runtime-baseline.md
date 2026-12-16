# Clean V1 source replay on Windows

The clean `f2af21a30a6215302e484b5a220f908a3b0e7312` checkout built successfully using `bun install --ignore-scripts --frozen-lockfile` and `bun run build` (local Bun 1.4.5). The build left tracked files unchanged. The loaded `dist/index.js` digest is `35ac5740129d6cfa2dbe8ac04761424daf6351a7fc0b0c9cf0c2e5f4d9f76493`.

Run `node .omo/evidence/20261215-opencode-v2-baseline-inventory/verify-hosts.mjs 1.18.31 1.19.3` from this checkout. The [final replay](replay-ji3yZV/) verifies four linked children, all four distinct fixture results and peak concurrency four on each pinned host. The parent requests show 16 model-visible tools under the selected fixture policy; this is one configuration, not an exhaustive registry census. Both sandboxes were removed. Live counts were unchanged (`1` V1, `197` V2); the two recorded config hashes and the replayed bundle digest also stayed unchanged.

The first two replays rejected a fixture assumption that startup would leave the synthetic config files byte-for-byte unchanged. Both hosts added only `$schema` to the synthetic OpenCode config and the `2026-08-reasoning-unification` marker to the synthetic OmO config, with all original values preserved. The final replay asserts those exact changes. The second attempt (`replay-89Y4II/`) also had a live V2 count change and is not accepted as isolation evidence.

The unchanged package-layout and wrapper test command on the clean baseline reproduced the roster result: **21 passed, 6 failed, 1 error**. The package-layout pack child hit its 15-second budget and exited 143. This failure predates the preview changes on this runner; the release check remains red. See `baseline-package-tests.txt` and `SHA256SUMS`.

The provider and inputs were loopback-only fixtures. No real prompts, credentials, headers or config contents are captured. This replay used the built server directly; installed artifact identity, all configuration gates, other tool behaviors and other platforms remain pending.
