# STOCK-PACKAGING-PINNED

Status: complete. The unchanged packaging gate passed on the clean Windows baseline with pinned Bun 1.4.4: **27 passed, 0 failed, 0 errors**, exit 0, 15.026 s wall time (14.98 s reported by Bun). An earlier invocation timed out in the package-layout test and also encountered a separate npm config setup error. The successful invocation establishes package-content coverage for this baseline on this runner; it does not establish that the timeout is gone.

## Source and runtime

- Worktree: `opencode-v2-stock-delegation-probe`, HEAD `f2af21a30a6215302e484b5a220f908a3b0e7312`. Tracked state was clean before and after; final Git status had no nonignored entries. Before/after SHA-256 manifests match for 3,037 selected source and build inputs. `dist/index.js` still has baseline digest `35ac5740129d6cfa2dbe8ac04761424daf6351a7fc0b0c9cf0c2e5f4d9f76493`. The existing build was produced with Bun 1.4.5 in the prior baseline exercise and was reused as requested.
- Windows x64, reported OS build `10.0.26300.0`. The pin is recorded in `.github/workflows/ci.yml`, `.github/workflows/publish.yml` and `.devcontainer/Dockerfile`.
- Bun `1.4.4+38afee6c8` (revision `38afee6c84fcf48c0edb2466aa4b27d287a59c30`) came from the official [oven-sh/bun Windows x64 release asset](https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-windows-x64.zip). Download size and SHA-256 matched the GitHub release API asset metadata. Archive SHA-256: `cd2c0fccc78f3ede1f50ca827a15f063eda13d4d150a3d0674f4f6e323d864a5`; executable SHA-256: `cb1d8e6564e655e49d30cead359750a1cbbd12f42651caa4b62244d7bd93c244`. `bun-acquisition.txt` records the official asset metadata, download timing and local extraction path.
- A process-local allowlist retained the Windows environment needed by the gate and scoped `PATH` to the extracted Bun, existing Node and Git, and Windows system directories. Scratch and npm cache/config files were under the approved Temp/opencode directory. The identity probe used the same working directory and `Bun.spawn` lookup as the package-layout test. Windows CIM separately observed the real `bun pm pack --dry-run --ignore-scripts` child during both invocations using the same pinned image as the parent. The shell's original Bun remained 1.4.5.

## Runs

The test command for both invocations was:

```text
bun test script/verify-openagent-wrapper.test.ts script/openagent-wrapper-install.test.ts script/package-layout.test.ts
```

| Evidence | Exit | Wall time | Observation |
| --- | ---: | ---: | --- |
| `gate-setup-attempt.txt` | 1 | 22.027 s | 14 pass, 6 fail, 2 errors. The first pack-backed check timed out after 15,000 ms and the runner killed the child (exit 143, empty stderr). Five further checks shared its rejected promise. Separately, npm rejected the same empty file being assigned as both user and global config, so the 7 wrapper-shape checks did not run. |
| `pinned-package-tests.txt` | 0 | 15.026 s | The same gate, with two distinct empty npm config files and no test changes or timeout flags: 27 pass, 0 fail, 0 errors, 60 assertions. Both wrapper files passed, and the first pack-backed check completed in 5,860.03 ms with all subsequent package-layout checks passing. |
| `standalone-pack-timing.txt` | 0 | 1.682 s | One independent `bun pm pack --dry-run --ignore-scripts`: 4,397 entries, 50.22 MB unpacked, empty stderr. This measurement is diagnostic and is not a gate result. |

`script/package-layout.test.ts` gives each pack-backed check 15,000 ms and caches the first pack promise. The initial package-layout failures came from the deadline and shared child exit before the package-content assertions ran. The successful gate evaluated those assertions. The timing differed across invocations on this runner; the cause of that variation was not isolated. The earlier evidence under `../20261215-opencode-v2-baseline-inventory/` used Bun 1.4.5 and recorded 21 pass, 6 fail, 1 error, with the same package-layout timeout signature.

The exact process outcomes, identity receipts, input hashes and local evidence digests are in this directory. The standalone pack capture omits the full file listing and retains its count and size summary. Environment dumps and release CDN query strings were not recorded. This is local Windows baseline evidence only; no candidate, cross-platform, or release result is claimed.
