# Native Windows packaging deadline, Task G.3

**The unchanged 15-second package gate is intermittent on this Windows host.** The reviewed preview and clean baseline both failed and passed with Bun `1.4.4+38afee6c8`. In a traced failure of the paired candidate rebuild, the pack child was still emitting the inventory when Bun killed it. It returned 4,303 of 4,400 paths with no completion summary. The same rebuild completed all 27 tests later in the same series. Task G.3 remains open for release qualification.

## Proven inputs

- The exact Windows Bun executable matched SHA-256 `cb1d8e6564e655e49d30cead359750a1cbbd12f42651caa4b62244d7bd93c244`. The reproduction used an explicit parent executable, checked `where bun` with a private PATH, and verified the trace child resolved that image. Local Bun 1.4.5 was not used.
- The integration worktree matched all 26 reviewed source hashes and the final review's manifest, server, TUI and CLI hashes before and after. Its four shipped runtime entrypoints also matched the actual payload archive (`feb43eaa357193f9728390fd669280a2f0925f9db458e128095b52481950f4f8`); the wrapper archive matched `a37d5bdd2265722ffe0741e47f291d7bff5329d587adaf5225106ff89ede80ad`. Source base: `f2af21a30a6215302e484b5a220f908a3b0e7312`.
- The two paired lanes also matched the original manifests: baseline 17,330 source and 7,184 build records; candidate 17,334 source and 7,187 build records. The paired candidate had the same 26 reviewed inputs and same reviewed main/TUI/Bun CLI bundle hashes. All three lanes ran the same test file bytes and normal repo preloads. The integration tree also held an existing untracked `graphify-out/` (7,448 files); it was left intact and the standalone preview inventory matched all 4,400 reviewed paths. The two paired lanes had no such directory.

## Unchanged gate

Run in each existing build tree:

```text
bun test script/verify-openagent-wrapper.test.ts script/openagent-wrapper-install.test.ts script/package-layout.test.ts
```

The following are measured wall times in milliseconds, per lane in run order. Raw ordering and startup/exit/EOF for the outer process are in `native-receipt.json` and `mixed-receipt.json`. Every green was **27 pass, 0 fail, exit 0**; every red was **21 pass, 6 fail, 1 error, exit 1**. The first red assertion ran `15,001.53` to `15,004.80` ms in the seven initial runs. Both wrapper suites passed in every unchanged run.

| Lane | Initial series (all red) | Interleaved follow-up with tracing runs omitted |
| --- | --- | --- |
| Reviewed integration preview | 22,837.48; 17,998.33; 24,543.96 | 3,625.36 green; 3,624.53 green |
| Clean paired baseline | 21,122.88; 18,437.53; 18,392.79 | 18,151.80 red; 3,161.06 green |
| Paired candidate rebuild | 19,982.05 | 18,440.12 red |

The existing clean Hyper-V Nano Server result was green at 8.010 s (27/27) on the same physical Windows host. It confirms environment-dependent behavior, but does not isolate the host variable or qualify an independent runner.

## Child timing

`script/package-layout.test.ts:189–202` is the first assertion awaiting the shared pack promise. `runPackDryRun()` at lines 146–164 spawns `bun pm pack --dry-run --ignore-scripts`, then awaits two `Response.text()` drains and `packProcess.exited`. On timeout the test runner terminates the child. The reused rejected promise produces the five downstream test failures and the unhandled error. There is one timed-out pack process.

The external diagnostic preload in `observe-spawn.mjs` observed only this child. The tests, deadlines, subprocess arguments, streams and original `Response.text()` promises were unchanged. It sampled the Win32 process handle using `GetProcessTimes`, `GetExitCodeProcess` and `GetProcessIoCounters`. Time zero is immediately before `Bun.spawn`, so times below are separate from the test runner's outer wall time. Drain completion is the time the original `Response.text()` resolves, which includes pipe EOF. The Windows process lifetime comes from kernel timestamps.

| Trace | Spawn returned | Stdout drain | Stderr drain | Bun exited (code) | Windows process lifetime | Pack entries |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Paired candidate red, PID 42788 | 4.261 ms | 15,002.635 ms | 15,002.684 ms | 15,004.144 ms (143, SIGTERM) | 15,000.328 ms | 4,303; no summary |
| Same paired candidate green, PID 38060 | 4.298 ms | 1,115.956 ms | 1,115.464 ms | 1,117.306 ms (0) | 1,110.601 ms | 4,400 |
| Reviewed preview slow green, PID 27812 | 3.689 ms | 13,711.920 ms | 13,711.210 ms | 13,713.344 ms (0) | 13,707.521 ms | 4,400 |
| Reviewed preview fast green, PID 42472 | 4.722 ms | 571.129 ms | 570.324 ms | 572.664 ms (0) | 560.670 ms | 4,400 |

In the red trace, at 14,012.861 ms Windows still reported that the child was active. It had written 321,494 bytes; by termination it had written 325,551 bytes. Stdout recovered all 325,551 bytes; successful runs of that build emitted 333,442 bytes. Stderr was empty. The child accumulated only 531.25 ms of CPU time across its 15,000.328 ms lifetime. Its reads were unchanged at 133 from the 1-second sample through termination. Other I/O operations (Windows' aggregate category) increased from 37,271 at 1.006 s to 49,850 at termination; the matching green completed 50,281. See `targeted-rebuild-trace-{1,2}.log`.

Thus the work **did not finish before the deadline** in the traced red. Neither spawn time nor late EOF/exit notification explains the missing entries. The measurements do not rule out delays during individual writes or identify the cause of the child's off-CPU time.

### Standalone controls (diagnostic only)

| Observer / command | Reviewed preview | Clean baseline |
| --- | ---: | ---: |
| Node `spawnSync`, piped Bun pack | 802.96 ms | 589.11 ms |
| Node async streams, Bun pack | 352.47 ms | 327.98 ms |
| Bun async `Response.text()` / exit, child only | 557.841 ms | 476.412 ms |
| Node async, Bun pack with stdout discarded | 329.33 ms | 490.85 ms |
| Node 24.22.3 / npm 11.19.1 `pack --dry-run --json --ignore-scripts` | 9,829.79 ms | 8,741.15 ms |

In the final Node async stream trial, the preview's first packed line/last packed line/stdout EOF/exit were 232.62/350.28/351.06/352.43 ms. On baseline they were 191.75/320.23/326.49/327.94 ms. Node streaming and npm each returned exactly the prior Bun inventory path hashes, with 0 additions and 0 removals in both lanes. The stdout-discard runs and successful pipe runs were warm observations; they do not prove pipe mode cannot contribute to some slow runs. The earlier paired Node-stream standalone runs already exceeded 15 seconds outside Bun's test runner (58.631 s baseline; 33.104 s candidate), so the test runner's pipe reader is not required for the slowness.

## Remaining uncertainty and fix location

The smallest verified cause is a live Bun pack child making slow, incomplete progress through inventory generation on the native host, with very little CPU time and no lag after exit. The next hypothesis is latency in Windows filesystem metadata operations during Bun's walk. The observed increase in Windows' `OtherOperationCount` is compatible with that, but the aggregate counter cannot identify the syscalls, a filesystem filter or scanner, cache effects, disk contention, or scheduler delay. Independent host load and cache state were not held fixed.

To confirm, capture durations and stacks for directory/metadata operations, stdout writes and thread wait/ready intervals keyed to **the pack PID** on one slow and one fast run of the same tree. If the excess wall time is in directory/metadata calls, use the stacks to distinguish Bun's traversal, a filesystem filter and underlying storage. If the excess is in writes or runnable time, investigate pipe throughput or scheduling at that boundary instead. Host-wide traces were not collected.

The minimal repo fix seam is `script/package-layout.test.ts::runPackDryRun`, or the runner invoking it if host wait is confirmed. If the release contract is specifically npm publication, compare using the existing `script/npm-pack-paths.mjs` parser and the actual release packer: this standalone npm control matched every path, but did not prove repeated timing, exact bytes, or a passing replacement gate. If the fork's release artifact remains Bun-packed, keep measuring that operation and fix the confirmed Bun/runner source of the wait; an npm result cannot qualify it. Keep the 15-second threshold and current assertions intact.

## Replay and isolation

From the roster worktree on Windows, with the existing artifacts:

```powershell
$e = '.omo/evidence/20261216-opencode-v2-parity-next/package-gate'
node "$e/replay.mjs"
node "$e/replay.mjs" observation-trials.json
node "$e/replay.mjs" mixed-trials.json
node "$e/replay.mjs" targeted-trials.json
node "$e/replay.mjs" output-trials.json
node "$e/verify-evidence.mjs"
node "$e/checksums.mjs" --verify
```

Each batch used private temporary home/XDG, application data, temp, Git configuration, and Bun and offline npm cache paths. Only `rev-parse`, `status` with optional locks off, and the gate's own `ls-files` read existing Git metadata. The preload required an existing LSP daemon dist and ran no build. No OpenCode executable ran. Read-only before/after session counts and config digests matched in each batch; all scratch profiles were removed. Retained logs are bounded and sanitized (no raw environment, credentials, session contents or full standalone inventory). `verification.json` and `SHA256SUMS` attest inputs and retained evidence.

Ubuntu WSL2 x86_64 was available, but `which bun node npm git` found only Git and Windows npm on the inherited PATH. No native Bun 1.4.4 image or native Node binary was found in the installed locations or known staging area. The existing Linux stock OpenCode artifact is not a Bun test runner. No unverified binaries were downloaded; Linux package-gate execution was unavailable. No independent Windows, native Linux, or macOS gate claim is made.
