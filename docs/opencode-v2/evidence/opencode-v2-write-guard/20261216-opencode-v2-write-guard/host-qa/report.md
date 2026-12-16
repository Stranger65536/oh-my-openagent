# Write-existing-file guard on stock OpenCode 2.5.1 for Windows x64

**The production preview passed the default guard, one-use Read grant, `.omo` exemption, and opt-in controls. Explicit `overwrite` parity is blocked.** Stock preserves the undeclared flag in the CLI/transcript tool input but drops it from the public `execute.before` input that OmO sees. Both `overwrite: true` and `overwrite: "true"` returned the guard error and left the original bytes in place.

## What was tested and observed

The pinned executable ran `run --standalone --format json --agent build` against a loopback Responses fixture. The host loaded the production preview via the unchanged package's `./server` export. The observer registered read-only tool and permission hooks and a separate synthetic JSON diagnostic. It did not alter any read, write, schema or permission.

| Case and call ID | Model-visible result and on-disk result |
| --- | --- |
| Default preview, `qa_unread` | Exact error message `File already exists. Use edit tool instead.` in the stock `unknown` error envelope. The UTF-8 BOM, CRLF and `original café` bytes matched the original. |
| `qa_read` → `qa_write` → `qa_consumed` | Successful Read returned the original text. Native Write returned `Wrote file successfully: existing.txt`. Its BOM/CRLF Unicode replacement matched exactly. The next unread Write returned the same guard message and left the replacement intact. |
| `qa_fresh` → `qa_fresh_again` | Native Write returned `Created file successfully: fresh.txt` and created the exact 11 bytes. The next Write returned the guard message and did not change any bytes. |
| `qa_bool`, `qa_string` | Both explicit flag forms were present in the synthetic Responses wire arguments, stock CLI tool input and echoed call. The read-only `execute.before` observer saw only `path` and `content`. The production guard refused both calls, no native edit was attempted, and the files stayed byte-identical. |
| `qa_omo` | Unread Write to `.omo/plans/qa.md` used native edit authorization and wrote the exact expected BOM/CRLF replacement. |
| `qa_native_read` → `qa_native_grant` | Read was successful; the Write reached stock and returned `{"error":{"type":"permission.rejected","message":"Permission denied: edit"},"content":[]}`. The target stayed byte-identical. |
| `qa_native_overwrite` | With `overwrite: true` and no prior Read, the guard refused before native policy because it never received the flag. This leaves the requested overwrite-only path to native denial unqualified. |
| `qa_native_overwrite_read` → `qa_native_overwrite_with_read`; `qa_stock_native_deny` | With a fresh Read grant, the flagged Write reached stock and was denied. With the guard disabled, the flagged Write reached stock without a Read and was denied. Each reported `permission.rejected` and preserved the original bytes. |
| Guard disabled, preview absent, preview explicitly false, model catalog cycle | In all four, `qa_unread` succeeded natively with exact replacement bytes and no guard message. Native `write` advertised only `path` and `content`. `qa_stock_extra` sent `overwrite: true` anyway; stock omitted the flag from before/after hook input and wrote the expected bytes. |

The full parity driver exits **1** for the three unmet overwrite outcomes. All **129 assertions about observed behavior and isolation** passed across six host runs and 29 synthetic calls. Each host exited 0 with empty stderr and produced the final marker `QA_WRITE_GUARD_SETTLED`. The provider received exactly one tool output for each corresponding call ID in the next turn. For example, the original BOM/CRLF file digest was `50c650f047b98b699ad930d550cc72d1f9672d018d108b125f687473fe0e3d64`, the exact replacement digest was `1df803575830d14e8a5538ee1865d69faf459e9d3e15ffa7e54dddae475cb00f`, and the freshly created file digest was `5f48830e5f14a40a659d6d0dc49c5060febf76817de89a778201788511088fa8`. Each receipt records the per-call Buffer comparisons, observed and expected hashes, and model, CLI, hook and permission evidence.

| Matrix row | Receipt | Checks | Unmet requirements |
| --- | --- | ---: | ---: |
| Default guard | [enabled.json](enabled.json) | 37 | 2 |
| Native edit policy | [native-policy.json](native-policy.json) | 25 | 1 |
| Guard disabled | [disabled.json](disabled.json) | 19 | 0 |
| Preview absent | [absent.json](absent.json) | 16 | 0 |
| Preview explicitly false | [explicit-false.json](explicit-false.json) | 16 | 0 |
| Model catalog cycle | [model-cycle.json](model-cycle.json) | 16 | 0 |

## Why the evidence is enough

- The guard-disabled row rules out OmO consuming the flag before the observer. The synthetic wire, CLI tool input and next request include it even there; the earlier `execute.before` observer never receives it, and native Write succeeds when permitted. This places the blocker at the stock tool-input boundary. The [pinned native Write registration](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/tool/plugin/write.ts#L16-L23) declares only `path` and `content`. The matrix qualifies native successful Writes and configured file-specific denial with an actual grant, plus the native denied baseline under guard disable.
- `debug agents --standalone` kept native `build` available in every case. The preview roster, including Sisyphus with the fixture model, stayed on when only the guard was disabled and in the model-cycle fallback. The JSON result received the exact V1 reminder with default preview and when only the write guard was disabled. That diagnostic stayed byte-exact with preview absent, false, or model validation blocked by the cycle.
- The driver read the existing [V1 1.18.31 enabled](../../../../../opencode-v2-roster/.omo/evidence/20261216-opencode-v2-parity-next/hooks-guard/1.18.31-before-1797403024430.json), [V1 1.19.3 enabled](../../../../../opencode-v2-roster/.omo/evidence/20261216-opencode-v2-parity-next/hooks-guard/1.19.3-before-1797403024655.json), and [V1 1.19.3 disabled](../../../../../opencode-v2-roster/.omo/evidence/20261216-opencode-v2-parity-next/hooks-guard/1.19.3-disabled-1797403031352.json) receipts for packaged OmO `5.1.121`. It checked their model output and exact on-disk digests for `qa_unread`, `qa_read`, `qa_write`, `qa_consumed`, `qa_fresh`, and `qa_fresh_again`, and recorded the receipt, package and host hashes. These receipts cover the baseline behavior; they do not contain an explicit overwrite comparison. V1 was not rerun.

## Build and isolation

The production entry from the worktree was bundled with Bun `1.4.5` using the command in [build.txt](build.txt); see [build-output.txt](build-output.txt). Its runtime package staged the generated skill Markdown from the reviewed integration worktree and Zod `4.6.7` from the pinned dependency tree. [artifacts.json](artifacts.json) ties each staged input to its SHA-256.

| Artifact | SHA-256 |
| --- | --- |
| Stock Windows x64 `opencode.exe`, reported `opencode v2.5.1` | `d0861603553b7c5d247c7ade3b012cfada9214fd3d12b48dc43c64299e33b049` |
| `packages/omo-opencode/src/index.ts` | `77d6b81fa31c7f36646c8f2916864abcdee9f3ec6542104365dadd626d59bdbd` |
| `packages/omo-opencode/src/opencode-v2/write-existing-file-guard.ts` | `2d61eece84d0669fcab9c235d8332e92eba16649b2bb0ca1ee5bb3e32c38805e` |
| Ignored worktree output `dist/index.js` | `6b3b62303b033b5737fd4b90e21a2e5f1fabcb8d10fa3bd85f416e8f82033761` |

- Each row used a separate HOME/USERPROFILE, APPDATA/LOCALAPPDATA, XDG data/config/cache/state, temp, package cache, and `OPENCODE_DB`. The observer confirmed `os.homedir()` matched the sandbox, and each `debug paths db` reported `<sandbox>\db\opencode.db`. All owned sandboxes were removed.
- Read-only live SQLite checks remained at `session=1`, `session_v2=229`. All six monitored config paths had identical pre/post digests or stayed absent. Staged package files, staged configs and the project canary were unchanged. No agents directory was generated.
- [source-before.json](source-before.json) and [source-after.json](source-after.json) are byte-identical. Both record 33 changed/new source and manifest paths, the full status digest, tracked diff SHA-256 `cee3f88e922e7f8c2ff8587b6ca83e94cf51c1fff4fe1af1ac7788437674448e`, and the index diff hash. The already-untracked graph inventory is included in the status digest. Source, tests and manifests were untouched.

## Replay and omissions

Run from the write-guard worktree with the pinned executable, integration skill assets and V1 oracle receipts in place:

```powershell
$qa = '.omo/evidence/20261216-opencode-v2-write-guard/host-qa'
node "$qa/snapshot-source.mjs" before
bun build packages/omo-opencode/src/index.ts --outdir dist --target bun --format esm --external zod
node "$qa/verify-write-guard.mjs"
node "$qa/snapshot-source.mjs" after
```

[matrix-output.txt](matrix-output.txt) records the exit and parity misses. [SHA256SUMS](SHA256SUMS) fingerprints the evidence. The receipts omit prompt bodies, authorization headers, credentials, private config contents and live database rows. Concurrent-session races, reload, and Code Mode were outside this stock CLI matrix; see the [implementer report](../task-1-report.md) for scope and unit coverage.
