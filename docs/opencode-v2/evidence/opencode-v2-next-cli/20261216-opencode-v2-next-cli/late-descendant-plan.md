# Late descendant activity review

Extend the linked-grandchild subprocess fixture in `run-v2.test.ts`: an unrelated session triggers the second paginated traversal on the final quiet pass; the existing grandchild starts during that traversal. Reproduce premature stdout and completion hook delivery before editing production.

In `v2-completion.ts`, retain the scoped IDs found by the paginated traversal. Check refreshed activity against those IDs locally. If new IDs require a second traversal, retain its newly found links too and end with another activity snapshot checked locally, without allowing unrelated churn to restart settlement.

Run the targeted and focused CLI tests, adapter typecheck, diff check, stock 2.5.1 QA and graph refresh. Update the existing report and leave changes uncommitted.
