# Side-session saved selection re-review

1. Extend `packages/omo-opencode/src/opencode-v2/tui-entry.test.ts` with a held-create regression for a saved parent agent, model, provider, or variant change. Keep the original route and session rules unchanged. Capture RED against the current admission check.
2. In `packages/omo-opencode/src/opencode-v2/tui-side-session.ts`, compare the freshly fetched saved agent and public model reference to the values used to create the side. Reuse the existing warning and return path when the selection differs. Keep the parent and side prompt routing contract intact.
3. Re-run focused pinned Bun tests, adapter typecheck, whitespace checks, and the isolated stock probe with a held side creation and real session agent switch. Append findings to `task-1-report.md`.
