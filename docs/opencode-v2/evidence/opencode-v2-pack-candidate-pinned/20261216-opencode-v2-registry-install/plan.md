# Windows registry install rehearsal

`registry.mjs` reads checksum-pinned tarballs, checks their embedded manifest, and serves packuments and tarballs from localhost. It reserves both package families and only resolves ordinary dependencies through fixed-origin, read-only upstream requests. `registry-self-check.mjs` covers hash rejection, complete packuments, numeric latest, GET/HEAD, and refused package/version routes.

`candidate-inputs.mjs` pins the reviewed archives, tool, and installed-entry receipts. `rehearse.mjs` creates a separate private consumer, home, user/global caches and configuration for each manager/alias. It captures request traces, lock receipts, installed paths and hashes, entrypoint imports, CLI invocation, and cache canary observations. If default Bun blocks the hook, rerun in separate consumers with Bun's native trust control.

`report.md` and `SHA256SUMS` describe scope, replay, results, and captured evidence, with red attempts retained by run.
