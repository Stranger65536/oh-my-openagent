# Stock preview follow-up: package timing and skill discovery

The task continues the stock preview plan, keeping 2.5.1 unmodified and the complete V1 release gate.

## Packaging comparison

- Compare clean `f2af21a30a6215302e484b5a220f908a3b0e7312` and the exact 26-path reviewed integration candidate in new isolated sibling worktrees. Verify source hashes before and after. Do not reuse the previous Bun 1.4.5 builds.
- Build the pair with the checksum-verified Bun 1.4.4 and equivalent isolated dependency/npm settings. Run timed packing and the unchanged package-layout and wrapper gate on each, sequentially on the same local Windows runner. Record which binary both the parent and child resolve, build hashes, process exit, timing, and normalized package inventory. Preserve any failed receipt. Investigate a meaningful remaining timing difference only if these controlled runs identify one.
- This comparison changes no release or test code. Store raw/test summaries and paired artifacts below the candidate worktree's `.omo/evidence/20261215-opencode-v2-pack-paired/`.

## Permission-first skill design

- Work in `opencode-v2-stock-skill-tool`. Trace the source and identify the smallest defensible contract for metadata discovery, winner selection, permission and content loading on the stock V2 tool path.
- Compare the existing source policy and byte-level meaning of a metadata-only read with a trusted descriptor catalog, including sources without metadata, V1 collisions and aliases, disable rules, native fallback, owner and location, and replacement after user approval. Use metadata-only or in-memory synthetic checks if needed. Do not implement a tool or alter existing source behavior in this design step.
- Store the design and backstops under `.omo/evidence/20261215-opencode-v2-permission-first-design/`, with a recommended implementation sequence or explicit incompatibility.

Delegation stays parked. There is no new attempt to dispatch through an unsupported path and no new production or release designation.
