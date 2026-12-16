# Same-build OpenCode fan-out baseline

Tested on Windows with the published `oh-my-openagent@5.1.120` package (release commit `c305c5d3bcba904b3ed4534196afb8bff51ed426`). Both the V1 file entry and V2 package server entry resolve to the same `oh-my-opencode@5.1.120/dist/index.js`, SHA-256 `c6972baf5bdcc733581fc8c5cf2def6210f0714c1fa77e568f80e31f3cd3375e`.

| OpenCode | Observed result |
| --- | --- |
| 1.18.31 | `sisyphus` ran four OmO `task` calls, each yielding a distinct background handle. Four linked `explore` children reached the loopback provider before any child response was released. All four unique results were present in the child transcripts. |
| 1.19.3 | Same result: four OmO calls, four linked children, peak four in flight, and four transcript results. |
| 2.5.1 | The package loaded and logged `loaded without the V1 runtime`. `sisyphus` was absent from the registry; selection exited 1 with `Agent not found: "sisyphus"` before any model request. The native `build` control reached the same loopback model; its advertised tools included `subagent` but no OmO `task`. The fixture returned `DELEGATION_TOOL_UNAVAILABLE` with zero delegation calls or child sessions. |

`node .omo/evidence/20261215-opencode-v2-fanout/reproduce.mjs` drove `run --format json` against release binaries and, on V2, also ran `debug agents`. The fixture checks real CLI calls, sandbox session relationships and model-request overlap; the control distinguishes absent tool registration from a broken provider. The V1 checks establish that the children ran and produced results. They do not establish delivery to the parent after the CLI turn.

The versioned JSON receipts capture the CLI events and synthetic model observations. `isolation-and-artifact.json` shows the package digests and the live V1/V2 session counts (1 and 164) and config hashes unchanged. Spawned hosts used sandbox homes, XDG directories, temporary directories, and DB paths. Provider request bodies and auth headers were omitted; no real model credentials or requests were used.
