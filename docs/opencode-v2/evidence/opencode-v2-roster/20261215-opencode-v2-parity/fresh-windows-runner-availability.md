# Fresh Windows runner availability

Scope: run the unchanged packaging gate on a separate Windows runner if one is available to this session. The exact preview input is the 26-path candidate at `f2af21a30a6215302e484b5a220f908a3b0e7312`, built with Bun `1.4.4+38afee6c8`. The gate is `bun test script/verify-openagent-wrapper.test.ts script/openagent-wrapper-install.test.ts script/package-layout.test.ts`.

| Surface checked | Observation |
| --- | --- |
| Windows Sandbox executable and client | Neither executable is present under `System32`. |
| Local Hyper-V | The service is running. `Get-VM` denied inventory access due to insufficient permissions. No VM was started. |
| Docker | The active Docker endpoint is a local named pipe and reports a Linux engine. |
| Hosted runner context | No `RUNNER_OS`, `RUNNER_NAME`, `GITHUB_ACTIONS`, or `CI` marker was set, and no separate Windows runner was supplied. |

No distinct Windows runner was verified available. The gate was not rerun on the current machine as a substitute. The [paired local Windows receipts](../../../../opencode-v2-pack-candidate-pinned/.omo/evidence/20261215-opencode-v2-pack-paired/report.md) retain both the baseline timeout and the candidate's 27-test pass. Fresh-runner repeatability remains open. Machine identifiers and tool environment values are omitted.

## Docker Windows engine follow-up

After user authorization, `docker desktop engine ls` listed only Linux and the local daemon reported no running containers. `docker desktop engine use windows` returned exit 1: `unable to set engine to "windows": engine is disabled`. Windows reported the optional `Containers` feature as disabled and Hyper-V as enabled.

The normal elevated launch of the Windows feature servicing tool for `Containers` with `/NoRestart` was canceled at the elevation request. Afterward, Docker still reported Linux and `Containers` still reported disabled. No reboot was requested, and the container package gate did not run. A future Windows container on this machine would be a clean container run, with the physical runner still shared.

At the user's request, the elevation prompt was opened again. The privileged servicing command returned `3010` and Windows now reports `Containers` enabled with a component-servicing reboot pending. Docker still lists only Linux. No restart was initiated. The Windows engine switch and container package gate are pending restart.

## After the user restarted Windows

The new boot had `Containers` enabled and no component-servicing reboot pending. Docker Desktop 4.102.0 again returned `engine is disabled` (exit 1) for the Windows switch. Its all-users installation record reports `noWindowsContainers: true`; the installer log records the documented `--no-windows-containers` option. The privileged Docker service was running and the current token belonged to `docker-users`. The Docker installation setting, separate from the Windows feature, still disables the Windows engine.

The [one-shot unchanged gate on the same post-reboot Windows host](../../../../opencode-v2-pack-candidate-pinned/.omo/evidence/20261215-opencode-v2-post-reboot-gate/report.md) timed out (21 pass, 6 fail, 1 error). This is local evidence. The independent runner and Docker container gate remain unrun.

## Authorized in-place Docker installation attempt

The user authorized changing the Docker installation. The Docker-signed 4.103.0 amd64 installer from the [vendor release](https://docs.docker.com/desktop/release-notes/#41030) had valid Authenticode and SHA-256 `f4466956220afa71a3faaba6ee37b695dba9ec5e26f8e59081556f107dd9f81a`. The existing installation had no containers, 12 images and three volumes. Docker Desktop was stopped normally. Three Docker VMM and WSL VM files were copied and verified by full SHA-256 in the private temp backup; the disabled-install settings were also saved. No image, volume or credentials were uploaded.

The elevated launch of the signed installer for an in-place Windows-backend update was canceled before the installer started. No installer was run, and the installed version remains 4.102.0 with Windows containers disabled. Docker Desktop was started again, and the Linux daemon returned with the same 12 image IDs and three volume names. No uninstall or reset was attempted. The VM data backup and installer remain in the approved local temporary directory.

The user requested another UAC prompt. Before reopening it, the local engine was idle, its inventory still matched the backup, and the installer digest remained unchanged. Windows canceled elevation again before starting the installer. Docker still reports the Linux engine and version 4.102.0. The container gate remains pending.

The user repaired Docker independently. The local daemon then reported Windows x64, and a Hyper-V-isolated Nano Server container booted from the Microsoft-published image. The Server Core image pull had timed out at 900 seconds. The Nano Server guest ran the pinned toolchain, but its first setup attempt timed out while installing dependencies; a separate guest check showed npm registry DNS and HTTPS unavailable. No packaging tests ran in that attempt. Follow-up evidence is in the candidate worktree's `.omo/evidence/20261215-opencode-v2-windows-container-gate/` directory.

Passing the host's configured resolvers to the individual container restored npm registry access. The next fresh container completed the original frozen install and passed all 27 tests in 8.010 seconds with unchanged inputs and deadline. See the [Windows container gate report](../../../../opencode-v2-pack-candidate-pinned/.omo/evidence/20261215-opencode-v2-windows-container-gate/report.md). This run used the same physical host.
