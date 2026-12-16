# Public OpenCode 2.5.1 dependencies for OmO V2

Source pin: `d98c6c183c72d0f9aa66108721b2a27c04936df2`. The public CLI and plugin package versions queried during this run were both `2.5.1`. This is a local proposal based on the probes, not an upstream change or a compatibility claim for other versions.

## Linked child completion and explicit stop (`issue-.11`)

The public linked-session route reported a synchronous child result through both the OmO-shaped tool return and a persisted parent notice. The two appeared in the same parent execution; counting executions alone would miss the duplicate. `session.interrupt` stopped the selected child but independently persisted a cancelled notice. The tested asynchronous route reported each child once while leaving an active parent turn uninterrupted. See [the re-reviewed receipt](host-contract-review/phase6-report.md).

The pinned [stock `subagent` tool](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/tool/plugin/subagent.ts) only starts background work and returns the session ID. It cannot replace `task`'s synchronous result contract.

The [stock Code Mode probe](../20261215-opencode-v2-codemode/README.md) proved four overlapping `agent()` calls with one result per child and quiet cleanup when the parent was interrupted. This provides a stock-host synchronous workflow via `execute`. It does not establish exact-execution cancellation of one sibling or reusable handles across separate tool calls.

The smallest supported change is a durable per-admission parent-report policy, with current behavior as the default and an explicit silent option, and a quiet stop operation bound to the expected active execution/admission. Silencing must suppress the notice and any corresponding wake without removing the link or changing permissions. Store the policy with the admission so idempotent replay and managed-service recovery preserve it. A stop racing with completion must not rewrite a notice already delivered or stop a newer execution. Before returning capacity, OmO still needs an observed terminal state. Existing managed-service recovery reuses admission IDs but can retry an in-flight provider request; the probe did not establish recovery under standalone or foreground topology.

**Acceptance:** the existing sync and cancel probe rows pass; asynchronous busy/idle and linked permissions still pass; duplicate IDs retain the original policy; the policy survives managed restart. No private Job service or direct DB access in the adapter.

## Command precedence (`issue-.12`)

The host did not load `.claude/commands` in the Windows fixture. Native project/global definitions retained precedence over the probe plugin, but two equal-name plugin contributors replaced each other according to registration order. The pinned [command registry](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/command.ts) implements `add` as a map set. Listing before registration cannot protect against a later plugin. The command probe reproduced both orders and reload.

**Acceptance:** offer a publicly documented default/lowest-priority registration or an equivalent that never replaces an explicit native or regular plugin command, regardless of load order. Verify two plugin orders, native project/global settings, runtime reload and one literal inert argument delivery. Native OmO/host names should not change to conceal conflicts.

## MCP veto and native disables (`issue-.13`)

The live 16-case probe preserved native enabled/disabled rows for missing-only defaults, and a V2 transform could remove either row. A later companion transform restored an expressly vetoed row, however, and a companion replacement could displace native `disabled:true`. Separate host `mcp.use` and `tool.use` denials were independently observed to prevent initialization or invocation. This does not show that an OmO registry removal is a final policy denial.

**Acceptance:** keep missing-only defaults, user-owned URLs/credentials and reload disposal, and support a public, effective location-scoped disable that a later ordinary contribution cannot undo. Re-run the ordering matrix and check loopback wire traffic, not just catalogue status. Do not rewrite user config or use global bridge state.

## Skill defaults across rebuilds (`issue-.14`)

The setup transform runs before configured native skills, so its editor and public list cannot detect initial collisions. Deferring the transform with either `plugin.updated` or a gated `skill.updated` made both exact- and mixed-case native names win at cold start. Replacing a later companion while OmO stayed active replayed its retained transform before native discovery, publishing duplicates. An option-only change did not emit `plugin.updated`; a changed companion ID did emit it, after duplicates were already visible. The alternative experiment left no production changes.

**Acceptance:** an atomic default insertion must yield to normalized-name or ID collisions, or a public final editor must run consistently after explicit skills on every replay. Verify cold registration, exact and mixed-case native collisions, native addition under a registered preview, both companion reload patterns, and one native invocation without duplicate rows. A readiness event alone does not fix ordering on replay.

## Continuation review

- [Delegation public contract review](delegation-stock-contract-review.md): experimental job cancellation is an ordinary cancel without quiet/attempt parameters. Code Mode workers are reusable only inside their originating `execute` call. Neither changes the disposition of `.11`.
- The pinned [CommandEditor](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/plugin/src/promise/command.ts#L13-L26) exposes `add`, `transform` and `reload`, with no default priority option. The [SkillEditor](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/plugin/src/promise/skill.ts#L6-L17) exposes ordinary ID-based mutation, with no atomic lowest-priority insertion by name. No different public operation was found to retire the prior command and catalog negatives.
- The pinned [MCPEditor](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/plugin/src/promise/mcp.ts#L6-L17) exposes registry mutation and reload. The [permission evaluation hook](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/plugin/src/promise/permission.ts#L8-L31) requires a session ID. These interfaces did not identify a different supported OmO-owned final veto for cold startup without a session. The prior loopback receipt stays the evidence for `.13`.
- Explicit OmO `skill` is a separate blocker. The authorization pass found that current discovery needs effective names, scope and the agent restriction from file content before matching. Native `skill.list()` is location-wide and includes content. A permission-first source boundary remains necessary. `opencode-v2-stock-skill-tool/.omo/evidence/20261215-opencode-v2-stock-skill-authorization/report.md` records the source findings, the synthetic boundary checks and the valid stock native positive and negative controls.
