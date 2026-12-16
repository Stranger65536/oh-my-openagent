# Stock OpenCode 2.5.1 TUI roster preview

Status: complete. Assignment `OMO-V2-TUI-ROSTER-QA`, first milestone of `issue-.10`.

| Row | Result |
| --- | --- |
| Preview on: stock TUI opens with native default | Passed. The default was `qa-reviewer` with `openai/gpt-reviewer`. The packaged TUI warning rendered in both lanes. |
| Preview on: native picker selects Sisyphus | Passed. Terminal input was `Ctrl+X`, `a`, `sisyphus`, `Enter`. No agent was preselected via CLI or API. |
| Preview on: submit and correlate one turn | Passed. The TUI received the sentinel and `Enter`. The public session and transcript APIs confirmed `sisyphus`, `openai/gpt-fake`, one persisted sentinel, the matching mock reply, and a successful execution in that same session. |
| Preview absent: Sisyphus unavailable | Passed. The stock picker search returned `No results found`; the server registry lacked `sisyphus`. Native default was still available. There were no sessions or provider requests. |
| Windows psmux transport | Blocked before reaching OpenCode. Used native Windows ConPTY for both passing TUI lanes. |
| V2 workflow/lifecycle hooks, delegation, and broader TUI behavior | Outside this milestone. No visual QA claim. |

## Reproduction and candidate

From the `opencode-v2-tui-roster-qa` worktree, base `f2af21a30a6215302e484b5a220f908a3b0e7312`, with Node `v24.22.3`:

```powershell
$e = '.omo/evidence/20261215-opencode-v2-tui-roster'
node "$e/probe-host.mjs" named
node "$e/verify-tui.mjs"
```

The verifier exited `0` on `on-ecfapw` and `off-B4039a`. The immutable receipts record command arguments, runtime paths, and matching before/after SHA-256 hashes for the package and host. The exact host was `<temp>/opencode/omo-fanout-20261215/opencode-2.5.1/opencode.exe` (`opencode v2.5.1`, SHA-256 `d0861603553b7c5d247c7ade3b012cfada9214fd3d12b48dc43c64299e33b049`).

Both lanes used the same already staged package entry by absolute `file:` URL: `<temp>/opencode/omo-v2-package-c61b776abd/node_modules/oh-my-openagent`, forwarding `/server` and `/tui` to `oh-my-opencode` 5.1.121. Payload SHA-256: `6654e8da86bbbffd7d73222d227a461c1ea142c9d5a33ce177ccb44d6dcf934b` (`dist/index.js`) and `1a4346ee6690033167149d07c7c1cd080422c04bf9d3ad6431b1779b4ba6658b` (`dist/tui.js`). `opencode.json` declared the packaged server plugin, with `options.experimentalV2: true` only on the positive lane. `cli.json` declared the packaged TUI plugin. The fixture had distinct global-default (`openai/gpt-default`), host default-agent (`openai/gpt-reviewer`), user OmO (`openai/gpt-user`) and project OmO (`openai/gpt-fake`) models.

Per lane the runner executed `opencode.exe serve --hostname 127.0.0.1 --port <port>` from the synthetic project, then `opencode.exe --server http://127.0.0.1:<port> <absolute-project>` under ConPTY. Terminal input alone opened the picker, selected the agent and submitted the prompt. HTTP calls from the runner were read-only.

## Public session receipt

The positive server was `http://127.0.0.1:54377` and its mock provider was `http://127.0.0.1:54376/v1/responses`. `GET /api/agent`, `GET /api/session?limit=20`, `GET /api/session/<session-id>`, and `GET /api/session/<session-id>/message?limit=30&order=asc` returned `200`. The shared session identified `sisyphus`, `openai/gpt-fake`, variant `default`, and the isolated project location.

- User message `<message-id>`: `QA-TUI-ROSTER-6d5519ec: Reply with the fixture marker.`
- One conversation POST reached the loopback provider as `gpt-fake`, generated `resp_2`, and returned `QA_TUI_ROSTER_OK_6d5519ec`.
- Assistant message `<message-id>` persisted that exact reply; the execution reported `succeeded`.
- Native title generation also sent a loopback request (`gpt-6-luna`, `resp_1`). Its request explicitly asked for a title and the fixture returned a distinct title. In the first attempt (`on-0jij0q/receipt.json`), the canary appeared in both requests and an overly broad fixture assertion counted both as conversation. The final verifier checks them by purpose.
- The negative-control server was `http://127.0.0.1:54475`, with unused provider at `http://127.0.0.1:54474/v1/responses`. See `off-B4039a/receipt.json` and `smoke-no-sisyphus.txt`.

## Transport and isolation

`tmux -V` printed `tmux 3.4.0`, `psmux 3.4.0 (20aa1d7 2026-10-13)`. The two scoped preflights used `-L roster-4fe75585-8bc` and `-L roster-23036f62-349` with an empty config and an isolated HOME/USERPROFILE. `new-session -d` returned `0`; the second attempt with `-s qa` had `list-sessions`, `has-session`, `capture-pane`, and `send-keys` fail after startup. In particular, `capture-pane -p -t qa:1.0` and `send-keys -t qa:1.0` returned `1`, `psmux: no server running on session 'roster-23036f62-349__qa'`, even for plain `cmd.exe`. Scoped cleanup found no remaining server. The receipts preserve the exact commands. The failure is a psmux smoke blocker, not a native OpenCode picker blocker. ConPTY boot and picker text files are smoke captures only; public session/transcript plus loopback requests establish behavior.

Each lane passed a fresh HOME, USERPROFILE, APPDATA/LOCALAPPDATA, XDG data/config/state/cache, temp, and an explicit DB scoped to a fresh Git project. `debug paths db` checked the lane DB before loading plugins. Real provider credentials and inherited auth were not passed; the provider used a synthetic placeholder and the test server used a fresh unrecorded loopback password. The live V1 and V2 DB counts stayed `1 → 1` and `181 → 181` per lane, with matching latest creation times and live config file hashes. The fixture configs and candidate fingerprints also matched. Raw credentials, headers, personal sessions and environment dumps were omitted.

Positive TUI exited via terminal input with exit code `0`. The negative TUI required `taskkill /PID <owned-pid> /T /F` after the bounded quit window, and both owned foreground servers were terminated with the same scoped command. Providers closed, both sandbox trees were removed, and a follow-up process and listener check found no owned processes or ports. The tracked QA worktree stayed clean; `git diff --check` and both fixture syntax checks passed.
