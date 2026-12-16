# Let plugins contribute lowest-priority commands

**Need.** A plugin can supply a fallback slash command under a familiar name while leaving user-defined and regular plugin commands in control.

**Stock OpenCode 2.5.1.** In an isolated Windows probe, native project and global commands won their tested collisions. For two ordinary plugin contributions, the later one won in both registration orders, including after reload. The tested project `.claude/commands` files were undiscovered; that motivated a fallback, but discovery compatibility itself is outside this request. The public [`CommandEditor`](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/plugin/src/promise/command.ts#L13-L26) has no priority option, and the [registry](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/command.ts#L59-L72) uses a map write.

**Public capability.** Add opt-in default command registration that is effective only when no explicit native or regular plugin command claims the name, independent of registration order and on every reload. Existing registrations and their mutual precedence stay unchanged.

**Open API choice.** Define how two defaults for the same name are resolved and whether a suppressed default is visible in diagnostics.

**Acceptance.** A default runs when alone and receives the literal argument text in one execution. A native project or global command, or a regular plugin command, wins regardless of contribution order, including after command and location reload. Removing the higher-priority definition restores the default. TUI behavior and retry semantics were outside the prior probe.
