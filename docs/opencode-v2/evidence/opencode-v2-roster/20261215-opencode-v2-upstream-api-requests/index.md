# OpenCode V2 public API requests for local review

Five standalone drafts based on prior isolated Windows runs of stock OpenCode 2.5.1 and the public interfaces at [`d98c6c183c72d0f9aa66108721b2a27c04936df2`](https://github.com/anomalyco/opencode/tree/d98c6c183c72d0f9aa66108721b2a27c04936df2). Acceptance criteria describe proposed behavior. The drafts are unposted; the [parity matrix](../20261215-opencode-v2-parity/matrix.md) stays open.

| Priority | Draft | Local evidence |
| --- | --- | --- |
| 1 | [Quiet linked-child handback, reuse and exact-attempt cancellation](linked-child-lifecycle.md) | [Host contract receipt](../20261215-opencode-v2-parity/host-contract-review/phase6-report.md), [public contract review](../20261215-opencode-v2-parity/delegation-stock-contract-review.md), [Code Mode receipt](../20261215-opencode-v2-codemode/README.md) |
| 2 | [Body-free descriptors for the effective skill registry](skill-registry-descriptors.md) | [Skill authorization review](../../../../opencode-v2-stock-skill-tool/.omo/evidence/20261215-opencode-v2-stock-skill-authorization/report.md), [OmO descriptor design](../../../../opencode-v2-stock-skill-tool/.omo/evidence/20261215-opencode-v2-permission-first-design/design.md) |
| 3 | [Lowest-priority command contributions](command-default-priority.md) | [Command contract receipt](../../../../opencode-v2-command-contract/.omo/evidence/20261215-opencode-v2-command-contract/README.md) |
| 4 | [Native skill precedence across catalog rebuilds](skill-default-precedence.md) | [Skill preview receipt](../../../../opencode-v2-skill-preview/.omo/evidence/20261215-opencode-v2-skill-preview/README.md), [activation follow-up](../../../../opencode-v2-skill-preview/.omo/evidence/20261215-opencode-v2-skill-preview/follow-up/README.md) |
| 5 | [Authoritative MCP disable before connection](mcp-effective-disable.md) | [MCP contract receipt](../../../../opencode-v2-mcp-contract/.omo/evidence/20261215-opencode-v2-mcp-contract/findings.md) |

[Host dependencies summary](../20261215-opencode-v2-parity/host-dependencies.md) ties these observations to the local parity work. No new host runs or version-range conclusions are part of this draft.
