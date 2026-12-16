# Lane 3 review fixes

Use the existing subprocess tests in `run-v2.test.ts` to reproduce a late or unobservable admission after SIGINT, a continuation finishing while completion checks activity, and an unregistered active descendant listed on a second child page. The descendant fixture keeps the child active until it observes actual waiting progress and checks the completion hook receipt.

In `v2-run.ts`, reconcile the same prompt ID until the cancellation deadline. Distinguish a confirmed queued deletion from an absent-item 204 using the public inbox, and report unconfirmed cancellation. Reuse the inbox response handling with `v2-completion.ts`.

In `v2-transcript.ts`, expose the head message ID alongside the native todo projection. Require it to stay unchanged across the final quiet check in `v2-completion.ts`, using a one-message public read. In the same completion checker, use the public activity map and walk paginated `parentID` lists when other sessions are active.

Re-run focused/run tests, typecheck, diff checks and isolated stock 2.5.1 CLI QA. Update the existing evidence report and graph. Leave the patch uncommitted.
