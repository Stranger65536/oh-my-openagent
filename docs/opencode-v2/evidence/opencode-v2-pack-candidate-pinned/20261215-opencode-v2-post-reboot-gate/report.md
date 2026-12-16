# Same-host package gate after Windows restart

The unchanged three-file package gate timed out again after a Windows restart. The result was **21 passed, 6 failed, 1 error**, exit 1. The first pack-backed assertion reached its original 15-second timeout and the pack child exited 143. The overall test process ran for 22.754 seconds.

The parent and resolved child used the same SHA-256-verified Bun 1.4.4 executable. The gate ran 407 seconds after Windows booted, using the exact 26 reviewed paths, the existing paired candidate build, equivalent isolated npm settings, and an isolated Windows home and scratch profile. The reviewed source delta, all three test files and four emitted bundle hashes matched before and after. The scratch profile was removed. No container or separate physical runner was involved, and the test thresholds and files were not changed.

The failure is consistent with the previously observed local timing problem. This test does not establish a cause or a reproducible candidate-specific effect. See `gate.stderr.txt`, `receipt.json`, and `SHA256SUMS`.
