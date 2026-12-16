# Windows container package gate

**Passed: 27 tests, 0 failures, exit 0.** The unchanged wrapper and package-layout gate completed in 8.010 seconds in a fresh Windows container. The original 15-second pack deadline remained in force.

## What ran

- Local Docker Windows x64 engine, a disposable Hyper-V-isolated Microsoft Nano Server LTSC 2025 image at `sha256:f29bdbc2a50e7c954c5514c24f94016446cf161906444cc007a1e0973ceb8065` (image OS `10.0.26100.34034`).
- Reviewed candidate: base `f2af21a30a6215302e484b5a220f908a3b0e7312`, the 26 reviewed changed paths and the existing paired Bun 1.4.4 build. The staged Git metadata includes the indexed vendored LSP package. The staged manifest includes all 4,400 recorded pack paths. The guest verified all 22,597 staged source and build file hashes.
- Bun `1.4.4+38afee6c8`, SHA-256 `cb1d8e6564e655e49d30cead359750a1cbbd12f42651caa4b62244d7bd93c244`, resolved as both test parent and pack child. Node 24.22.3, npm 11.19.1 and Git 2.56.1 matched the host pair.
- The container used the host's DNS resolvers via its own launch options. The original `bun install --frozen-lockfile --ignore-scripts` installed 596 packages in 37.52 seconds. No host Docker or DNS settings were changed by the QA.
- `bun test script/verify-openagent-wrapper.test.ts script/openagent-wrapper-install.test.ts script/package-layout.test.ts` exited 0. The first pack-backed layout assertion completed in 534 ms. A container receipt records actual Hyper-V isolation, gate exit and removal of the owned container.

## Scope and retained results

The read-only mount contained only a staged candidate archive, its manifest and test tools. The guest extracted the candidate to its own filesystem. Real worktrees, home directories, credentials and the Docker socket were not mounted.

`omo-win-pack-gate-660260cf.{json,stdout.txt,stderr.txt}` are the passing receipts. The earlier Server Core pull hit its 900-second deadline; the first Nano Server boot verified the toolchain but failed during dependency acquisition before the tests. The default-DNS failure and host-resolver HTTP 200 control are retained. The staged offline cache was not used in the passing run.

This proves the unchanged packaging gate on a fresh container filesystem on the same physical Windows runner. It does not explain the [native post-reboot deadline failure](../20261215-opencode-v2-post-reboot-gate/report.md) or establish independent Windows-runner, Linux or macOS qualification. Production registry resolution and full V1 parity remain open.
