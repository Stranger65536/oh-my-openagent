# Lane 4: bounded glob/grep compatibility on OpenCode 2.5.1

Implemented and left uncommitted on `0614f9cc09` in `opencode-v2-next-search`. Stock Windows OpenCode 2.5.1 passed the bounded compatibility matrix and retained native authorization. Both independent review findings were fixed and verified against the previous and revised bundles. Full TOOL-01 parity is still open.

## Changed paths

- `packages/omo-opencode/src/opencode-v2/search-compatibility.ts`: updates the registered native `glob` and `grep` through the public Promise `tool.transform`. Each call passes the original context and caller's search pattern/path/include to the captured executor exactly once. The wrapper performs no I/O against the target and makes no independent authorization decision.
- `packages/omo-opencode/src/opencode-v2/server-entry.ts`: registers and disposes the transform within the existing `experimentalV2` and validated-config lifecycle. `disabled_hooks: ["search-compatibility"]` leaves both stock tools untouched; `disabled_tools` leaves the named stock tool untouched. Unsupported versions and workspace contexts retain stock tools.
- `packages/omo-opencode/src/tools/glob/result-formatter.ts`: accepts path-only entries so both adapters use the same V1 formatter. V2 grep reuses the existing V1 grep and count formatters without changing them.
- `packages/omo-opencode/src/opencode-v2/search-compatibility.test.ts`, `register-agents.test.ts`, `tool-hook-test-host.ts`, `write-existing-file-guard.test.ts`: public-transform fixture and tests for formatting, bounds, permission errors, unchanged invocation context, cancellation, setup gates, replay, and disposal. The existing write-hook fixture now supplies the documented `app.version`.

## RED and GREEN

| Check | Result |
| --- | --- |
| [Initial RED](red.txt): `bun test packages/omo-opencode/src/opencode-v2/search-compatibility.test.ts packages/omo-opencode/src/opencode-v2/register-agents.test.ts` | Enabled and per-tool opt-out cases failed because the native executors were untouched; wrapper-specific tests could not import the missing wrapper. |
| [Byte-budget RED](red-byte-limit.txt): `bun test packages/omo-opencode/src/opencode-v2/search-compatibility.test.ts` | One failure: the wrapper formatted two previews when stock showed only one. |
| [Focused GREEN](green.txt): same two files as the initial RED | 41 passed, 0 failed. |
| `bun test packages/omo-opencode/src/opencode-v2` | 100 passed, 0 failed. |
| [V2 and V1 search suites](v2-suite.txt): `bun test packages/omo-opencode/src/opencode-v2 packages/omo-opencode/src/tools/glob packages/omo-opencode/src/tools/grep` | 133 passed, 0 failed. |
| [Adapter typecheck](adapter-typecheck.txt): `bun check --no-script --all -p packages/omo-opencode/tsconfig.json` | 2,384 files, no type errors. |
| `git diff --check`, plus per-file `--no-index --check` for new adapter files | No whitespace errors. |

Checks used Bun `1.4.5` (`a7733435c`) on Windows. The full monorepo suite was outside this lane's verification. `graphify update .` completed after detaching and rebuilt 163,914 nodes and 447,631 edges. The generated, untracked `graphify-out/` is separate from the patch.

## Real stock CLI

[Stock run summary](stock-cli.txt) and [receipt](2.5.1-1797417651775.json): 26 allowed cases, 0 calls under whole-tool deny, 6 calls under scoped deny (2 allowed controls, 4 denials), and 2 native-control calls apiece with preview off, the hook disabled, and invalid config. Each tool call produced exactly one result in the next model request. The loopback proxy recorded zero refused connections; there was no OS-level egress capture. The staging observer recorded stock `app.version` and both registrations before and after the production server setup.

- Glob offered `pattern` and optional `path`/`hidden`. It returned the legacy header and blank line, absolute paths, hidden files by default, none for the dotfile with `hidden: false`, and 100 paths plus the V1 notice for a 103-file fixture. The paired sample returned `newer.txt` before `alpha.txt` in this run; the fake-host ordering test deliberately retained native order rather than relying on coincidental mtime order.
- Grep offered `pattern` and optional `path`, `include`, `output_mode`, and `head_limit`. Default/files mode deduplicated paths, content trimmed lines and used the V1 numbering, and count grouped matching lines per file. One line with two occurrences counted once. Relative, absolute, omitted, and single-file searches worked in the oracle. Unfiltered grep omitted `.hidden.txt` in the fixture; an explicit include retained it.
- `head_limit` applies to lines in content mode and to unique files in the other two modes. Content/files limits emit the V1 notice; count emits a notice for native or byte truncation, but not for `head_limit` alone. The 121-line dense fixture reported 100 matching lines and a partial-results notice. The long-line fixture retained the needle and did not recover stock's omitted tail. The 60-line byte-budget fixture displayed 27 whole previews in 49,466 UTF-8 bytes.
- No hits returned the V1 strings. Missing grep root returned `No matches found`; invalid regex returned ordinary `Error: rg: regex parse error` text; missing glob root returned `Error: ENOENT: Search path does not exist: missing`.
- Two pattern-denied calls and two external-directory-denied calls returned native `permission.rejected` envelopes with empty content and no fixture data. Denied internal and external access-time canaries stayed at `2000-01-01`; permitted internal controls advanced. Fixture hashes matched before/after. Stock owns these checks, including its choice of search-pattern and directory rules rather than `read` rules on individual hits.
- The sandbox isolated HOME, AppData, XDG paths, temp, config, package cache, and each DB. Each stock run reported its sandbox DB and wrote one sandbox session. Read-only live session counts stayed at `session=1`, `session_v2=242`; both live config digests matched. The driver removed its sandboxes. Receipts exclude live config values, credentials, authorization headers, and raw prompt or server-log dumps.

Replay from this worktree using the pinned Windows host/ripgrep from the prior TOOL-01 run, with generated skills from the sibling stock-preview integration worktree:

```powershell
$qa = '.omo/evidence/20261216-opencode-v2-next-search'
bun build packages/omo-opencode/src/index.ts --outfile "$qa/preview/server.js" --target bun --format esm --external zod
node "$qa/verify-tool-search.mjs" 2.5.1
```

The runner checks the host and ripgrep pins. [SHA256SUMS](SHA256SUMS) binds the bundle, driver, receipt and test captures.

## Independent review follow-up

`packages/omo-opencode/src/opencode-v2/search-compatibility.ts` now applies the hidden-path filter when the original `include` is omitted, empty or a leading-`!` exclusion. A positive include still exposes matching hidden files. The same source file limits the final formatted grep output to whole UTF-8 rows, reserving room for the notice. The default cap is 51,200 bytes; when the stock result contains its truncation footer, the wrapper also uses the size of that stock response as a conservative upper bound. `search-compatibility.test.ts` covers unchanged filter forwarding, both hidden-file cases, and both summary modes at the default and smaller limits.

| Check | Result |
| --- | --- |
| [Review RED](review-red.txt): `bun test packages/omo-opencode/src/opencode-v2/search-compatibility.test.ts` | Five expected failures: `!*.md` returned the hidden file, and both modes overflowed both byte budgets. |
| [Focused GREEN](review-green.txt): search compatibility and roster/registration tests | 47 passed, 0 failed. |
| [V2 and V1 search suites](review-suite.txt) | 139 passed, 0 failed. |
| [Adapter typecheck](review-typecheck.txt), `git diff --check`, and per-file `--no-index --check` for new adapter files | No type or whitespace errors. |

The expanded [stock RED](2.5.1-1797418325851.json) ran the original bundle and showed that both findings occurred with real native results. The [stock GREEN](2.5.1-1797418426186.json) ran the revised bundle: 29 allowed cases, 6 scoped cases including 4 denials, 6 native-control calls, and zero failures. `!*.md` returned 2 visible matches instead of 3 including the dotfile. With 100 long multibyte paths, files mode dropped from 64,872 to 50,614 bytes (78 whole rows) and count mode from 65,774 to 50,661 bytes (77 whole rows). Both outputs carried the truncation notice and reported counts for the displayed rows. The same byte budget trimmed content without changing its 27-preview result. Live session counts were unchanged in each replay (RED `1/243`, GREEN `1/244`), live config digests matched, and both sandboxes were removed.

```powershell
$qa = '.omo/evidence/20261216-opencode-v2-next-search'
bun build packages/omo-opencode/src/index.ts --outfile "$qa/preview/review-server.js" --target bun --format esm --external zod
node "$qa/verify-tool-search.mjs" 2.5.1 preview/review-server.js
```

The incremental graph refresh completed (`163,913` nodes, `447,591` edges); `graphify-out/` remains generated and untracked.

## Residual gaps

- Stock caps glob at the first 100 paths and grep at the first 100 matching lines, before `head_limit`, deduplication or counting. A dense file or hidden hits can exhaust grep's cap before a later visible file appears. The wrapper has no pagination, per-file count query or raw preview recovery. It warns on native truncation even in count mode; stock's one metadata bit also covers its own byte rendering, so warnings can be conservative in files/count modes. Content mode recognizes the pinned host's truncation footer to retain only stock-rendered previews. When that footer is present, the wrapper may trim summaries below the configured stock limit because it can observe only the rendered byte size, not the original setting. V1's scan timeout, depth, file-size, output and per-file match bounds are not reproduced.
- Glob retains stock traversal and order, with no post-search `stat` or symlink following added. Stock has no mtime in returned entries and may choose different members at the cap. Grep preserves the order of the captured first match per file, not V1's separate ripgrep files/count traversal. Hidden grep filtering is lexical and occurs after execution; it matches the local oracle, not every include/ignore, path alias, or hidden-directory case.
- The missing glob directory error retains ENOENT semantics without recreating the V1 subprocess-specific `uv_spawn` text. Unknown native failures and typed authorization errors propagate. Native permission options and execution context are preserved, but permission prompting/feedback was not exercised live.
- Cancellation test aborts during the fake native execution and proves the same signal/context is forwarded and late results are discarded. Stock's Promise bridge owns interruption and subprocess lifetime; kill timing and V1 cancellation equivalence were not measured live. Qualification is for direct search on local Windows stock 2.5.1. Cross-platform runs and competing third-party transforms were outside this lane.
