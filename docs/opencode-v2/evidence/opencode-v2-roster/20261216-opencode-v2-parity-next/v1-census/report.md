# Installed OpenCode V1 tool census

Task A (`issue` umbrella). On both pinned Windows x64 hosts, the default-gate OmO turn offered **17 tools**, and the combined opt-in turn offered **39**. All ten matched profile pairs had identical model-facing names, top-level property keys, and required fields. This is registration evidence for the [101-row inventory](../../../../../opencode-v2-stock-delegation-probe/.omo/evidence/20261215-opencode-v2-baseline-inventory/inventory.md).

## Receipts and inputs

| Windows stock host | Executable SHA-256 | Provider capture |
| --- | --- | --- |
| 1.18.31 | `0242a0dc705af67c90882b456a36b619883c1c786aad8fe071a1bc64e5d1d440` | [Ten profiles](1.18.31-matrix-1797400872995.json) |
| 1.19.3 | `81bb8ddc61554dd8328fd1b69ef2411b54037c32838f8009b1066894696722e3` | [Ten profiles](1.19.3-matrix-1797400873739.json), [default smoke](1.19.3-default-1797400798265.json), [modern GPT control](1.19.3-modern-1797400823479.json) |

- OmO input: clean V1 commit `f2af21a30a6215302e484b5a220f908a3b0e7312`, package `oh-my-opencode@5.1.121`, packed using Bun `1.4.4+38afee6c8` in the [Hashline baseline](../../../../../opencode-v2-stock-hashline/.omo/evidence/20261216-opencode-v2-hashline/report.md). The driver locally re-extracts archive `9e3fea27453629cb6495e18ffb548ab5749d9cc6b81bd1fb83e3075cf19f7d64`, verifies the staged and unpacked `dist/index.js` both match `35ac5740129d6cfa2dbe8ac04761424daf6351a7fc0b0c9cf0c2e5f4d9f76493`, and loads the unpacked V1 entry by file URL with the staged `zod@4.6.7`. Node `24.22.3` drove it with each prewarmed, version-matched OpenCode SDK fixture. No registry or by-name installation was qualified.
- OpenCode QA case A: fresh isolated project, HOME, AppData, XDG directories, temp folders, package caches and database per case. Only a loopback Responses provider was configured. The canned provider returned text; it never issued a tool call. All 23 turns completed, each with one tool-bearing provider request, one isolated session, zero child sessions and zero CLI tool calls. Before each turn, the host's `db path` matched the sandbox database. The sandbox was removed after each run.
- The receipts contain synthetic host and OmO configs with the placeholder key, port and plugin path sanitized. All four built-in MCPs and Claude MCP loading were disabled; provider discovery, auto-updates, sharing, telemetry, LSP downloads and AST-grep provisioning were disabled. A loopback proxy refused other HTTP/CONNECT traffic if used and logged zero refused requests; there was no OS-level egress capture. No request headers, prompt bodies, raw logs, sessions from the live DB or live config contents were retained.
- Read-only live aggregates stayed `session=1`, `session_v2=214` in each receipt. The before/after SHA-256 values also matched: `.config/opencode/opencode.jsonc` `7694294f8f3b2bd465b870b82e77c30407884d815a246fba3ab0a176b8250e1f`, `.omo/omo.jsonc` `40ad1f3a1290d2cf0210e87179a56b509c41ddd23b833a3072f08d4e8b29d931`.

## Exact tool visibility

The matrix held `openai/gpt-4-fake` fixed. On both hosts, the persisted assistant route for the requested `--agent sisyphus` was **`Hephaestus - Deep Agent`**, including all opt-ins. The native and neutral controls both used the configured primary `qa-census`. The `offered` records in each JSON capture all names and each top-level schema: `keys` is the property list, and `required: null` means the property was omitted on the wire.

- **Native control, 10:** `bash`, `edit`, `glob`, `grep`, `read`, `skill`, `task`, `todowrite`, `webfetch`, `write`.
- **OmO default gates, 17:** `background_cancel`, `background_output`, `bash`, `edit`, `interactive_bash`, `look_at`, `read`, `session_info`, `session_list`, `session_read`, `session_search`, `skill`, `skill_mcp`, `task`, `todowrite`, `webfetch`, `write`.
- **OmO neutral control, 19:** default-gate list minus `task`, plus `call_omo_agent`, `glob`, `grep`. `grep` adds `head_limit` and `output_mode` compared with the native control. Both `glob` captures have `path`, `pattern`, with only `pattern` required. The native control's `task` and `skill` schemas differ from the same names offered to Hephaestus.

| Profile switch, one at a time | Total | Exact model-visible change versus the OmO default-gate turn |
| --- | ---: | --- |
| `hashline_edit: true` | 17 | Replaces `edit`'s native `filePath`, `newString`, `oldString`, `replaceAll` with `delete`, `edits`, `filePath`, `rename`. Required changes from `filePath`, `newString`, `oldString` to `edits`, `filePath`. There is no `hashline_edit` tool name. |
| `goal.enabled: true` | 20 | Adds `create_goal`, `get_goal`, `update_goal`. |
| `monitor.enabled: true` | 21 | Adds `monitor_list`, `monitor_output`, `monitor_start`, `monitor_stop`. |
| `experimental.task_system: true` | 20 | Adds `task_create`, `task_get`, `task_list`, `task_update`; removes `todowrite`. |
| `team_mode.enabled: true` | 29 | Adds `team_approve_shutdown`, `team_create`, `team_delete`, `team_list`, `team_reject_shutdown`, `team_send_message`, `team_shutdown_request`, `team_status`, `team_task_create`, `team_task_get`, `team_task_list`, `team_task_update`. Only prerequisites were probed: Git `2.56.1.windows.1` and tmux-compatible psmux `3.4.0`; visualization was off. |
| All five switches | 39 | Same additions, removal and replacement as the individual profiles together; the schema keys and required fields of the opted-in names agree with their individual profiles. |
| `disabled_agents: ["multimodal-looker"]` | 16 | Removes `look_at`. |

Separate 1.19.3 control with `openai/gpt-fake`: both default and Hashline-on offered the same 16 names, replacing GPT-4-style `edit` and `write` with `apply_patch`. The `apply_patch` parameter is `patchText` (required). The control sent no read or patch and says nothing about anchor decoration.

## Tool ledger disposition

| Rows | V1 census evidence and boundary |
| --- | --- |
| `TOOL-01` | Inventory only: neutral `glob` and `grep`; native schema comparison above. Search behavior pending in this lane. |
| `TOOL-02` | Inventory only: `session_list`, `session_info`, `session_read`, `session_search`. |
| `TOOL-03` | `task` schema captured, plus the prior [clean V1 fan-out replay](../../../../../opencode-v2-stock-delegation-probe/.omo/evidence/20261215-opencode-v2-baseline-inventory/runtime-baseline.md) for bounded execution. Full handle and V2 parity remain open. |
| `TOOL-04`–`TOOL-05` | Inventory only here: `task` offered to Hephaestus. Capacity, wake, follow-up reuse and synchronous handback were not exercised. |
| `TOOL-06`–`TOOL-07` | Inventory only here: `background_output`, `background_cancel`. Ownership, filtering and cancellation were not exercised. |
| `TOOL-08` | Inventory only: neutral `call_omo_agent`; absent on the built-in turn. |
| `TOOL-09` | Inventory only: `look_at` offered, then excluded when the associated agent was explicitly disabled. No vision turn. |
| `TOOL-10` | `edit` schema contrast captured plus prior [bounded V1 Hashline executions](../../../../../opencode-v2-stock-hashline/.omo/evidence/20261216-opencode-v2-hashline/report.md) for read anchors, edits and stale denial. This lane did no reads or writes. |
| `TOOL-11`–`TOOL-12` | Inventory only: four task CRUD names and three goal names, each off by default. This lane measured `todowrite` visibility, not denial at dispatch or durable state. |
| `TOOL-13` | Inventory only: `interactive_bash` with tmux-compatible binary present. No shell, pane, or missing-dependency test. |
| `TOOL-14`–`TOOL-16` | Inventory only: 12 Team tools, off by default. No team creation, messages, tasks, shutdown or member sessions. |
| `TOOL-17` | Inventory only: four monitor tools, off by default. No process was started by a tool. |
| `TOOL-18` | Registration only: fixed-model default, independent toggles, combined toggles and controls, including `skill` and `skill_mcp`. `experimental.max_tools`, `disabled_tools`, malformed arguments, dispatch authorization and reload remain untested here. |

## Replay

From the roster worktree, with the sibling Hashline archive/stage and pinned temp-root host/SDK fixtures in place:

```powershell
node .omo/evidence/20261216-opencode-v2-parity-next/v1-census/verify-v1-census.mjs 1.18.31
node .omo/evidence/20261216-opencode-v2-parity-next/v1-census/verify-v1-census.mjs 1.19.3
node .omo/evidence/20261216-opencode-v2-parity-next/v1-census/verify-v1-census.mjs 1.19.3 modern
```

Evidence is scoped to the installed Windows V1 fixture and provider registration. No stock V2 tool execution or functional parity gate was measured here.
