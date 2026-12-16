# JSON error recovery on stock OpenCode 2.5.1 for Windows x64

**All four stock-host cases passed (28 checks, zero failures).** With the preview enabled and default hook settings, the next model request for `qa_json_result` contained exactly the fixture text plus the V1 reminder once. Disabling the hook or leaving the preview off preserved the fixture text byte-for-byte.

## What was tested and observed

The host loaded the unchanged preview package manifest through its `./server` export and ran `run --standalone --format json --agent build` against a synthetic loopback Responses provider. The only diagnostic tool, `qa_json`, returned a completed text result, structured output and metadata. The diagnostic `execute.after` hook only recorded the result and its call ID. It saw the final text and the original `{ "parsed": false, "format": "json" }` output and `{ "diagnostic": "qa-json", "retryable": true }` metadata in each case.

| Preview | Hook | Next model output for `qa_json_result` | `debug agents --standalone` | Receipt |
| --- | --- | --- | --- | --- |
| `true` | Default | 443 bytes: fixture + exact V1 reminder, marker count 1 | Sisyphus configured with `openai/gpt-4-fake`; native `build` available | [enabled.json](enabled.json) |
| `true` | Disabled via `disabled_hooks` | 46 bytes: exact fixture, marker count 0 | Same Sisyphus and `build` | [disabled.json](disabled.json) |
| Absent | Default | 46 bytes: exact fixture, marker count 0 | Sisyphus absent; native `build` available | [absent.json](absent.json) |
| `false` | Default | 46 bytes: exact fixture, marker count 0 | Sisyphus absent; native `build` available | [explicit-false.json](explicit-false.json) |

Each run exited 0 with empty stderr, emitted a completed `tool_use` for the known ID, and reached `QA_JSON_RECOVERY_SETTLED`. The provider returned the function call once and recorded exactly one `function_call_output` with the same ID in the next tool-bearing request. The receipts distinguish the host's separate no-tools auxiliary request.

The runner compares the whole UTF-8 string, including its trailing newline, with the V1 source constant and the existing packaged OmO `5.1.121` / OpenCode `1.19.3` enabled and disabled receipts (`1.19.3-before-1797403024655.json` and `1.19.3-disabled-1797403031352.json` in the roster worktree's `hooks-guard/`). Those receipts are hashed in [artifacts.json](artifacts.json); V1 was not rerun. Task 1's [review regressions](../task-1-review-green.txt) (66 passed, zero failed) cover the case-insensitive exclusion list, marker suppression across text parts, a second invocation on an already-recovered result, nonmatching/failed results, and reference preservation for metadata, structured output and file parts. These checks cover the requested completed tool-result surface; malformed function-call arguments on the provider wire were not exercised.

## Build and artifact identity

The production entry was bundled using Bun `1.4.5` and the index command in [build.txt](build.txt). A bare bundle initially needed the runtime skill Markdown to load (`ENOENT` for `dist/skills/frontend/SKILL.md`). The sandbox stages the existing generated `SKILL.md` files from the reviewed integration worktree and copies Zod `4.6.7` from the matching pinned dependency tree. No full build was needed. The original manifest bytes, copied bundle, and dependencies were fingerprinted in [artifacts.json](artifacts.json).

| Input | SHA-256 |
| --- | --- |
| Stock `opencode.exe`, confirmed `opencode v2.5.1` | `d0861603553b7c5d247c7ade3b012cfada9214fd3d12b48dc43c64299e33b049` |
| `packages/omo-opencode/src/index.ts` | `77d6b81fa31c7f36646c8f2916864abcdee9f3ec6542104365dadd626d59bdbd` |
| `packages/omo-opencode/src/opencode-v2/json-error-recovery.ts` | `5d050839c829b0bdb15f4f04ab0606836a16d58a78f208cc34580050b2afe79b` |
| `dist/index.js` | `c46b200b035a0df89f4819d1444e1a427fe39c97ef6650990c4235327f2c6db9` |

## Isolation, cleanup and replay

- Every final case used its own HOME, USERPROFILE, APPDATA, LOCALAPPDATA, XDG data/config/cache/state, temp and package caches. The project was under the sandbox home so OmO's ancestor config walk stopped there. The fixture confirmed that HOME, USERPROFILE and `os.homedir()` matched this home. Each host independently reported `<sandbox>\db\opencode.db` from `debug paths db`.
- Read-only `SELECT count(*)` checks stayed at live `session=1`, `session_v2=222`. All six monitored live config entries had identical before/after digests or stayed absent in the recorded matrix. The synthetic project canary, staged package and both sandbox configs were unchanged. No agents directory was generated. All owned sandboxes were removed. During driver setup, one preliminary before/after check saw a transient live `cli.json` digest mismatch; it was not counted as a pass. All final cases include fresh isolation snapshots and matched before/after.
- [Before](source-before.json) and [after](source-after.json) are identical. They include the full `git status --porcelain=v1 --untracked-files=all -z` fingerprint and entry count, index and tracked diff hashes, and byte hashes for all 30 changed or new source/manifest paths. The existing untracked `graphify-out/` inventory is included in the status digest but omitted from the per-file listing. No source, tests or manifests were edited.
- The receipts contain synthetic tool data, selected startup diagnostics, sanitized CLI output and hashes. Request bodies beyond the synthetic tool result, authorization headers, credentials, private config contents and live DB rows were omitted.

```powershell
bun build packages/omo-opencode/src/index.ts --outdir dist --target bun --format esm --external zod
node .omo/evidence/20261216-opencode-v2-json-recovery/host-qa/verify-json-recovery.mjs
```

The pinned Windows host, integration dependencies and generated skill files, and existing V1 receipts must be present at the paths resolved by the driver. See [SHA256SUMS](SHA256SUMS) for evidence file checksums.
