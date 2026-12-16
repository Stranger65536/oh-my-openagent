# Permission-first lookup for the explicit OmO `skill` tool

Stock host: OpenCode 2.5.1, source `d98c6c183c72d0f9aa66108721b2a27c04936df2`. V1 oracle: OmO `f2af21a30a6215302e484b5a220f908a3b0e7312`. This is a design, not an enabled adapter. See the [source and native controls](../20261215-opencode-v2-stock-skill-authorization/report.md).

## Decision

Use trusted, revision-bound descriptors for lookup and authorize the selected descriptor before loading its body. Existing V1 sources do not supply those descriptors for every skill. Keep the explicit OmO tool disabled on stock 2.5.1 until descriptor coverage and native fallback can preserve the required behavior. Retain the existing V1 loaders.

The missing information is observable. Two files with identical path-derived names, roots and ranks can differ in effective name or required agent because V1 obtains those from the file. A lookup with only the former data cannot make the same decision for both files. Likewise, stock's location-wide `skill.list()` returns [`Skill.Info`](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/schema/src/skill.ts#L24-L34), which contains the body except for on-demand sources. Dropping the content field after listing cannot satisfy the read boundary.

## Contract to preserve

1. `packages/omo-opencode/src/plugin/skill-context.ts:142-178` resolves exact-name host configuration precedence over OmO path configuration, applies provider and disable filters, then merges remaining sources.
2. `packages/skills-loader-core/src/features/opencode-skill-loader/merger.ts:44-125` seeds built-ins and config, lets filesystem rows replace lower-ranked rows, applies config overlays (including owner), removes disabled names/aliases, then applies the case-sensitive exact `skills.enable` allowlist.
3. `packages/skills-loader-core/src/tools/skill/skill-matcher.ts:6-31` tries case-insensitive exact name, retired alias target, then a unique qualified tail. Policy identity is the original effective name of the winner.
4. `packages/omo-opencode/src/tools/skill/tools.ts:153-186` retries matching over the native merge after the initial match returns no winner, asks host permission on the selected effective name, checks its exact agent owner and extracts the body. The existing matcher conflates absent and ambiguous; a complete native merge can resolve some ambiguities. To preserve V1, distinguish a known ambiguity that is resolved by the fully filtered combined set from an incomplete inventory. The latter cannot fall back safely. Keep the separate command branch separate.

Reuse these rules for descriptors rather than creating different matching or precedence rules in the adapter.

## Approaches

| Approach | What it supports | Limit |
| --- | --- | --- |
| Read only bounded frontmatter | Can help where the input independently guarantees an unambiguous metadata boundary; can yield a declared name and owner. | A byte cap does not prove that no body bytes were read. Missing or unterminated delimiters are supported body forms in legacy paths. Filename identity does not preserve effective-name or `from:` owner semantics. |
| Authoritative descriptor from each source | Inline config and package-provided metadata can describe the effective name, owner, origin, ordering and revision without loading a body. A complete inventory can reproduce matching and policy decisions. | Current file-backed and native sources cannot all provide authoritative body-free metadata. An unknown higher-ranked candidate cannot be treated as absent. Requires either additional source metadata with a backward-compatible migration or a host-supplied content-free inventory. |
| Eager index under separate authority | May preserve more legacy inputs and defer explicit invocation-time body reads. | Reading bodies earlier changes the guarantee. It requires explicit separate authority and would not meet the present end-to-end requirement that denied and unrelated bodies stay unread. |

Choose the second approach. A `from:` config key is authoritative for its name, but the source can still affect load eligibility and owner, so the key alone is insufficient. An unsupported-format rejection is available as a preview behavior if explicitly approved, but cannot pass the full V1 parity gate. The unchanged stock host remains the target.

## Proposed implementation sequence

1. At `config-source-discovery.ts`, `skill-directory-loader.ts` and `merger/config-skill-entry-loader.ts`, separate descriptors from materialization for sources that genuinely supply them. Carry raw and effective name, source/provenance, ordering and scope, effective owner, eligibility and revision. A snapshot reports discovery completeness and scoped configuration/policy generation. Represent unresolved candidates explicitly. Do not equate list failure, missing metadata, or unreadable input with an empty set.
2. Adapt the existing matching and filtering rules to select a descriptor from the snapshot. Treat selected, suppressed, ambiguous, indeterminate, and proven miss as distinct outcomes. An incomplete source blocks a decision when it could affect the winner or fallback. Verify a body-free effective native inventory before implementing the combined case or claiming exact V1 behavior.
3. Authorize the winner with stock host permission on the actual `skill` invocation context and the existing exact owner policy. Bind the content reader to the selected canonical source, revision and configuration/policy generation. After an approval wait or a reload, revalidate the winner and grant. Reject a changed source or policy rather than using the old grant for a new resource. Keep the existing path containment guarantees; a repeated path check alone does not establish unchanged source identity. Keep skill-scoped MCP access separate from this grant.
4. For a public native continuation, reuse the original stock executor with its stock argument shape and invocation context. Only invoke it once the fully filtered result actually permits the native ID; unresolved or denied is terminal. Existing receipts prove an ordinary exact native continuation, not all legacy aliases or qualified-name behavior. Confirm the public metadata and native behavior before enabling the adapter.

## Acceptance evidence

- Use small synthetic descriptor inputs at the actual merger/matcher boundary for exact, retired, qualified-tail, and ambiguous lookup; config and native precedence; `from:` owner and eligibility; disables; the exact allowlist; and an uninspectable source. Preserve the known V1 native disambiguation where a complete combined metadata set can establish it.
- Use a content callback to prove zero loads for denied, stale, or indeterminate outcomes, including unrelated skills, and one selected load for allow. Verify retries or reload cannot reuse approval against a replacement. Confirm a proven stock fallback calls the original executor once and that neither path reads MCP resources implicitly.
- On the unchanged pinned binary, verify authorization decisions, reload and location isolation, opt-out, and one tool result under the original call ID. A red permission/read oracle blocks wiring. Different trusted metadata formats or a later host require separate approval and verification.

Open items: an authoritative descriptor source for legacy file-backed skills, a body-free view of effective native identities and config, and stock support for resolving the full native fallback policy. This design does not claim those capabilities already exist.
