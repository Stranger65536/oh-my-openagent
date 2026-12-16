Status: complete
Assignment ID: `STOCK-PACK-PAIRED-PINNED`

## Result

The 15-second packaging timeout reproduced on the clean baseline after a fresh pinned build. The candidate passed the unchanged gate on this run. Both inputs crossed the 15-second mark between standalone runs while their build digests and pack inventories stayed identical. The timeout does not require the candidate changes. The comparison does not identify the cause of the timing variability or rule out a smaller input-dependent effect.

## Controlled Windows pair

Both worktrees started at `f2af21a30a6215302e484b5a220f908a3b0e7312`. The baseline had no changes. The candidate matched all 26 paths and SHA-256 values in `candidate-source.json` (manifest SHA-256 `4f652946dbd8f910453df794cf8023eaebe32dd6293ce0fee2bb39f44eba52e5`). Neither had an existing `dist/` or dependency install. The same three test file hashes matched across the pair.

This was Windows 11 Pro build 26300, x64, with both checkouts, the pinned tool, and the private scratch on `C:` (NTFS). Both lanes used Node `24.22.3`, npm `11.19.1`, Git `2.56.1.windows.1`, and the same allowlisted PATH. The explicit Bun image was `1.4.4`, revision `38afee6c8`, SHA-256 `cb1d8e6564e655e49d30cead359750a1cbbd12f42651caa4b62244d7bd93c244`. Before and after checks verified the parent image, a `Bun.spawn(["bun", ...])` child image, and the one result from Windows `where bun`; the gate banners matched the pin and no root `node_modules/.bin/bun*` shim was present. The wrapper and package-layout tests ran unchanged with their normal preloads.

Both used `bun install --frozen-lockfile --ignore-scripts` and `bun run build`, with separate empty Bun and npm caches at install, `prefer-offline` for npm, and four distinct credential-free npm configuration files (equivalent contents per role). The full build ran the usual submodule step with private Git metadata referencing the object's existing read-only store; all four resulting submodule checkouts matched their indexed commits. No existing build output was reused. No credentialed environment was imported.

| Process | Baseline | Candidate |
|---|---:|---:|
| Frozen install | 45.719 s, exit 0 | 46.448 s, exit 0 |
| Full build | 349.861 s, exit 0 | 307.365 s, exit 0 |
| First dry run, baseline then candidate | 58.631 s, exit 0 | 33.104 s, exit 0 |
| Unchanged wrapper/layout gate, baseline then candidate | 25.973 s, exit 1; 21 pass, 6 fail, 1 error | 9.825 s, exit 0; 27 pass, 0 fail |
| Reverse dry-run order, candidate then baseline | 9.734 s, exit 0 | 1.642 s, exit 0 |

The standalone command was `bun pm pack --dry-run --ignore-scripts`. The gate was `bun test script/verify-openagent-wrapper.test.ts script/openagent-wrapper-install.test.ts script/package-layout.test.ts`. The baseline gate recorded `this test timed out after 15000ms` at 15,003.86 ms, killed the pack child (reported exit 143), and reused its rejected promise in the remaining layout assertions. The candidate's first pack-backed assertion passed in 366.47 ms; successful layout assertions only complete after the child's output and zero exit. Both wrapper suites passed on both inputs. The gate was run once per input; the reverse comparison was standalone only. No measured process hit the outer observation limit, and the post-run process check found zero processes using the pinned executable.

## Startup bound and remaining uncertainty

Across the four standalone packs, the runner's spawn event arrived within 2.09–3.61 ms, and Bun's first output within 41.04–45.99 ms. The `bun pm --help` startup control exited in 45.48–61.61 ms. The first packed-path output came at 3.535 / 1.636 s in the first pair (baseline / candidate) and 1.015 / 1.106 s in the reverse pair (candidate / baseline). On the first pair, approximately 55.096 s and 31.468 s elapsed **after** the first packed path, so executable startup cannot account for the slow runs. This does not further divide elapsed time among file walking, reading, output, and host scheduling.

The baseline was slower in both orders, but each tree's duration varied substantially without an input change. The later runs naturally occurred after more reads, and the gate uses Bun's pipe reader while the standalone runs use a Node observer. Neither the filesystem cache nor antivirus/EDR scanning, disk contention, or system load was reset or measured. These are possible confounders on this local volume, not identified causes. The smallest follow-up is to hold one completed tree fixed and alternate the Node observer with a Bun parent using the gate's exact `Bun.spawn` and `Response` drain, recording first output and exit under the same warm cache conditions. That separates observer effects before any source-level attribution.

## Inventory and integrity

| Dry-run output | Baseline | Candidate |
|---|---:|---:|
| Normalized paths (Bun reported the same count) | 4,397 | 4,400 |
| Exact unpacked file bytes | 50,148,388 | 50,480,415 |

The candidate added `dist/opencode-v2/build-agent-roster.d.ts`, `dist/opencode-v2/register-agents.d.ts`, and `dist/opencode-v2/roster-permissions.d.ts`; no paths disappeared. Fourteen common paths changed size, led by `dist/index.js` (+324,296 bytes). Net growth: 332,027 bytes. The normalizer checked the reported file count and recorded exact on-disk bytes for every listed path. No tarball was written, so there is no compressed archive size. Inventory receipts matched within each lane across both orders.

| Digest | Baseline | Candidate |
|---|---|---|
| Source SHA-256 before and after | `3ca0652d1ffd67d26a6c13aba2de402201bb57872e1739648eedd73845f978d2` | `89b9a275bef7b771e9daa98c3b1fc5a1c6974be1cae2d725d92253489ecef1e8` |
| Pre-build SHA-256, both | `eef241c5ef3995ca6b0cd5db96f2731dca8b4da83ae3bba9fc7b5ee9fc2c5d26` | `eef241c5ef3995ca6b0cd5db96f2731dca8b4da83ae3bba9fc7b5ee9fc2c5d26` |
| Build SHA-256 after build, gate, and reverse pair | `9194b4ed6d12ce24076053671b3e6dac4c54f497724e1d68645798e40637ee49` | `ce81fb22d3206c27aa4161cff4de4d2b423928004825b579cedb22e2649da01b` |

The source receipts hash every tracked root-checkout file plus candidate additions and record gitlinks separately. Build receipts cover the root `dist/`, nested runtime distributions, and staged skill/plugin trees; dependencies and Git metadata are excluded. `paired-receipts.json` indexes results, `inventory-delta.json` lists exact differences, and each process has its own stdout, stderr, and exit receipt. `SHA256SUMS` covers the retained evidence files. Logs were sanitized at capture; no raw environment, credentials, machine-wide trace, or live harness database was captured. These measurements establish Windows bounds for these trials, with no release or cross-OS conclusion.
