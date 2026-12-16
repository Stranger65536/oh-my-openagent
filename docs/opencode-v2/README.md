# OpenCode 2.5.1 stock preview — intermediate progress

This branch records intermediate progress toward full OpenCode V2 parity for the OpenCode edition of Oh My OpenAgent. It targets unmodified OpenCode 2.5.1 while retaining the existing V1 package behavior.

## Current status

The V2 work remains an opt-in preview behind `experimentalV2: true`. Existing V1 behavior and defaults remain in place; full V1 parity is not yet reached and this branch is not a release qualification.

Implemented and reviewed in this branch:

- Preview roster and config/model policy, including `doctor` preview updates and V1 regression controls.
- JSON error recovery for completed ordinary-text tool results, with V1 exclusions, exact reminder, idempotency, validator gating, `disabled_hooks` support, cleanup, and isolated stock 2.5.1 host QA.
- Write-existing-file guard for native `read`/`write`: unread-overwrite denial, one-use same-session Read grants, fresh files, `.omo` exemption, disabled/preview-off controls and native edit policy enforcement. Explicit `overwrite` parity is host-blocked because stock 2.5.1 drops the undeclared flag before `execute.before`; the guard safely denies and preserves bytes. The guard is a preflight outside the native mutation lock.
- Headless OmO `run` V2 path using public HTTP: owned startup and authenticated attach, session create/resume, prompt admission, paginated transcript reconciliation, JSON result/exit status, startup/interrupt handling, port retry and V1 fallback. Stock interruption is session-wide, and full child/todo/streaming parity remains open.

Verified evidence is summarized in [parity-matrix.md](parity-matrix.md) and the snapshots under [evidence/](evidence/).

## Remaining gaps

Major required parity rows remain pending or host-blocked, including:

- OmO delegation (`task`, background output/cancel) and durable child lifecycle.
- Explicit OmO `skill` tool, native skill/command precedence and collision-safe publication.
- Final MCP policy veto, skill-owned MCPs and broader MCP/browser integration.
- Remaining hooks, fallbacks, compaction/continuation, durable plans, goals, teams, monitor and cutover.
- Full OmO TUI behavior (live jobs/goals, child navigation, bounded context for `/btw`).
- Release qualification: full package gate, independent Windows runner, Linux/macOS packaging and rollback, and published fork distribution.

See [parity-matrix.md](parity-matrix.md) for the current evidence map and exact blockers.

## Documentation layout

- [planning/](planning/): sanitized implementation plans.
- [specs/](specs/): sanitized parity design spec.
- [parity-matrix.md](parity-matrix.md): current required-behavior evidence map.
- [evidence/](evidence/): sanitized Markdown snapshots gathered from the task worktrees, grouped by source worktree.

These snapshots are documentation only. Local usernames, absolute home/worktree paths, email addresses and session-like identifiers were replaced with placeholders (for example `<home>`, `<worktrees>`, `<session-id>`). Raw receipts, scripts, credentials and live configuration/session data are not committed here; links in historical reports to unretained receipt files are retained as historical references.

## Key source locations

- `packages/omo-opencode/src/opencode-v2/` — V2 preview entry, roster, JSON recovery, write guard and TUI entry.
- `packages/omo-opencode/src/cli/run/` — headless `run` CLI with V1 and V2 paths.
- `packages/omo-opencode/src/cli/doctor/` — preview-aware diagnostics.
- `packages/omo-opencode/src/hooks/json-error-recovery/` — shared V1 JSON recovery constants and hook.
- `packages/omo-opencode/src/hooks/write-existing-file-guard/` — V1 overwrite-guard reference.
