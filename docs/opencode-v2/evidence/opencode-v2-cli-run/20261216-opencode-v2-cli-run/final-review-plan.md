# Lane 11 final edge cases

Track under `issue-.20`; retain uncommitted changes in `opencode-v2-cli-run`.

Extend `server-connection.test.ts` with empty and malformed JSON auth responses and a protected competing listener returning 401 for the contender's credentials. Extend `startup-sigint.test.ts` with a blocked version probe behind a real launcher, using PID-targeted SIGINT in WSL and IPC-delivered SIGINT with a real `.cmd` process tree on Windows. Capture RED before production changes.

Preserve non-success HTTP status and endpoint information in `v2-http.ts`. In `v2-server-connection.ts` check the port after failed child shutdown before classifying a retryable collision. Reuse owned process-tree spawning and termination for binary discovery in `opencode-binary-resolver.ts` and wire the connection abort signal through `server-connection.ts`; avoid running the same version probe twice. Update the binary resolver tests to exercise the resulting contract.

Capture focused and full CLI verification, typecheck, diff check, and stock smoke; update the task report.
