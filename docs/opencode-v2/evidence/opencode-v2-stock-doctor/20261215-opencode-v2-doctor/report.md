# Stock OpenCode 2.5.1 doctor evidence

Baseline `f2af21a30a6215302e484b5a220f908a3b0e7312`, branch `feature/opencode-v2-stock-doctor`. The System diagnostic recognizes valid V2 native `plugins` strings and `{package, options}` entries. It warns that 2.5.1 is preview-only and that full support on other 2.x versions is unverified. Legacy `plugin` entries still work. JSON capabilities and exit-code semantics did not change; system warnings do not cause a nonzero exit.

## Automated checks

| Scope | Observed |
| --- | --- |
| Baseline system / binary tests | 20 passed. |
| RED (`red.txt`) | Four expected failures: two V2 versions reported `pass` rather than `warn`, and two native entry forms were not detected. |
| GREEN (`green.txt`) | 29 passed across System, binary and config entry tests. |
| Review RED (`review-red.txt`) | Three expected failures: malformed legacy fields and array-valued native options hid the valid registration or pin. |
| Doctor (`doctor-tests-recheck.txt`) | Final run: 206 passed across 30 files. The preceding `final-doctor-tests.txt` run passed 203 tests but failed three unchanged spawn/dependency tests on timeouts; the unmodified full command passed on rerun. The preload reported existing Codex fixture temp leaks. |
| Adapter typecheck (`final-typecheck.txt`) | `bun check --no-script --all -p packages/omo-opencode/tsconfig.json`: no type errors across 2,370 files. |

## Real host

From this worktree on Windows with Node 24 and Bun installed:

```powershell
$temp = "$env:LOCALAPPDATA/Temp/opencode"
node .omo/evidence/20261215-opencode-v2-doctor/verify-doctor.mjs "$temp/omo-fanout-20261215" $temp
```

The probe runs the OmO CLI source entry `doctor --json` with real pinned executables on an isolated path. Its Bun preload makes unauthenticated network reads return a synthetic `503`; the actual binary discovery, process invocation, version parser, configuration reading and System report remain live.

| Lane | System outcome |
| --- | --- |
| Stock 2.5.1, native `plugins` entry | `warn`; expected OmO pin retained; no missing-plugin error. |
| Stock 2.5.1, malformed legacy and native siblings | `warn`; the valid entry supplies the pin. |
| Stock 2.5.1, compatible legacy `plugin` tuple | `warn`; expected OmO pin retained; no missing-plugin error. |
| V1 1.19.3, legacy `plugin` tuple | `pass`; expected OmO pin retained. |

The [final receipt](run-h0Tgqi/result.json) distinguishes the configured `5.1.120` pin from the CLI version `5.1.121`. It contains both binary digests, exact config paths and unchanged live session counts (`1`, `196`) and config hashes. The earlier rerun (`run-5AIrob/result.json`) stopped at the binary version command before producing any diagnostic result. Both sandboxes were removed. See [artifact digests](SHA256SUMS).

Independent re-review found both input validation issues resolved and no new material issue in the four-file delta. This check verifies the diagnostic on Windows. It does not load a V2 session or verify agents, delegation, installer behavior, other platforms, or overall release parity. No real provider credentials or account data were used.
