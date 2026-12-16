# Lane 10: OpenCode V2 write-existing-file guard

Implemented in the `opencode-v2-write-guard` worktree, on the supplied preview and JSON recovery overlay. Lane `issue-.20.1` is implementation-verified with a disk-backed mock host. Live stock QA is pending review. All source changes are uncommitted.

## Changed paths

- `packages/omo-opencode/src/opencode-v2/write-existing-file-guard.ts`: registers public Promise `execute.before` and `execute.after` hooks for native `write` and `read`. Reads grant one overwrite per canonical path and session after completing successfully. Admission consumes the writer's grant when required, and invalidates other sessions' grants and pending Read observations for that path. The `.omo` exception checks the full canonical path after session-root containment. Both exceptions continue through the native executor and its permissions.
- `packages/omo-opencode/src/opencode-v2/server-entry.ts`: uses the same validated config for both preview hooks and disposes hooks and agent registrations on shutdown or partial setup failure.
- `packages/omo-opencode/src/opencode-v2/write-existing-file-guard.test.ts`, `register-agents.test.ts`, and `tool-hook-test-host.ts`: cover bytes, alias resolution, grants, errors, configuration, and cleanup using real temporary files and a typed stand-in for the public hook lifecycle. Existing roster and JSON recovery assertions still run.

## Verification

The baseline preview and V1 guard run passed 82 tests. RED was captured after adding behavior and lifecycle tests, before changing production code. The unread existing-file test received a resolved promise instead of `File already exists. Use edit tool instead.`. Another decisive control was `overwrite: true` reaching the strict schema stand-in and returning `Native schema rejected input`. The partial-registration setup also resolved instead of rejecting.

| Command | Outcome | Capture |
| --- | --- | --- |
| `bun test packages/omo-opencode/src/opencode-v2/write-existing-file-guard.test.ts packages/omo-opencode/src/opencode-v2/register-agents.test.ts` | RED: 20 pass, 15 fail, exit 1. Initial GREEN: 35 pass, 0 fail. | [RED](red.txt), [initial GREEN](green.txt) |
| `bun test packages/omo-opencode/src/opencode-v2/write-existing-file-guard.test.ts` | Initial implementation: 18 pass, 0 fail. | [green-focused.txt](green-focused.txt) |
| `bun test packages/omo-opencode/src/opencode-v2 packages/omo-opencode/src/hooks/write-existing-file-guard packages/omo-opencode/src/index.export-shape.test.ts` | Initial implementation: 103 pass, 0 fail, seven files. | [green-regressions.txt](green-regressions.txt) |
| `bun check --no-script --all -p packages/omo-opencode/tsconfig.json` | No type errors in 2,378 files. | [typecheck.txt](typecheck.txt) |
| `git diff --check` | Exit 0; pre-existing `bun.lock` line-ending notice. Also checked all four untracked lane source/test files with `git diff --check --no-index -- /dev/null <path>`; no whitespace diagnostics. | [diff-check.txt](diff-check.txt) |

The byte test compares the full BOM, CRLF and Unicode buffer after rejection. The permission tests inject errors from the native-executor stand-in and verify the error survives a grant or explicit bypass. This covers the guard's own routing and byte behavior; the stand-in does not qualify stock permission prompts, serialized tool results, filesystem mutation, or reload. No host process, real OpenCode database, provider, or credentials were used by the lane tests.

The local AST graph refresh completed and regenerated `graphify-out/`. It reported a missing SQL parser and a partial extraction of the pre-existing team-runtime `status.ts`; these are graph coverage warnings. The generated graph is outside the lane patch.

## Independent review follow-up

`write-existing-file-guard.ts` and `write-existing-file-guard.test.ts` changed. Before the fixes, the focused suite failed both new tests: the stale Write resolved, and the unread plan under a session rooted in `.omo/plans` was rejected with `File already exists. Use edit tool instead.` ([RED, 18 pass and 2 fail](review-red.txt)).

The race test uses a deferred Read result and the native Write stand-in. Session B reads the old bytes and pauses before completion. Session A passes the Write guard, B's Read completes, then A commits. B's next Write is blocked; A's bytes are intact, and B can overwrite after a fresh Read. The `.omo` regression verifies a real file under the nested session root can be overwritten without a Read. The existing symlink control still blocks an `.omo` alias whose canonical target is outside `.omo`.

| Command | Outcome | Capture |
| --- | --- | --- |
| `bun test packages/omo-opencode/src/opencode-v2/write-existing-file-guard.test.ts` | 20 pass, 0 fail. | [review-green-focused.txt](review-green-focused.txt) |
| `bun test packages/omo-opencode/src/opencode-v2 packages/omo-opencode/src/hooks/write-existing-file-guard packages/omo-opencode/src/index.export-shape.test.ts` | 105 pass, 0 fail, seven files. | [review-green-regressions.txt](review-green-regressions.txt) |
| `bun check --no-script --all -p packages/omo-opencode/tsconfig.json` | No type errors in 2,378 files. | [review-typecheck.txt](review-typecheck.txt) |
| `git diff --check` | Exit 0 with the pre-existing `bun.lock` line-ending notice. Both untracked follow-up files also passed `git diff --check --no-index` against an empty file and `bun fmt --no-script --check`. | [review-diff-check.txt](review-diff-check.txt) |

The incremental AST graph refresh completed. Live stock QA was not run during this follow-up.

## Parity limits and next QA stage

- V1 records a grant before native Read. This port requires a completed stock text/media Read, with the requested local path resolving to the same file version before and after. Tests assert that a denied Read, a changed file during Read, and a recovered alternate target grant nothing. Stock's decoded output does not identify its actual resolved target, so successful fallback Reads need a separate Read of the resolved file before overwrite.
- Like V1, the Write check is a preflight outside the native mutation lock. It serializes consumption of an existing grant within the plugin, but cannot atomically guarantee that a previously missing path stays missing, or prevent changes by another process between the hook and native commit. Invalidation covers grants and Reads already pending at Write admission; it does not fence a new Read that starts after admission. Changes after a Read by `edit`, shell, undo, or external processes do not invalidate the path grant. A later plugin that rewrites a native call after this hook also falls outside the preflight guarantee.
- This is a local project-directory guard for stock `path` calls. Paths outside the canonical directory, machine-qualified and virtual paths, non-local workspaces, and paths the host process cannot resolve are left to stock. Tests cover external paths and a non-local workspace. V1 argument aliases are left to stock schema validation. Unusual Code Mode working directories and tool replacements sharing the names `read` or `write` were not qualified.
- No V1 `session.deleted` event listener was added under the tool-hooks-only constraint. Grants are session-keyed, bounded, and discarded with plugin cleanup. Abandoned Read observations that never receive an after event are bounded and cannot grant an overwrite.
- Remaining live QA: use an isolated, pinned 2.5.1 loopback run, following the prior `hooks-guard` probe. Verify the actual production registrations for unread deny and unchanged bytes, successful Read and one Write, fresh creation, schema stripping, native deny with both a grant and bypass, and disable/cleanup controls. The before-handoff evidence here is unit-level only; the prior live receipts exercised a disposable probe.

SHA-256:

```text
267e5cd5128e8333f4bd603ca4de3a91c908aee2fa962a1b2b9b45257d8decc2  red.txt
31acfe53f99da7c7484c2fd1cc318e266f0589ff9935357fc88517c560e55600  green.txt
6050435794e05ad812a12f3ecca5d3bb8071652e8502f87fd1ec841c95a286f4  green-focused.txt
a21b164603dfb15f774279ef3a14073e09923fd7db6f61951fbf46f99be49b54  green-regressions.txt
b36d866a8bf131749131d79b1ea8b3ad6ac7e4d461584afb3d0115a3c2b35bbc  typecheck.txt
265b06a6736a0670a1a072c0f0c759ffc8faef58744b7e332582e1a14a28c07d  diff-check.txt
1f782521e3cb732e100eba07aed2a24196afafbea55c439c31175e638f33c444  review-red.txt
7ea83394839a8de98afc78b43f01560a917521e8e4669db449e4fefe20255a99  review-green-focused.txt
f889c2ec8021570909edf730ae6e00b17dd7011e2d8a2d78980c01eee8a30c48  review-green-regressions.txt
2284707f42271df973712ed961bd5c5157e0951aa1222894ad2b43205b049242  review-typecheck.txt
265b06a6736a0670a1a072c0f0c759ffc8faef58744b7e332582e1a14a28c07d  review-diff-check.txt
```
