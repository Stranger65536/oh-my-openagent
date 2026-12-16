# OMO-V2-MCP-CONTRACT: OpenCode 2.5.1 live receipt

**Status: complete.** Public `ctx.mcp.transform` supports missing-only defaults and can remove same-name native enabled or disabled rows. It does **not** give this transform an order-independent final veto or preserve a native disable across a replacement by another transform. Keep those compatibility guarantees pending.

Base: `f2af21a30a6215302e484b5a220f908a3b0e7312`. Windows x64 pinned binary: `opencode v2.5.1`, SHA-256 `d0861603553b7c5d247c7ade3b012cfada9214fd3d12b48dc43c64299e33b049`. Conclusive capture: [`run-2026-12-15T114207640Z-643b8c12`](./run-2026-12-15T114207640Z-643b8c12/). Earlier directories are diagnostic attempts, including first-read timing and the MCP Apps opt-in.

## Observed compatibility

The [V1 merge owner](../../../packages/omo-opencode/src/plugin-handlers/mcp-config-handler.ts#L32-L65) captures native `enabled: false` before the component merge, reapplies it after that merge, then deletes every name in `disabled_mcps`. The spike used V2 native `disabled` and one synthetic name. The OmO-shaped transform performed a membership check, preserving an existing record or contributing a default only if missing, unless it vetoed the name with `remove`. The companion independently wrote a same-name, enabled record. The native, default, and companion records had distinct loopback paths.

| Case | Settled `GET /api/mcp` | Wire before reload |
| --- | --- | --- |
| Empty control | Absent | None |
| Only the builtin contribution | Connected | Default |
| Native enabled vs builtin | Connected | Native |
| Native disabled vs builtin | Disabled | None |
| OmO veto: missing, native enabled, native disabled (three cases) | Absent in all three | None |
| Companion and builtin, no veto, both orders (two controls) | Connected | Companion |
| Native disabled, companion then OmO | **Connected** | Companion |
| Native disabled, OmO then companion | **Connected** | Companion |
| Native enabled with veto, companion then OmO | Absent | None |
| Native enabled with veto, OmO then companion | **Connected** | Companion |
| Host `mcp.use` deny: native, then plugin-supplied (two cases) | Absent in both | None |
| Host `tool.use` deny on the plugin-supplied MCP | Connected | Catalog works; call denied |

For both native-only collision rows, `editor.get` and `editor.list` exposed the complete native record and its `disabled` value. With an earlier companion replacement, the OmO transform saw the replacement, including `disabled:false`; with a later replacement it saw and preserved native `disabled:true`, but the later write won. In the veto case with OmO first, its `remove` set the editor entry to absent, the companion then observed the absence and wrote its record, and the actual transport initialized that record. With the companion first, OmO observed and removed the replacement and no transport initialized. This isolates the gap to sequential replay and final-state ownership, not to fixture connection failure or a transient registry read.

An explicit native host `mcp.use` deny survived the ordinary plugin contribution: the editor logged `set`, the effective status was absent, and there was no initialization. A separate `tool.use` deny returned HTTP 403 `Blocked by configuration policy` even though the synthetic session allowed `qa_mcp_echo`; the wire had zero calls in that location.

## Transport, reload, and isolation

- Used the public MCP App endpoint with its `mcp_apps` opt-in for the tool smoke. The plugin-only row connected, negotiated `initialize`, listed tools, and returned HTTP 200 with `isError:false` and `qa-echo:contract-proof`. The loopback server received exactly one `tools/call` for the allowed session.
- Appended `-qa.mcp.omo` to the two selected synthetic configs and called `POST /api/location/reload`. HTTP 204, same server PID `29096`, cleanup markers recorded, OmO default gone, and the previously vetoed native row restored and connected to its native endpoint. The reload did not alter the stored native definition.
- The private QA service had its own HOME, USERPROFILE, Windows app directories, XDG roots, DB, service registration, and two deleted synthetic sessions. The driver confirmed the registered PID/version/loopback URL and cleaned up that process and sandbox. It inherited no credential values, and its loopback proxy sink recorded zero outbound requests. The live DB was queried read-only: legacy `session` stayed `1`, `session_v2` stayed `178`. Inspected config and service file hashes matched before and after. Evidence keeps synthetic HTTP outputs and safe wire method/input data; it omits authentication material and raw host logs.

## Port scope

Missing-only registration is verified for a future, explicitly scoped default contribution. It does not satisfy `disabled_mcps` parity for a same-name native row: that requires an actual removal. The tested removal preserves that behavior when there is no later writer. Full parity across plugin order would need a proven host contract that enforces restrictions after all writes and preserves access to the native disable when a transform replaced its record. Neither a final-priority MCP editor operation nor a supported OmO-to-host policy overlay was established here; host-authored policy was only a separate positive control.

Not exercised: production plugin/config loading, real builtin definitions and endpoints, local/stdio transport, model-driven tool selection, or every public Editor operation. The App route was only a test surface for the actual MCP transport and host policy checks.

## Reproduction and checksums

Run from the assigned worktree, with Node 24 and the pinned Windows binary at the previously staged path. Each invocation produces a new receipt directory and saves the exact fixture sources under its `inputs/`.

```powershell
node .omo/evidence/20261215-opencode-v2-mcp-contract/probe.mjs
```

The final driver asserts all 16 observed registry rows, transform ordering, source-specific transport initialization, the single permitted call, the denied call, and reload reversibility. Known nonparity is separate from probe failure in `run.json` (`matrix[].parity`).

| Artifact | SHA-256 |
| --- | --- |
| [`run.json`](run-2026-12-15T114207640Z-643b8c12/run.json) | `8ff831512a7249e9ac6c87890338239cdc02c2f19cc643b9a76493d48112c41c` |
| [`mcp-wire.json`](run-2026-12-15T114207640Z-643b8c12/mcp-wire.json) | `c8ecf9ebadbffe6d9da14db9ff365b0ff399802bd8d08588af5b7179529756fd` |
| [`public-openapi-excerpt.json`](run-2026-12-15T114207640Z-643b8c12/public-openapi-excerpt.json) | `92221e6df90c637f59b2a5051e544ff5675d08e29c68946f77a76fdfd603aba2` |
| [`inputs/probe.mjs`](run-2026-12-15T114207640Z-643b8c12/inputs/probe.mjs) | `d4898c6edb6d6fe36f8ed65877f596e1fa8dd11569430f5c8d622bf99ddd13bb` |
