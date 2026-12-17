# OpenCode 2.5.1 stock preview — intermediate progress

This branch records intermediate progress toward full OpenCode V2 parity for the OpenCode edition of Oh My OpenAgent. It targets unmodified OpenCode 2.5.1 while retaining the existing V1 package behavior.

## Current status

The V2 work remains an opt-in preview behind `experimentalV2: true`. Existing V1 behavior and defaults remain in place; full V1 parity is not yet reached and this branch is not a release qualification.

Implemented and reviewed in this branch:

- Preview roster and config/model policy, including `doctor` preview updates and V1 regression controls.
- JSON error recovery for completed ordinary-text tool results, with V1 exclusions, exact reminder, idempotency, validator gating, `disabled_hooks` support, cleanup, and isolated stock 2.5.1 host QA.
- Write-existing-file guard for native `read`/`write`: unread-overwrite denial, one-use same-session Read grants, fresh files, `.omo` exemption, disabled/preview-off controls and native edit policy enforcement. Explicit `overwrite` parity is host-blocked because stock 2.5.1 drops the undeclared flag before `execute.before`; the guard safely denies and preserves bytes. The guard is a preflight outside the native mutation lock.
- Public keyword/request hooks (HOK-01 preview) using stock `session.hook("prompt")`/`session.hook("context")`: V1 ultrawork/Team Mode guidance, intact stored text, restart-active metadata, origin agent/model eligibility, skill-attachment and rewritten-human handling, config/hook opt-outs and cleanup. Stock 2.5.1 QA passed 14 checks across six profiles; full compaction/stop/child/provider policy remains open.
- Bounded search compatibility (`TOOL-01` preview) using public `tool.transform` around native `glob`/`grep`: V1 schemas, output modes, `head_limit`, hidden defaults, formatting, UTF-8 row budgets and error mapping while preserving native authorization. Stock 2.5.1 QA passed 38 tool calls including four native denials; results beyond the native 100-item cap, exact ordering and live cancellation remain open.
- Additive V2 TUI preview: opt-in sidebar/status/panel contributions, F7 and `/omo-panel`, session-scoped execution toasts, unlinked `/omo-side`/`/omo-side-back` conversations with refreshed parent policy and selection checks, live goal-mirror/native-job overview lines, non-local workspace gating, cleanup, and preserved preview notice/native picker/`/btw`/headless mode. Full bounded `/btw` context, attachments/drafts, retention and live OmO job state remain open.
- Batch 1 public-API preview slices: goal tools, task-system CRUD tools and monitor tools registered through the public tool transform with config gates, plus the Prometheus markdown-only planner guard and rules/README read-context injection with stock 2.5.1 QA. Native todo sync, monitor active-turn deferral, goal continuation/teams, fallback/continuation and native skill/command collision gates remain open.
- Batch 2 public-API preview slices: goal idle continuation with literal stop handling, compaction todo summary guidance plus one-shot auto-continuation permit, edit-error/webfetch-redirect/question-label guards, session manager tools over active-context APIs, and same-provider model fallback (reactive retry resolution and proactive unavailable-primary selection). Session todo/transcript/pre-compaction history, cross-provider fallback, stored todo restoration, native goal/stop commands and full V1 fallback parity remain open.
- Batch 3 public-API preview slices: native todo reporting in session tools and todo idle continuation over active-context `todowrite` with staged-revert visibility and stored stop guards, think-mode keyword variant policy, team query/task tools with V1 participant gating, plan-format and notepad write guards with physical containment and decoy-field checks, and message-history validation/sanitization with child-session diagnosis-only handling. Pre-compaction todo/transcript visibility, V1 provider-effort compatibility, team lifecycle/messaging tools, team status background concurrency counts and exact V1 interrupted-tool settlement remain host-limited or deferred.
- Batch 4 public-API preview slices: native todo tool policy (task-system hides native todo tools, V1 `todowrite` description override), team status/mailbox request injectors, monitor status injector sharing the V2 manager, Anthropic read-image-resizer over public file-part data URLs, and goal staged-revert visibility plus provider-executed standalone message-history preservation. Stock 2.5.1 has no native `todoread`; live config reload is exercised at the `config.updated` boundary; team/monitor injectors adapt V1 synthetic user messages to request-only system/message shapes; live staged-revert at idle is not reachable through stock public APIs (wrapper fixture at `ctx.session` boundary); natural hosted-provider streams and non-Windows hosts remain unverified.
- Batch 5 public-API preview slices: team messaging (`team_send_message`) and shutdown request/approve/reject tools over file mailbox/state (live wake deferred to mailbox injector without a V2 client), goal token/time usage accounting from `session.usage.updated`, opt-in preemptive compaction via public `session.compact`, side-session bounded parent context injection, and model-family guards (Hephaestus non-GPT refusal, Sisyphus GPT-native variants and current-turn redirect via `session.switchAgent`). Host limits: no public V2 prompt client for team live wake; preemptive compaction enqueues at step boundary with manual reason and no V1 degradation monitor/toast; side context uses timestamp boundary and request-only block; server plugin has no TUI toast and prompt-time model reconstruction is bounded.
- Batch 6 public-API preview slices: `look_at` multimodal tool over public session create/prompt/wait/context with deny-all child permissions and abort cleanup; `non-interactive-env` and `bash-file-read-guard` over public tool and shell hooks (host shell path drives prefix syntax and shell env is merged; warnings append to completed/error output because V2 has no `execute.before` message channel); `agent-usage-reminder` with bounded in-process state; full V1 compaction context prompt plus non-destructive agent/model selection guard; context-window token-limit recovery for 400 execution failures and 429/500 retry suppression with one public compaction enqueue and synthetic continuation; and `interactive_bash` plus session tracking when tmux is verified. Shared fixes preserve primary request state across title/generate requests, serialize interactive-bash state with deletion tombstones, arm auto-compaction continuations before async checkpoint restore, and correct banned git command warning names. Host limits: no persisted tool-output truncation or empty-message rewrite (request-time pruning deferred), no V1 compaction degradation monitor/toast, no per-turn look_at prompt overrides (V2 `prompt` has no per-turn agent/model/tools/variant), no V1 subagent abort registry for interactive-bash deletion, and warning visibility requires `execute.after`. Unported V1 registry behavior: `experimental.max_tools` trimming is achievable through the public `tool.transform` but not implemented in this preview.
- Headless OmO `run` V2 path using public HTTP: owned startup and authenticated attach, session create/resume, prompt admission, paginated transcript reconciliation, structured `--json --verbose` progress, background/descendant/todo/continuation completion, interrupt reconciliation, JSON result/exit status, port retry and V1 fallback. Stock interruption is session-wide, public activity reads are not atomic, and config/OAuth/full child-lifetime parity remains open.
- Packaging qualification evidence for the unchanged three-file gate on pinned Bun 1.4.4: 27/27 twice on Ubuntu WSL2 and once in the pinned Windows Nano Server Hyper-V container, with intermittent native Windows 15 s pack-deadline timeouts on the same materialized input. Independent runner, fresh platform payload builds and release qualification remain open.

Verified evidence is summarized in [parity-matrix.md](parity-matrix.md) and the snapshots under [evidence/](evidence/).

## Remaining gaps

Major required parity rows remain pending or host-blocked, including:

- OmO delegation (`task`, background output/cancel) and durable child lifecycle.
- Explicit OmO `skill` tool, native skill/command precedence and collision-safe publication.
- Final MCP policy veto, skill-owned MCPs and broader MCP/browser integration.
- Remaining hooks, fallbacks, keyword lifecycle/stop/compaction, durable plans, goals, teams, monitor and cutover.
- Full OmO TUI behavior (live jobs/goals, bounded context/attachments for `/btw`, retention and cancellation).
- Search behavior beyond native caps/ordering/live cancellation, and headless CLI config/OAuth plus cross-host child completion.
- Release qualification: independent Windows runner, fresh Linux/macOS packaging and rollback, and published fork distribution.

See [parity-matrix.md](parity-matrix.md) for the current evidence map and exact blockers.

## Documentation layout

- [planning/](planning/): sanitized implementation plans.
- [specs/](specs/): sanitized parity design spec.
- [parity-matrix.md](parity-matrix.md): current required-behavior evidence map.
- [evidence/](evidence/): sanitized Markdown snapshots gathered from the task worktrees, grouped by source worktree.

These snapshots are documentation only. Local usernames, absolute home/worktree paths, email addresses and session-like identifiers were replaced with placeholders (for example `<home>`, `<worktrees>`, `<session-id>`). Raw receipts, scripts, credentials and live configuration/session data are not committed here; links in historical reports to unretained receipt files are retained as historical references.

## Key source locations

- `packages/omo-opencode/src/opencode-v2/` — V2 preview entry, roster, JSON recovery, write guard, keyword hooks, search compatibility and TUI preview.
- `packages/omo-opencode/src/cli/run/` — headless `run` CLI with V1 and V2 paths.
- `packages/omo-opencode/src/cli/doctor/` — preview-aware diagnostics.
- `packages/omo-opencode/src/hooks/json-error-recovery/` — shared V1 JSON recovery constants and hook.
- `packages/omo-opencode/src/hooks/write-existing-file-guard/` — V1 overwrite-guard reference.
