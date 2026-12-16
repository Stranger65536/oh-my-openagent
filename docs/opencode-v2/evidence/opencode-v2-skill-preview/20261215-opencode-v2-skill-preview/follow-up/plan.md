# OMO-V2-SKILL-PREVIEW: public deferred-registration probe

The previous task left the seeded production and test files unchanged. This follow-up uses an independent local fixture and the official 2.5.1 Windows binary. The only registration triggers are the public typed `plugin.updated` event or `skill.updated` with native config `active` in the public plugin inventory. The same disposable transform checks normalized name and exact ID before every add and never removes rows.

The experiment checks the no-collision positive case, exact and mixed-case cold collisions, adding a native collision after registration, and replacing a companion after the preview in the plugin order. The companion records activation/cleanup with its option version, and the preview records which rows its editor sees on each replay, so retained registration and ordering changes are directly observable. A config-only/option-only change can leave the plugin inventory identical; compare its normalized hash before and after with the trace.

The driver uses isolated HOME, USERPROFILE, XDG, config and DB, a loopback-only provider, and read-only before/after live config and DB receipts. Only evidence files are changed unless all collision rows pass with a public deterministic contract.
