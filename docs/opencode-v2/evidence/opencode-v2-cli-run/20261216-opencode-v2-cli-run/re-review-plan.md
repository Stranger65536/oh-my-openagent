# Lane 11 scoped re-review

Track under Beads `issue-.20` and keep all changes uncommitted.

1. Extend the default attach contract in `server-connection.test.ts` to test positive and negative V1 health for forbidden, missing, method-not-allowed, invalid identity, and timed-out V2 discovery. Fix `server-connection.ts` to require positive V1 identity and preserve an original discovery error.
2. Add a POSIX CLI subprocess case in `run-v2.test.ts` that blocks readiness after the detached process binds, sends real SIGINT to the CLI only, and checks exit 130 and port closure. Run RED and GREEN under WSL if a pinned Linux Bun toolchain can run the test. Scope the startup signal handler to connection acquisition and await cleanup before returning.
3. Extend `server-connection.test.ts` with a real launcher that loses the first port after selection. Drive the public `createServerConnection` entry and verify startup on the next claimed port without terminating the competing server. Distinguish the collision in `v2-server-connection.ts` and recognize it in the existing retry.
4. Capture focused and full CLI results, typecheck, diff check, and isolated live smoke. Update the task report.
