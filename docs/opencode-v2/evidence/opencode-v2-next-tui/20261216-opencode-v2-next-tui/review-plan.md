# Lane 2 review fixes

1. Extend the entry tests for explicit preview options, a temporary project sidebar config, a deferred permission-changing dialog, a held side creation across A → B → A, and a caller-supplied V2 ID. Extend the existing audit's snippet coverage for an added raw route in the side file. Capture failing regressions before editing implementation.
2. Gate V2 setup and sidebar claim using the server opt-in and V1 config contracts. Track route changes in the reactive host app slot, disposing with the other claims. Validate the V2 session ID contract and refresh parent location and permissions before submission.
3. Scan the side module and allow at most one exact first-turn queue call. Re-run focused Bun 1.4.4 tests, adapter typecheck, whitespace and isolated stock smoke with explicit preview config. Update the report and keep all changes uncommitted.

The tests protect behavior at the existing setup and audit boundaries. They fail if the surface is registered while disabled, if the prompt can use old inputs or route state, or if the audit permits an additional raw submission.
