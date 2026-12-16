# Keyword preview context-hook follow-up

1. Add an earlier public `context` registration to the regression in `opencode-v2/keyword-hooks.test.ts`. Assert the model draft retains its prefixed human text, gets the full Ultrawork guidance as a separate part, and replays those parts before adding a later continuation marker. Capture RED.
2. In `opencode-v2/keyword-hooks.ts`, preserve byte-compatible inline guidance for an untouched human part. If the human part is no longer identifiable, append request-only guidance without editing foreign parts. Keep repeatable request shaping and allow carry-forward only with rendered guidance.
3. Rerun the focused and V1 tests, adapter type check and whitespace check. Extend the isolated stock fixture to order a real context rewrite before preview setup, then record the wire behavior and update the lane report.
