# Stock OpenCode 2.5.1 Linux by-name installation

**Passed on Ubuntu WSL2 x86_64 (glibc 2.35).** The unmodified stock executable installed both reviewed 5.1.121 aliases by ordinary versioned package name using its built-in installer. Both loaded into the stock server and TUI. Downgrading the wrapper to 5.1.120 and returning to 5.1.121 preserved three synthetic sessions and five message rows in the original isolated database.

| Alias and stage | Stock CLI, loopback provider | Stock TUI via isolated tmux |
| --- | --- | --- |
| Both, `experimentalV2: true` | Exit 0; marker returned by `gpt-fake` with 11 tool definitions | Package notice rendered; native agent picker selected Sisyphus and composer showed `gpt-fake` |
| Both, option absent | Exit 1, `Agent not found`; zero provider calls | Package notice rendered; native picker showed no Sisyphus results |
| Both, explicit `false` | Exit 1, `Agent not found`; zero provider calls | Not run |
| Wrapper 5.1.120, explicit `true` | Exit 1, `Agent not found`; zero provider calls; all three preceding sessions and five message rows retained | Not run |
| Wrapper restored to 5.1.121, explicit `true` | Exit 0; model and marker restored; same three preceding sessions and five message rows retained; original fixture configs matched byte for byte | Not run |

All four picker checks made zero provider calls. The rollback DB had four sessions after the rejected turn and five after restoration; the prior rows and corresponding message groups matched their original hashes at both checkpoints.

## Package proof

The installer reported each versioned package active. The installed manifests, server and TUI entries matched their archive SHA-256 values, the stock lockfiles recorded the exact loopback tarball URLs and SHA-512 integrity, and the registry trace recorded five correlated archive GETs. The wrapper's pinned dependency was installed and checked in both versions. There were no file dependencies or overrides; the control cases used the same installed bytes.

| Verified input | SHA-256 |
| --- | --- |
| Stock Linux x64 2.5.1 archive | `44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def` |
| Stock Linux x64 2.5.1 executable | `68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b` |
| Payload 5.1.121 | `feb43eaa357193f9728390fd669280a2f0925f9db458e128095b52481950f4f8` |
| Wrapper 5.1.121 | `a37d5bdd2265722ffe0741e47f291d7bff5329d587adaf5225106ff89ede80ad` |
| Payload 5.1.120 | `11b4955685e47f04e0b3d9ce0fcdc8de198d49fce23a1ce9ae020166044a053d` |
| Wrapper 5.1.120 | `4172e24e8508f68d655e7b625a42e69b38ac78a4e6e35939aabbde752c15b35d` |

The matched installed server SHA-256 values were `96fa189c38dc3d22a5e708a47ab0c651c8b7355a25166a580e13a5da260dd5bb` (preview payload), `c6972baf5bdcc733581fc8c5cf2def6210f0714c1fa77e568f80e31f3cd3375e` (rollback payload), and `00ff630d8f6984c2e2086a74b0ed71d235012896f9b5982f4b9693e343900ebf` (wrapper entry, unchanged between versions). The [receipt](result.json) includes per-stage lockfile hashes, the complete sanitized registry trace and before/after isolation snapshots.

## Isolation and limits

The host, installer, tmux and model fixture ran with temporary home, XDG, npm cache, and database paths. The stock database path was verified in each profile. There was no live Linux OpenCode DB, service registration, or checked config before or after; all eight private servers exited zero, four private tmux servers closed, the fixture stopped and the temporary tree was removed. Only synthetic IDs, hashes, counts and package request routes are retained. The registry served pre-staged archives only, with no upstream forwarding. Python fetched 77 supporting dependency archives at pinned versions before opening the private hosts, including the published `@opentui/core-linux-x64@0.9.18` used for supporting TUI dependencies. The run used zero public provider calls, zero refused proxy requests and no credentials.

**Linux OmO platform package and launcher remain unqualified.** No reviewed Linux OmO launcher archive was supplied or found in the candidate package bins; the registry returned 404 for those optional package names and no alternate bytes were substituted. Standalone Linux npm/Bun install, launcher execution and postinstall lifecycle were not exercised. Stock OpenCode's built-in installer skips lifecycle scripts. This is one Windows machine running WSL2, not an independent native Linux runner or a macOS result.

## Replay

From the roster worktree on Windows, with the four reviewed plugin archives available at the paths in [the archive inventory](../../20261216-opencode-v2-registry-rehearsal/archive-inputs.json), run:

```powershell
wsl.exe -d Ubuntu --exec /usr/bin/python3 -B .omo/evidence/20261216-opencode-v2-parity-next/linux-registry/smoke.py <temp>/opencode/opencode-linux-x64-2.5.1-stock.tar.gz --tmux --receipt replay.json
```

`--reviewed-archive-dir` can point to an alternate folder holding the same four reviewed archives. [Supporting dependency pins](supporting-dependencies.json) and [SHA-256 checksums](SHA256SUMS) let another run verify the inputs and this receipt.
