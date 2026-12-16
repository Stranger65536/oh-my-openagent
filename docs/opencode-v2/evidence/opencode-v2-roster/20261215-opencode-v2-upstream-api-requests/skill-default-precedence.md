# Preserve native skill precedence on every catalog rebuild

**Need.** A plugin's optional fallback skill should yield to the user's native skill of the same name in pickers and invocation, including after config or plugin changes.

**Stock OpenCode 2.5.1.** In isolated Windows runs, setup-time skill transforms ran before configured native discovery. Deferring registration through public events preserved native precedence at cold start. An option-only change in a later companion exposed duplicate rows in both exact and mixed-case collisions. Replacing that companion with a different plugin ID reproduced the mixed-case duplicate; the readiness event did not guarantee replay order. The public [`SkillEditor`](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/plugin/src/promise/skill.ts#L6-L17) has no atomic default insertion by name.

**Public capability.** Offer opt-in default skill registration that yields atomically to an explicit skill on normalized-name or exact-ID collision in every published catalog generation. Existing ordinary registrations keep their current semantics.

**Open API choices.** Document name normalization and the tie rule for multiple defaults. A final editor phase could also work if it sees all explicit contributions and every rebuild commits the resolved catalog atomically.

**Acceptance.** Verify an uncontested default, cold exact-name and mixed-case collisions, an exact-ID collision, and native addition while the default is active. Replace a companion by changing its options and by changing its identity: no catalog publication exposes duplicate matches, and one invocation selects the original native definition. Separate TUI and complete location recreation coverage remain unverified.
