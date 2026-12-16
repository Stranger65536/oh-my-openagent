# Bounded OpenCode V2 search compatibility

Implement lane 4 of the supplied parallel-lanes plan against the TOOL-01 oracle at base `0614f9cc09`. The stock 2.5.1 tool transform is the only executor seam; neither a new filesystem search nor a nested tool call can preserve the same authorization boundary.

1. Extend the co-located tool test host with transform replay and disposal. Extend `register-agents.test.ts` at the existing server setup boundary for preview, validator/disable, and cleanup behavior. Add `search-compatibility.test.ts` for the new owner boundary: native inputs/context, V1 output modes and notices, no hits and errors, bounded native results, ordering and interruption. Capture a behavioral RED against the base.
2. Add `search-compatibility.ts` to update the existing native definitions. Retain name/options and pass the original invocation context and native pattern/path/include. Reuse the V1 formatters for the files and matches reported by stock. Use one bounded native call per invocation, with limited mappings for known search failures. Add the setup and cleanup in `server-entry.ts` using its validated config. Verify focused GREEN and the V1 formatter tests.
3. Adapt the existing TOOL-01 loopback provider driver under this evidence directory and run Windows stock 2.5.1 with the built V2 server entry. Check on-wire schemas, successful cases, pattern and external authorization, preview/disable controls, line bounds, and isolation. Run the V2 suite, adapter typecheck, and whitespace check. Record exact residual gaps and uncommitted changes in `task-1-report.md`.

Tests use their production entry or public registration surface. They catch missing transforms, changed invocation authority, incorrect counting/deduplication, loss of truncation and native errors, and changes to preview validation/cleanup. The V1 formatter tests cannot exercise these V2 contracts. No test-only production seam is needed.

## Review follow-up

1. Add failing public-transform cases to `search-compatibility.test.ts` for unchanged exclusion-only filter forwarding with hidden-result suppression, and for both summary modes with long multibyte paths. Check the default 50 KiB boundary and a smaller budget observed from a stock truncation footer.
2. In `search-compatibility.ts`, distinguish positive globs from leading `!` exclusions for the output filter. Fit complete formatted rows and the notice within the UTF-8 byte budget and preserve the existing `head_limit` and count semantics.
3. Re-run focused and combined tests, adapter typecheck, whitespace checks and the isolated CLI matrix. Extend the local driver for the reviewed cases, and update `task-1-report.md`.
