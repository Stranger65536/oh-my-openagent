# Integrated OpenCode 2.5.1 preview on Windows

Worktree `opencode-v2-stock-preview-integration`, branch `feature/opencode-v2-stock-preview-integration`, base `f2af21a30a6215302e484b5a220f908a3b0e7312`. The initial 21 input paths matched the independently reviewed doctor changes and existing roster changes byte-for-byte. The final 26-path candidate includes the integration review fixes. See `final-source.json` for exact inputs, and `review-fix-package.txt` for the attributable follow-up.

## Verified behavior

| Check | Result and evidence |
| --- | --- |
| Review RED and final focused tests | `integration-review-red.txt`: two expected failures for local package identity and V2 rejected-config reporting. `integration-review-green.txt`: 221 passed, zero failed, across 33 files. |
| Adapter typecheck and build | `review-typecheck.txt`: no errors across 2,373 files. `review-build.txt`: all steps completed. |
| Real stock 2.5.1 opt-in and reload | `host-lfJIW2/2.5.1.json`: Sisyphus uses the configured project model, native default remains `qa-reviewer`, and host-triggered catalog updates remove, restore and deny the OmO model as expected. |
| Real stock opt-out and invalid cold start | `host-h9oTc8/2.5.1-off.json` and `host-xoYv7L/2.5.1.json`: no Sisyphus and zero provider requests. The invalid-config lane reports why the roster was not applied. |
| V1 fan-out | `host-lfJIW2/1.18.31.json` and `host-lfJIW2/1.19.3.json`: each returned four distinct child results from four linked children at peak concurrency four. Expected V1 schema/migration writes stayed inside the synthetic sandbox. |
| Bundled CLI `doctor --json` | `run-jxbVl2/result.json`: System warns on all five stock 2.5.1 config forms and passes on V1 1.19.3. It identifies the local-directory package used by the roster, retains the named package pin, and separately warns that the preview cannot apply the incomplete config. |

All host executable fingerprints match the pinned Windows fixtures. The three roster run directories each hold a before/after isolation receipt and immutable server, TUI and CLI hashes. The doctor receipt binds the same CLI hash and shows unchanged live session counts and config hashes. Each fixture sandbox was removed; the provider was loopback with synthetic data. Credentials, authorization headers, and real session contents are omitted. Focused tests and the build used local Bun 1.4.5; the package gate below used the exact repository pin.

The independent scoped re-review verified both diagnostic fixes and found no new material issue in the nine follow-up paths. It reviewed POSIX URL handling in source; the real-host replay is Windows only.

Reproduce from the integration worktree with its built artifacts:

```powershell
$e = '.omo/evidence/20261215-opencode-v2-stock-preview-integration'
$env:OMO_QA_REFRESH = '1'
$env:OMO_QA_PREVIEW = '1'
$env:OMO_QA_REJECTED_ROSTER = '0'
node "$e/verify-hosts.mjs" 1.18.31 1.19.3 2.5.1
$env:OMO_QA_PREVIEW = '0'
node "$e/verify-hosts.mjs" 2.5.1
$env:OMO_QA_PREVIEW = '1'
$env:OMO_QA_REJECTED_ROSTER = '1'
node "$e/verify-hosts.mjs" 2.5.1
$temp = "$env:LOCALAPPDATA/Temp/opencode"
node "$e/verify-doctor.mjs" "$temp/omo-fanout-20261215" $temp
```

## Remaining release gates

The unchanged three-file wrapper/layout gate on the final built preview used pinned Bun `1.4.4+38afee6c8` and exited 1: **21 passed, 6 failed, 1 error**. The first pack-backed test exceeded the 15-second deadline and its child exited 143. `review-package-result.json` binds the result to the same artifact hashes as live QA. The initial integration payload completed a separate standalone pack dry-run in 38.355 seconds; that is diagnostic only. Clean baseline passed the gate in a separate invocation, with variation across runs. The timing cause remains unconfirmed.

The exact bundle has not been qualified as an installed release, nor exercised on Linux or macOS. The broad suite and remaining functional rows are still release gates. The upstream delegation, command, skill catalog and MCP contracts remain open, and the current skill loader does not provide the explicit tool's required permission-first boundary. The integrated feature stays opt-in.
