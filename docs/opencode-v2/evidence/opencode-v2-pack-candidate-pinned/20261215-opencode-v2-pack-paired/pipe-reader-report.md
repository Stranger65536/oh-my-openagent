# Fixed-input pack observer follow-up

The [paired pinned builds](report.md) reproduced the timeout on the clean baseline and passed the candidate gate once. The initial and reverse standalone times varied on unchanged inputs. This follow-up tested one possible explanation without changing the gate.

`compare-pack-observers.mjs` ran the same checksum-verified Bun 1.4.4 and `bun pm pack --dry-run --ignore-scripts` on the one completed baseline tree, with Node and the gate-style Bun pipe reader in Node/Bun/Bun/Node order. It used one private environment and excluded the observer's own startup from the measurement.

| Observer | Elapsed | Exit | Normalized paths |
| --- | ---: | ---: | ---: |
| Node streams | 2.135 s | 0 | 4,397 |
| Bun `Response` drains | 1.666 s | 0 | 4,397 |
| Bun `Response` drains | 1.616 s | 0 | 4,397 |
| Node streams | 1.640 s | 0 | 4,397 |

All runs had identical normalized path hashes and unchanged manifest, lock, server, CLI and TUI hashes. The scratch profile was removed. See `pipe-reader-receipt.json`.

The Bun reader was not slower in this warm sequence, and neither observer came near 15 seconds. This does not reproduce the cold or slow state, so it does not rule out a state-dependent interaction. The clean baseline timeout establishes that the candidate changes are not necessary for the failure; filesystem caching or contention has not been isolated as the cause. Keep the existing package threshold and both red and green gate receipts.
