# Stock skill authorization implementation plan

Assignment: `STOCK-SKILL-AUTHORIZATION`, `issue-.6.2`.
Spec: `.superpowers/sdd/2026-12-15-opencode-2-5-1-stock-production/skill-tool-brief.md` and the approved continuation.

## Decision gate

Preserve the seeded V2 roster, leave the preview unshipped unless a production caller can select the same OmO winner, prove the location and agent, and enforce the current host and OmO policies before skill content is read. Inventory where V1 gets identity, rank, agent restriction, and MCP status; distinguish a config key from filename defaults and declared frontmatter names. Inspect the pinned public `tool`, `session`, `skill`, and `permission` declarations and how the stock tool uses them. Verify the 17 seeded paths and existing failed guard digest without changing their contents.

If those inputs are sufficient, extend the owning behavioral test first, using toy dependencies with a content-load callback. Verify the denied case fails on the earlier order, then wire only the authority-safe resolver into the V2 entry behind `experimentalV2: true`. Test exact/canonical/short-name resolution, scope and same-name/native fallback, explicit disables, deny without loading, malformed or unresolved catalog data, and reload. Only run that replacement on the pinned host after the synthetic boundary passes.

If the inputs are insufficient, do not introduce an uncalled source helper or register a partial resolver. Use `source-boundary.test.ts` in this evidence directory to exercise the existing merge/match owners on already-known synthetic metadata and test whether pre-read fields alone can distinguish the same outcomes. Record the failing requirement and the no-read rejection contract as separate results. Review the counterexample against the actual loader branches and existing owner tests. Do not execute the prior authority-failing probe or reproduce its failure against a skill file.

## Verification and receipts

1. For the source constraint, retain only local evidence. Run the stock server/API QA case from a fresh build of the seeded V2 entry with a single harmless native skill, a loopback fake model, and a sandboxed host/config/DB. Check native permission allow/deny, exact call and provider delivery, Sisyphus and native schemas when applicable, and opt-out/re-enable. This is a preview guard and stock control, not a V2 OmO result.
2. Run the adapter type check, focused V1 merge/discovery/alias/authority and V2 guard owners, and compare original workspace paths and hashes. Keep the predecessor's failed authority guard unchanged. Report existing or newly observed failed checks.
3. Write `report.md` with source locations, observed receipts, unresolved input cases, measurable production delta, and the owner boundary needed to unblock. Keep scripts and build/check/QA receipts in this directory. No commits, PRs, native catalog writes, or Beads writes.
