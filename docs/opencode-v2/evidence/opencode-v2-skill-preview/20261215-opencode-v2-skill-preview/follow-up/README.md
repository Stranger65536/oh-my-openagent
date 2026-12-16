# OMO-V2-SKILL-PREVIEW: public activation-event follow-up

**Result: blocked.** Both public event gates worked at cold start. Neither preserved native precedence when a later plugin was replaced while the preview stayed active. The retained preview transform replayed before native skill discovery was reconstructed, so the host committed and exposed both rows.

The fixture uses `ctx.event.subscribe`, `ctx.plugin.list`, and a disposable `ctx.skill.transform`. Every replay checks normalized name and exact ID before adding. `config.updated` is recorded for diagnosis but does not register anything. The fixture does not use timers to register, remove duplicates, declare native plugin IDs, or use a private host API. `/api/event` independently captures relevant wire events.

## Exact commands

From the assigned worktree, using Node v24 and the pinned Windows OpenCode 2.5.1 executable:

```powershell
$e = '.omo/evidence/20261215-opencode-v2-skill-preview/follow-up'
$env:QA_LABEL = 'plugin-event'
$env:QA_TRIGGER = 'plugin.updated'
node "$e/drive.mjs" empty exact mixed hot mixed-swap
$env:QA_LABEL = 'either-event'
$env:QA_TRIGGER = 'either'
node "$e/drive.mjs" empty exact mixed hot mixed-swap
```

Use a fresh `QA_LABEL` for a replay. These runs exited 0 because the driver collected the full timeline; the reported duplicate rows are the failed product condition. The earlier `deferred-first/` run isolated the same option-only failure with the exploratory either-event fixture. It was extended to test a strict `plugin.updated` gate and a second companion source; prior receipts were retained.

## Timeline and receipts

The following table was reproduced under both event gates. Directory-only changes came from a real skill file under an explicitly configured native path. Config-only updates rewrote the isolated `opencode.json` watched by the server. No session, provider call, or manual registry refresh was used to advance the experiment.

| Case | Before the edit | After the edit | Receipts |
| --- | --- | --- | --- |
| Empty native path | Cold editor had no matching row; one `omo:eval-integrity` pointed to the existing shipped asset. | No edit in this lane. | `*/empty.json` |
| Exact native collision | Cold editor saw `eval-integrity` and skipped the preview. | Companion option revision `1` → `2`: both `omo:eval-integrity` and `eval-integrity`. | `*/exact.json` |
| Mixed-case native collision | Cold editor saw `Eval-Integrity` and skipped the preview. | Companion option revision `1` → `2`: both `omo:eval-integrity` and `Eval-Integrity`. | `*/mixed.json` |
| New native skill after registration | Cold editor added `omo:eval-integrity`. | Directory watcher replayed with `Eval-Integrity` visible; native was the sole matching row. Later companion option replacement produced both rows. | `*/hot.json` |
| Different companion source and plugin ID | Cold editor saw `Eval-Integrity` and skipped the preview. | Replacing the later companion with a new package path and ID emitted `plugin.updated`; the settled registry still exposed both rows. | `*/mixed-swap.json` |

The option-only traces record `config.updated`, disposal of companion revision 1, setup of revision 2, and preview editor replay with only `opencode` and `report` visible. The preview's setup count remains one. The next `skill.updated` already carries both matching rows in `ctx.skill.list`; `GET /api/skill` independently returns both. The public plugin inventory hash was identical before and after each option-only edit and no second `plugin.updated` appeared on the wire. This fits the public `Plugin.Info` schema (`id`, `source`, `features`, and `state`, with no plugin option values) and the pinned host's activation-batch inventory comparison. Updating options restarted the companion without changing any public inventory row. With a new source and ID, the hash changed and `plugin.updated` did fire, after `skill.updated` had exposed both matching rows. Listening for another event and disposing/re-adding in response would act after the duplicate was already observable.

## Host contract needed

Provide a public skill registration priority that runs after native and user contributions on **every** complete registry rebuild and commits the registry atomically; the preview can then check normalized name and exact ID in that final editor. An equivalent host-owned `addDefault(skill)` is enough if the registry atomically suppresses defaults on normalized-name **or** ID collision, including collisions introduced by later registration or replay. A startup notification alone cannot provide this.

`plugin-event/isolation.json` and `either-event/isolation.json` compare live database session counts (V1 1, V2 182 in both runs) and OpenCode/OmO config hashes before and after. The only config writes were in the isolated sandboxes. The executable, fixture, asset, and baseline bundle hashes were stable within each run. Summaries exclude raw credentials and live session contents. `final-inventory.txt` verifies all 17 seeded source paths byte-for-byte; `git diff --check` exited 0. The delivered delta is local evidence only. Complete location teardown/recreation and TUI behavior were not separately exercised, since the retained-prefix replay already falsifies the required guarantee.
