# OpenCode V2 roster preview: Task 2 QA

Base: `f2af21a30a6215302e484b5a220f908a3b0e7312`. The candidate is the local `dist/index.js` from `bun run build`. The host receipts bind the artifact and the official Windows CLI binaries by SHA-256.

## Commands and observations

Final result: 137 focused tests passed; typecheck, full build, and changed-file format/lint checks passed. On 2.5.1 the registry transitioned `gpt-fake` → absent → `gpt-fake` → absent while the native default stayed `qa-reviewer`. Both V1 binaries produced four linked child results at peak concurrency four. The preview-off run made zero model requests. Both isolation receipts record V1/V2 live session counts of 1/168 before and after, with matching live config hashes. `SHA256SUMS` binds the local receipts.

| Check | Evidence |
| --- | --- |
| Initial test-first run and review regressions before fixes | `red.txt` and `review-red.txt`. The initial run also caught fixture defects; the review run distinguished dropped config policy and a startup event arriving during registration. |
| Typecheck and complete build | `typecheck.txt`, `typecheck-root-final.txt`, `build.txt`. |
| Focused roster, export, config and V1 agent/permissions suites | `green.txt`. |
| `OMO_QA_REFRESH=1 node verify-hosts.mjs` against isolated 2.5.1, 1.19.3, and 1.18.31 | `host-results.txt`, `2.5.1.json`, `1.19.3.json`, `1.18.31.json`, `isolation-and-artifact.json`. V2 selects Sisyphus through the real CLI and uses the project-scoped pin at the fixture provider. The unqualified run proves native default selection. The live server reload drives removal and restoration of the selected model while the OmO file is malformed, then applies a readable deny list. Both V1 lanes use the same bundle and drive the existing four-child acceptance barrier. |
| `OMO_QA_PREVIEW=0 node verify-hosts.mjs 2.5.1` | `host-results-off.txt`, `2.5.1-off.json`, `isolation-and-artifact-off.json`. Preview absent: plugin loads; Sisyphus selection fails before any provider request. |

`verify-hosts.mjs` is the local reproduction driver. The shell captures and per-host receipts show whether each check passed. The driver checks isolated database resolution before plugin use, loopback-only provider and server addresses, unchanged live V1/V2 session counts and config hashes, and immutable bundle identity. V2 CLI checks also compare user/project OmO and host config hashes and check for generated agent folders.

The roster canary deliberately does not invoke OmO workflow tools or rely on real provider credentials. Delegation, recovery, V2 TUI interaction, legacy auto-migration, and wider parity are outside this task. Receipts contain synthetic prompts, models, and fixture markers; raw credentials, auth headers, and real session contents are omitted.

Whole-repository Graphify update timed out twice. The AST-only extraction scoped to `src/opencode-v2/` completed and is recorded separately in `graphify-roster.txt`.
