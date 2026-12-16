# OpenCode 2.5.1 Linux archive smoke

Six CLI cases passed on Ubuntu WSL2 x64 (glibc 2.35) on the same Windows machine. The official [OpenCode 2.5.1 Linux asset](https://github.com/anomalyco/opencode/releases/tag/v2.5.1) matched the release digest. The normal OpenCode plugin loader accepted the same reviewed OmO `5.1.121` payload and wrapper archives previously driven on Windows.

| Alias | `experimentalV2: true` | Option absent | Explicit `false` |
| --- | --- | --- | --- |
| `oh-my-opencode` | Exit `0`; fixture model `gpt-fake` received tool definitions and returned the marker on Sisyphus | Exit `1`; agent not found; zero provider calls | Same as absent |
| `oh-my-openagent` | Exit `0`; the same model and marker | Exit `1`; agent not found; zero provider calls | Same as absent |

In all six cases, stock reported the expected archive entrypoint and a database inside the temporary home. The live Linux paths had no pre-existing OpenCode DB or checked config files and none appeared afterward. The temporary homes and provider were cleaned up. The runner copied `zod` 4.6.7 from the pinned dependency tree and staged both archives as local plugins. No real credentials or provider requests were used. This covers Linux CLI loading and the preview gate; ordinary by-name Linux install, Linux CLI launcher, rollback, the package gate, TUI, macOS and an independent runner are outside this receipt.

Replay with Python 3 on Linux: `python3 smoke.py <official-2.5.1-linux-x64-tar.gz> <reviewed-payload.tgz> <reviewed-wrapper.tgz> <pinned-zod-package-directory>`. Inputs and observed binary, payload and wrapper hashes are in [the repeated final receipt](linux-wsl-1797400879.json).

```text
4a7fb75d20eaf5114153e6571f7ee29d7353473a793a3325f135d6d309d90c34  smoke.py
9c02efb2d775bb343dd9643a3c6bc8cd39b4925c9f8c12c5d08f55c5a5372d0e  linux-wsl-1797400879.json
```
