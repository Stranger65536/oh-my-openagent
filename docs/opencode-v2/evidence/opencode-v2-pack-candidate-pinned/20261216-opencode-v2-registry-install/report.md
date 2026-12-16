# Candidate 5.1.121 Windows registry-install rehearsal

Status: complete. Assignment `STOCK-REGISTRY-INSTALL`, bead `issue-.10.5`. This is a private loopback registry simulation on Windows x64 using the reviewed candidate bytes. It does not establish production release or public-registry behavior.

## Default installation results

| Consumer | Exact install and load | Automatically scheduled lifecycle |
| --- | --- | --- |
| npm 11.19.1, `oh-my-opencode@5.1.121` | Passed | Ran `node postinstall.mjs` |
| npm 11.19.1, `oh-my-openagent@5.1.121` | Passed | Ran the dependency's `node postinstall.mjs` |
| Bun 1.4.4, `oh-my-opencode@5.1.121` | Passed | Blocked by default; `bun pm untrusted` named the hook |
| Bun 1.4.4, `oh-my-openagent@5.1.121` | Passed | Blocked the dependency's hook by default |

The four passing default-lane records are under `verified-2/`. Every consumer selected the unscoped `oh-my-opencode-windows-x64@5.1.121` optional package (`os: win32`, `cpu: x64`), and no other OmO platform launcher resolved. The wrapper installed its exact payload dependency within the same consumer and forwarded its main, server and TUI exports. Each CLI reported `5.1.121` after checking package, shim and selected launcher bytes. npm printed the x64 selection and removed both canaries; the default Bun consumers preserved both OmO canaries. The unrelated sentinel stayed byte-for-byte intact.

Bun's explicit-trust controls passed in both fresh consumers in `trust-3/`: `trustedDependencies: ["oh-my-opencode"]` led `bun install` to remove both OmO canaries and preserve the unrelated sentinel. Both controls also passed exact install, import and CLI verification.

npm warned that the payload hook was not covered by `allowScripts`, but ran it under the tested default policy. npm also warned that the ordinary dependency `@opentui/core@0.9.18` declares Node `>=26.4.0`; the exercised Node v24.22.3 CLI still passed, and the ESM import probe used pinned Bun.

## Inputs and fixture

The three archives were reused from `../20261215-opencode-v2-installed-preview/`. No archives were rebuilt.

| Input | SHA-256 |
| --- | --- |
| `oh-my-opencode-5.1.121.tgz` | `feb43eaa357193f9728390fd669280a2f0925f9db458e128095b52481950f4f8` |
| `oh-my-openagent-5.1.121.tgz` | `a37d5bdd2265722ffe0741e47f291d7bff5329d587adaf5225106ff89ede80ad` |
| `oh-my-opencode-windows-x64-5.1.121.tgz` | `5280b42bc41aaf9d0957dc3fb871f5e50d76f046e2781c242a6072ed77db0f09` |
| Bun 1.4.4 Windows x64 | `cb1d8e6564e655e49d30cead359750a1cbbd12f42651caa4b62244d7bd93c244` |

`registry.mjs` exports `startRegistry({ archives })`. Its tar parser reads the embedded manifest from the same in-memory bytes checked against SHA-256 and served with SHA-512 SRI. Local ownership covers both platform families, including absent variants and versions. Public dependency routes are restricted to dependencies named in admitted registry manifests and to fixed-origin tarball paths identified by the corresponding public metadata. The fixture does not forward request credentials or follow redirects. `registry-self-check.json` captures the self-check including multiple versions, numeric latest, the SHA-256/SRI match, GET/HEAD, and refusals.

## Evidence and replay

Each attempt directory contains `results.json` and one subdirectory per consumer. `consumer.json` records the by-name manifest and the distinct disposable paths. `requests.json` records local, public and refused routes. `installed.json` links the actual archive GETs and lockfile SRI to the installed package, wrapper, optional Win32 x64 launcher, server, TUI, CLI, and hook file hashes. `lifecycle.json` records two OmO canaries and one unrelated sentinel before and after installation. The ESM check compares exported runtime objects by identity, including both wrapper export paths; the CLI checks run the verified package launchers with Node and pinned Bun. No hook was invoked manually.

The first attempt, `default-1/`, is retained. npm completed both lanes. Bun completed both installs and `bun pm untrusted` identified `node postinstall.mjs`, but the harness expected no space before `@5.1.121` and stopped before the Bun import and CLI checks. The first explicit-trust attempt, in `verified-2/`, removed both cache canaries in each consumer and passed archive/installation checks. Bun suppressed successful hook stdout; a verifier assertion required npm's visible banner and stopped those two probes early. The replay driver verifies Bun's native trust control using the cache changes and absence of a blocked-hook report. The `trust-3/` wrapper control recorded one upstream TypeScript metadata read failure (502); Bun retried it successfully and fetched the tarball. Both managers requested the unprovided OmO platform variants; their local 404s are retained. These are fixture refusals, and no public candidate request replaced them.

Run from the candidate worktree in PowerShell, using a new run name:

```powershell
$qa = '.omo/evidence/20261216-opencode-v2-registry-install'
& "$qa/replay.ps1" -SelfCheck
& "$qa/replay.ps1" -Run replay-01 -Lane npm-payload,npm-wrapper,bun-payload,bun-wrapper,bun-trusted-payload,bun-trusted-wrapper
```

Runtime children receive an allowlisted environment with disposable HOME/USERPROFILE, AppData, XDG, and independent npm and Bun config/cache locations. No live OpenCode host or user database was used. Only selected execution output and sanitized route receipts are retained. Public ordinary dependencies remain subject to registry range resolution on replay. `SHA256SUMS` binds the evidence. Stock host behavior and the 5.1.120 rollback are outside this lane.
