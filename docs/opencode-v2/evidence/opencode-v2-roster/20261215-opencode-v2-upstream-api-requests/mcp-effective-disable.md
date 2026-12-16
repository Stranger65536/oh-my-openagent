# Make the effective MCP disable authoritative before connection

**Need.** A user who disables an MCP server for a location expects it to stay disconnected even when multiple plugins contribute definitions. This should take effect at cold startup, before a session exists.

**Stock OpenCode 2.5.1.** An isolated Windows matrix used loopback wire evidence as well as settled catalog status. Missing-only defaults preserved native rows in the simple cases. In cases with multiple contributors, neither registry removal nor native `disabled: true` was authoritative. Separately, host `mcp.use` denial prevented initialization and `tool.use` denial prevented invocation. The [`MCPEditor`](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/plugin/src/promise/mcp.ts#L6-L17) exposes registry mutation; the public [permission evaluation hook](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/plugin/src/promise/permission.ts#L8-L31) takes a session ID. The probe covered a synthetic remote transport; local stdio was unverified.

**Public capability.** Preserve the resolved native disable and offer a supported location-scoped contribution for an explicit user disable. Apply both to effective configuration after ordinary contributions and before transport startup. Preserve normal merge behavior for enabled entries, user-owned definitions and credentials, and existing host permissions.

**Open API choices.** Decide whether user-owned plugin policy is represented as a config overlay or a dedicated deny contribution, and define its authority, diagnostics and disposal on reload.

**Acceptance.** Across both ordinary contribution orders, an effective disable causes zero transport starts, initializations or calls from cold start and after reload. Applying a disable closes any active transport and removes its tools. Removing only that policy restores the otherwise effective definition if permitted, without changing stored native config; a disable in one location leaves another location unaffected.
