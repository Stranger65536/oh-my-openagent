# Final CLI scoped review

Extend `run-v2.test.ts` to exercise an attached server with an idle paginated descendant tree and changing unrelated active IDs. Verify the JSON result, exit code and a single completion hook invocation. Run it before changing production.

In `v2-completion.ts`, keep the post-traversal activity refresh. Check the parent directly, and use the existing descendant traversal for newly active IDs before returning a completion blocker. Keep the existing race regression for a linked grandchild starting during the first traversal.

Run the focused CLI suite, adapter typecheck, whitespace check, isolated stock QA and graph refresh. Update the existing evidence report. Leave changes uncommitted.
