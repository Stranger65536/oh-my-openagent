# Evidence plan: STOCK-PACKAGING-PINNED

1. Verify baseline HEAD and tracked cleanliness; read the pin and exact test/pack inputs, and capture hashes of those inputs and relevant built artifacts.
2. Obtain official Windows Bun 1.4.4 under the approved Temp/opencode path; verify its provenance and available digests. Verify an isolated process PATH resolves the same Bun for the test and its pack child.
3. Run the exact three-test gate unchanged. Capture diagnostics, elapsed time and exit code. If evidence shows the pack budget killed the child, time the pack once independently; report that separately from the gate result.
4. Recheck baseline HEAD, tracked cleanliness and artifact hashes. Persist the report and SHA-256 manifest under this directory.
