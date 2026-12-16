# Fixed-input pack observer comparison

The paired pinned builds and gate results are in `report.md`. The earlier measurements put slow time after the first output, while the test drains `Bun.spawn` pipes and the standalone timing used Node streams. This comparison tests whether the observer accounts for the slow time.

- Use the same exact Bun 1.4.4 executable and built clean baseline worktree for all four runs. No build, cache flush, packaging flags, test changes or source writes.
- Use one scratch environment and command `bun pm pack --dry-run --ignore-scripts`. Measure in Node/Bun/Bun/Node order, with no concurrent builds. The Bun observer uses the gate's `Bun.spawn` with the two `Response(...).text()` drains and exit wait. The Node observer drains the equivalent two spawn pipes. Exclude parent startup from measured time.
- Save elapsed time, child exit and sorted packed-path hash for each run. Verify unchanged artifact hashes and the same inventory in all completed runs. A large observed spread at fixed inputs weakens any claim that observer choice or source delta alone explains the deadline. Similar warm timings cannot establish a cold-cache cause. The existing test results and 15-second deadline remain unchanged.
