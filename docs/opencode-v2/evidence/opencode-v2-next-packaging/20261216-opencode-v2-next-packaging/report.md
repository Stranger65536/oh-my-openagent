# Task G.3: package gate on Windows, WSL2, and Hyper-V

**The unchanged gate passed 27/27 on Ubuntu WSL2 twice, in a pinned Windows Nano Server Hyper-V container, and in one native Windows trial. Native Windows also timed out on the identical materialized input. G.3 remains open for a stable native result or independent release-runner qualification.** No tracked source, tests, assertions, or test deadlines changed.

## Tested input

- Worktree `opencode-v2-next-packaging`, detached at `0614f9cc09fded46491d14c1efb845736d0e9dd5`. The three test file hashes match in all receipts. The normal `bunfig.toml`, `test-env.ts`, and `test-setup.ts` ran. The native tree arrived without a `dist/`; its dependency junction already pointed to the roster worktree at the same HEAD. Its `@opencode/plugin` was 2.5.1.
- Windows Bun `1.4.4+38afee6c8` was checked against `candidate-post-reverse-bun-proof.json`, with executable SHA-256 `cb1d8e6564e655e49d30cead359750a1cbbd12f42651caa4b62244d7bd93c244`. The native `where bun` and `Bun.spawnSync` resolution agreed. The container verified the staged binaries, then checked parent revision and child resolution. Windows Node executable SHA-256 `86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6`; Git launcher SHA-256 `177bc8a9af84fa3a400c694c975fda731d048279c074e1a93947ce8b067ebb48`.
- To run the as-received tree without an implicit npm build in the test preload, `stage-preload.mjs` copied just the prior paired LSP daemon output after checking its SHA-256 and confirming that its source paths were unchanged. `materialize.mjs` then staged 2,670 ancillary generated files from the prior verified candidate, checking every hash and unchanged source areas. It rebuilt the current checkout's server, TUI, Bun CLI and Node CLI bundles, schemas, and declarations with the repository's existing build commands. `materialize.json` has bundle and ancillary hashes. This was not a new full release build or a test of Linux-built platform payloads.
- WSL2 and Hyper-V staged the **same 21,758 input file hashes** from the current checkout and generated outputs. Both guests verified each input before the gate and again afterward. Each had a distinct private `bun install --frozen-lockfile --ignore-scripts`, with no copied `node_modules` and no published OmO payload substitution. The container used only a read-only staged-input mount and the existing Nano Server LTSC 2025 image pinned to registry digest `sha256:f29bdbc2a50e7c954c5514c24f94016446cf161906444cc007a1e0973ceb8065`, image ID `sha256:7ac04cb6ec79c2184f825c3ab5a9b74ae3eb60a13fc62fc86bdcb5159ccf3300`.
- Ubuntu 22.04.3 LTS ran on the WSL2 native ext4 filesystem. `linux-tools.mjs` verified the official Bun Linux x64 zip against both GitHub release asset metadata and the release's pinned `SHASUMS256.txt`. It verified the official Node v24.22.3 tarball against the digest from `nodejs.org`. The guest rechecked both archive digests before extraction. Linux executable hashes: Bun `10702245766b225e70bbf6235fd6b47214fd94b4760d00ffaed8ab0df57ac235`, Node `a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01`, Git `07997209f4513fdee3e1eb151b1c37d56cfe37f9915d331ec37d688c6b9d3ce9`.

## Exact gate results

```text
bun test script/verify-openagent-wrapper.test.ts script/openagent-wrapper-install.test.ts script/package-layout.test.ts
```

| Run | Outer gate wall time | Result | First pack-backed assertion |
| --- | ---: | --- | ---: |
| Native, no generated payload except LSP preload (`initial`) | 18,616.35 ms | Exit 1; 21 pass, 6 fail, 1 error | 15,000.88 ms; timeout |
| Same partial tree (`partial`, unchanged run) | 9,748.59 ms | Exit 1; 26 pass, 1 fail (13 missing generated payload paths) | 6,670.10 ms; pass |
| Materialized native, trial 1 | 18,515.14 ms | Exit 1; 21 pass, 6 fail, 1 error | 15,002.55 ms; timeout |
| Materialized native, trial 3 | 12,190.70 ms | Exit 0; 27 pass | 9,148.43 ms; pass |
| WSL2, first frozen install | 1,325.02 ms | Exit 0; 27 pass | 39.06 ms; pass |
| WSL2, second frozen install | 1,283.16 ms | Exit 0; 27 pass | 26.11 ms; pass |
| Hyper-V Nano Server, frozen install with two host-route DNS resolvers supplied only to this container | 9,553.26 ms | Exit 0; 27 pass | 171.88 ms; pass |

Setup receipts retained separately: system `tar.exe` timed out staging the first WSL attempt, before a guest ran; the replay switched to the already installed Node/npm tar library. The first Nano Server attempt reached the gate with a missing `npm.cmd` in the staged toolchain (20 pass, 1 load error); the next had no per-container DNS resolvers and timed out in frozen install. The final container staged `npm.cmd`, required no image pull, and passed. These were changes to the evidence runner, not the test harness or repo. Guest stage wall time includes boot, transfer and install; table times cover the gate only.

## Per-PID diagnostic

The external `observe-spawn.mjs` preload is byte-for-byte the prior package-gate probe. It records the original `Bun.spawn` return, original stdout/stderr drain completion, Bun exit, Windows `GetProcessTimes`, `GetExitCodeProcess` and `GetProcessIoCounters`. The trace trials are separate from the unchanged runs above.

| Materialized trace | Spawn return | Stdout drain | Windows PID lifetime | Files emitted | CPU | Child exit |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Red, PID 43496 | 4.989 ms | 15,001.301 ms | 14,999.054 ms | 2,984 (207,555 bytes, no summary) | 265.625 ms | Bun 143 / SIGTERM |
| Green, PID 31860 | 3.834 ms | 233.358 ms | 231.324 ms | 4,408 (333,829 bytes, complete) | 234.375 ms | 0 |

The red child was still active at 14,014.593 ms and its write bytes grew from 89,681 at the first sample to 207,555 at termination. The stdout drain recovered every written byte. Read operations stayed at 133 from the first sample through termination, also the final count in the green. Other I/O increased from 22,204 at the first sample to 30,697; the green reached 39,120. No stderr bytes in either run. The red spent nearly all its lifetime off CPU while producing an incomplete inventory. Startup, late pipe EOF, and a missing pack result after exit do not explain the failure. Aggregate counters cannot distinguish metadata calls, a filter/driver, write latency, and scheduler wait. No per-operation ETW/stack capture was made. Neither guest result isolates the Windows host variable or qualifies a different physical runner.

## Replay and isolation

From this worktree in PowerShell:

```powershell
$e = '.omo/evidence/20261216-opencode-v2-next-packaging'
node "$e/verify-evidence.mjs"
node "$e/stage-preload.mjs"
node "$e/materialize.mjs"
node "$e/verify-gate.mjs" replay-native gate trace gate trace
New-Item -ItemType Directory -Force "$e/linux-input" | Out-Null
node "$e/linux-tools.mjs" "$e/linux-input"
node "$e/qualify.mjs" wsl
$route = Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' | Sort-Object RouteMetric | Select-Object -First 1
$dns = @(Get-DnsClientServerAddress -InterfaceIndex $route.InterfaceIndex -AddressFamily IPv4 | ForEach-Object { $_.ServerAddresses })
node "$e/qualify.mjs" container @dns
```

The relay scripts replace `wsl`, `container`, and materialize receipts when replayed; copy the original evidence directory first if both sets are needed. `verify-evidence.mjs --write` stamps the new SHA-256 list after a replay that satisfies the same recorded outcomes. A native batch containing a red returns nonzero and retains every trial.

Native QA and both guests ran with private home/config/cache/temp paths, baseline config hashes were unchanged, and no OpenCode process was invoked. Native trials kept the live Windows session row counts unchanged. Guest workspaces or containers were removed; WSL also recorded unchanged Linux live state. Windows live V2 counts increased during some guest runs while other lanes were active; the receipts retain the counts, and the guest commands did not access the live Windows DB. `cleanup.json` records no remaining qualification scratch directories, containers, or pinned Bun processes and confirms removal of the two disposable Linux tool archives. The generated native build files were left ignored for replay. No tracked edits, commit, push, PR, publication, raw credentials, auth headers, or live DB rows were retained.

The different results on identical native inputs provide no basis for a source fix. A useful next discriminator is a fast/slow per-PID syscall and thread-wait trace on an authorized host. Independent Windows and native Linux or macOS qualification and a fresh platform payload build remain outside these results.
