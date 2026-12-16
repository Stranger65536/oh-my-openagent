# Lane 11 explicit attach and stalled auth body

Track under `issue-.20`. Leave the implementation uncommitted in `opencode-v2-cli-run`.

Extend the real port-race fixture and default discovery matrix in `server-connection.test.ts`. Prove explicit port recovery uses the authenticated competing listener without owning it, and that a stalled 401 body preserves its status while caller cancellation still takes precedence. Capture failing tests first.

Make `server-connection.ts` recognize the typed V2 collision through the same startup failure classifier as automatic retry. In `v2-http.ts`, let a received HTTP error escape the probe deadline while leaving caller-signal handling at the attach boundary. Run focused and directory tests, adapter typecheck, diff check and scoped Windows stock smoke; update the task report.
