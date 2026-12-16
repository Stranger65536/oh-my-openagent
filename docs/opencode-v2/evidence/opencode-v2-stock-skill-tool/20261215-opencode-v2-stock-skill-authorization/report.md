Status: complete | STOCK-SKILL-AUTHORIZATION

The stock 2.5.1 explicit OmO `skill` adapter remains blocked. V1 discovery needs information that its supported inputs do not expose independently of the skill body. A path-only resolver cannot determine the same winner or the winning skill's agent scope. The preview remains roster-only. The implementation delta is empty.

## Source review

| Source or boundary | What is known before reading skill content | What determines V1 behavior |
|---|---|---|
| Inline OmO config entries | The config key, inline fields, and policy are already present in config. | `mergeSkills` seeds built-ins, applies explicit config entries, then applies higher-ranked filesystem candidates. An inline candidate alone does not prove that it wins. See `packages/skills-loader-core/src/features/opencode-skill-loader/merger.ts:44-108`. |
| OmO entries with `from:` | The config key is the canonical name. The referenced filename and file frontmatter `name` never replace that key. The entry can supply an owner. | `merger/config-skill-entry-loader.ts:33-79,100-118` drops a file that fails containment or cannot be loaded; `entry.agent \|\| fileMetadata.agent` can require an owner only known after reading. Its successful load and merged fields matter to precedence. A key is sufficient for the *name* permission of this particular candidate, not to establish the winning candidate or complete policy. |
| OmO `skills.sources` files, configured source directories, and auto-discovered skill directories | Path, provenance, scope, nesting prefix, and a default filename or parent-directory name. | `config-source-discovery.ts:79-119` and `skill-directory-loader.ts:40-100` call `loadSkillFromPath`. `loaded-skill-from-path.ts:28-63` first reads the complete file, then chooses `String(data.name \|\| defaultName)`, adds the prefix, and takes `data.agent`. It also resolves in-file MCP metadata and `mcp.json` before returning. The ordinary reader calls `readFileSync` (`checked-skill-read.ts:8-31`). The `lazyContent` field here wraps a template already read and formatted. |
| Bundled and shared skills | Some built-in definitions declare their own names. Shared directory skills still need the directory loader. | Built-ins can be superseded by other sources. Some published templates are read on module initialization (`builtin-skills/skills/frontend.ts:8` and `builtin-skills/skill-file-loader.ts:11-19`), independently of explicit invocations. Neither fact supplies a selective resolver. |
| Native stock inventory | The public `skill.list({ location })` returns location-wide `SkillInfo` rows, including a `content` string, with no session-scoped projection. | The public `SkillDomain` exposes `list`, `transform`, and `reload`; `transform` edits that same catalog. A listing cannot supply OmO-only rows, OmO owner rules, or proof that discovery was content-free. The live allowed fixture returned inline content. The native executor uses native resolution and native approval, including versioned approval when applicable, then obtains instructions and resources. Delegate to that executor on a *proven* native fallback rather than reimplementing it from the row. |

The adapter's existing order is in `packages/omo-opencode/src/plugin/skill-context.ts:99-178`: collect the sources; host-config path results override OmO-config path results for the same name; apply provider and disable filters; then merge by scope. Equal-rank behavior depends on order and the name found by discovery. `merger.ts:110-125` applies the exact `skills.enable` allowlist after merging. The V1 adapter applies the allowlist to native rows too (`packages/omo-opencode/src/plugin/native-skills.ts:45-63`).

`packages/skills-loader-core/src/tools/skill/skill-matcher.ts:6-31` tries case-insensitive exact, then the retired-name alias, then a unique qualified short-name match. Source pathname is none of these identities. The exact spelling of a configured alias is not a substitute for running this matching order, and disables normalize retired names via `skill-disable-config.ts:13-48`. Missing or malformed frontmatter does not uniformly remove the candidate: the default parser can yield empty metadata and fall back to the path name, while `skipMalformedFrontmatter` opts particular paths out (`packages/utils/src/frontmatter.ts:29-54`, `async-loader.ts:27-62`). At a strict authorization boundary, a candidate whose name, owner, rank, or eligibility is still unknown must not be treated as absent and replaced by a lower-ranking or native result. Ambiguous short names still require the complete candidate set before the same V1 decision can be made.

The pre-existing V1 tool evaluates `ctx.ask` on the matched canonical name and then checks the owner before calling `extractSkillBody` (`packages/omo-opencode/src/tools/skill/tools.ts:153-190`). Its real `getLoadedSkills` caller supplies `createSkillContext` output (`plugin/tool-registry-core-tools.ts:54-59,127-141`); by then discovery has performed the preceding reads. Moving the body callback or wrapping the V1 invocation leaves the discovery boundary unchanged.

The installed 2.5.1 Promise declarations (`@opencode/plugin` `dist/promise/{tool,session,skill,permission}.d.ts` and generated `@opencode/client` `SkillListInput`/`SkillInfo`) agree with [the plugin guide](https://opencode.ai/docs/build/plugins/server). `tool.transform` and `session.context` can preserve a tool call's result and model-facing schema; `permission.assert` gates a known resource using session, agent and tool invocation identity. It does not provide OmO discovery metadata. See [stock executor](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/tool/plugin/skill.ts) and [native approval](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/skill.ts).

## Reopening condition

Start at the local discovery owners, `skill-directory-loader.ts` and `merger/config-skill-entry-loader.ts`. They need a supported source of identity and eligibility independent of body access: authoritative effective name, provenance and ordering, owner and capability status, plus enough validity information to preserve precedence. Maintain an explicit unknown outcome through the merge and matching boundary. Only a confirmed miss can enter native fallback; listing error, unreadable/ambiguous candidate, or missing required scope data must fail closed without loading a body from any candidate. A filename convention, an OmO-only partial inventory, or slicing bodies out of eager listing output cannot provide that contract. A new frontmatter-only reader or metadata index is a source-format and trust decision, especially for files with missing delimiters or metadata that can change during an approval. Bind authorization to the same location and selected source and verify it on reload or replacement. Keep actual body and MCP access behind that authority; leave existing V1 callers on their existing path unless their contract is separately covered.

Reopen production registration when that source boundary has a real caller and a no-load proof for both a denied selected skill and unrelated candidates. Then run host QA for explicit allow/deny, same-name and native-only rows, disable and exact allowlist, agent and location isolation, listing failure, malformed versus absent data, and reload with current permissions. Approval prompts and versioned/virtual native resources were not validated by this continuation. No OmO runtime parity is claimed.

## Evidence and exact delta

- **Synthetic RED:** `source-boundary-red.txt`, exit 1, 2 pass / 2 deliberate fail. Both RED cases use in-memory parsed rows and run the production merger and matcher without invoking on-disk discovery. For identical pre-read path/scope projections, the winner changes with the discovered name, and the required agent changes with the discovered owner. The callback control uses the actual V1 tool with a toy, already-described skill: host denial and owner denial each leave the callback at zero; an allowed call invokes it once. This isolates the downstream ordering and does not exercise the previous authority failure.
- **Owner and adapter checks:** `owner-tests.txt` has 41 pass / 0 fail across 11 owners for roster/export, skill context, native routing/authority, config discovery, merge, matching and disable/alias policy. `adapter-check.txt`: 2,373 files, no errors. `build.txt`: 3,167 modules, `roster-server.js` SHA-256 `5f1cb27cebc36872a7e05b0b7257f8f08ca4c6707aed8ab5a26749f441663bb1`. No full-suite green is claimed; the preceding report records its Windows failures and timeouts.
- **Pinned live stock guard:** `stock-guard-85f7cc5d.json`, exit 0. All five sessions received stock `{id}` and preserved the original tool call ID in a single transcript part and the next provider input. `build` and enabled `sisyphus` completed native allow, `sisyphus` with a session deny got a tool error with no fixture body in its transcript or provider input, opt-out removed Sisyphus while `build` continued to load native skills, and re-enable restored the roster with stock native behavior. The fixture's allowed catalog row included inline content. These are stock controls, not corrected OmO routing or proof of stock filesystem read timing. The early readiness and missing fixture-package-resource failures are retained in earlier `stock-guard-*.json` receipts.
- **Isolation:** Every stock process used the SHA-pinned binary, an allowlisted environment with isolated Windows home, XDG, temp and database paths. `debug paths db` matched only the isolated DB. No live config, credentials or DB was opened. The only provider was loopback with a synthetic key, and the fixture package resources were synthetic. The final receipt confirms config bytes restored and host, provider and sandbox closed. Raw prompts, credentials and request headers are not in receipts.
- **Delta:** `verify-baseline.mjs` checks HEAD `f2af21a30a6215302e484b5a220f908a3b0e7312`, all 17 supplied byte hashes and the exact status path set (including the two supplied inputs), before and after. `baseline-before.json` and `baseline-after.json` match. `git diff --check HEAD` exited 0. Only local evidence was added. The predecessor's failed authority guard `../20261215-opencode-v2-stock-skill-tool/proof-21ac4452.json` still matches SHA-256 `51a7a9d9c215b0ea6bbdc204eb73ae96b2f837426e52b23cdcabef23c7195300`.

Commands from the assigned worktree:

```powershell
$e = './.omo/evidence/20261215-opencode-v2-stock-skill-authorization'
$bin = '<temp>/opencode/omo-fanout-20261215/opencode-2.5.1/opencode.exe'
bun test "$e/source-boundary.test.ts"
bun check --no-script --all -p packages/omo-opencode/tsconfig.json
bun build packages/omo-opencode/src/index.ts --outfile "$e/roster-server.js" --target=bun --format=esm --external=zod
node "$e/stock-guard.mjs" $bin "$e/roster-server.js"
node "$e/verify-baseline.mjs"
git diff --check HEAD
```

Owner test inputs for `bun test`:

```text
packages/omo-opencode/src/opencode-v2
packages/omo-opencode/src/index.export-shape.test.ts
packages/omo-opencode/src/plugin/skill-context.test.ts
packages/omo-opencode/src/tools/skill/runtime-native-routing.test.ts
packages/omo-opencode/src/tools/skill/host-config-authority.test.ts
packages/skills-loader-core/src/features/opencode-skill-loader/merger.test.ts
packages/skills-loader-core/src/features/opencode-skill-loader/config-source-discovery.test.ts
packages/skills-loader-core/src/features/opencode-skill-loader/loader-skill-lookup.test.ts
packages/skills-loader-core/src/features/opencode-skill-loader/skill-disable-config.test.ts
packages/skills-loader-core/src/features/opencode-skill-loader/skill-name-aliases.test.ts
```
