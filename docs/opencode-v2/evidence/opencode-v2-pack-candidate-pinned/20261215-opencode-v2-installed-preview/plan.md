# Stock preview install rehearsal and upstream API drafts

Approval: run the previously described local preview install and rollback rehearsal, check the unchanged packaging gate on a fresh Windows runner if available, and draft upstream requests. Keep the existing stock 2.5.1 preview and full V1 release gate.

- Install lane owns new evidence in `opencode-v2-pack-candidate-pinned/.omo/evidence/20261215-opencode-v2-installed-preview/`. Freeze the 26-path reviewed source and the existing paired Bun 1.4.4 build. Use existing pack and isolated host drivers. Generate real local payload and wrapper archives and verify resolved server, TUI and CLI bytes under both names. Verify installed behavior and rollback using synthetic profiles and exact pinned host executables. An override or any other local-only wiring is a fixture limitation, not proof that shipping resolution works. Keep installer lifecycle, platform dependencies, and actual pack/host/rollback verdicts separate.
- The package gate keeps its current shell command and timeout. A fresh Windows runner, if already available within the local or authorized environment, must use the exact reviewed source and Bun 1.4.4. A repeated run on this machine remains local evidence. Keep prior red and green results.
- Draft lane owns `.omo/evidence/20261215-opencode-v2-upstream-api-requests/` in the roster worktree. Prepare standalone, source-cited, local drafts for linked-child lifecycle and body-free skill metadata. Record registry priority and MCP policy requests from existing evidence without new probes. Use observed outcomes and acceptance criteria; no exploit steps, private implementation dependencies, or posting.

There are no product code changes or external publication in this scope.
