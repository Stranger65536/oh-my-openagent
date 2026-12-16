# Linux by-name OpenCode preview QA

1. Verify the official Linux stock executable and the four reviewed plugin archives (payload and wrapper, 5.1.121 and 5.1.120). Check for a separately reviewed Linux OmO launcher.
2. Stage fixed supporting dependency archives using the Windows stock install trace as the version inventory. Serve a loopback-only versioned registry; preserve the reviewed plugin manifests, never proxy or substitute an OmO platform package, and record fetches.
3. Use the stock built-in installer and private server. For each alias, verify its package lock against the archived SHA-512 and the installed entrypoints against archived SHA-256. Run the native option in enabled, absent and false states through the stock CLI, checking the loopback provider.
4. Change only the wrapper version to 5.1.120, then return to 5.1.121. Check that the prior synthetic session rows and messages remain intact in the same private DB and that the original fixture config returns byte-for-byte.
5. Record before/after read-only snapshots of the live Linux config and DB, package GETs, private server shutdown, sandbox removal, and gaps in Linux package and launcher coverage.
