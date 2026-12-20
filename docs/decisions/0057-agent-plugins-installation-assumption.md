# ADR-0057: Require explicit acknowledgement of installation-name uniqueness

## Status

Chosen for Agent Plugins 1.1, 2026-12-19. Extends
[ADR-0055](0055-agent-plugins-command-host.md).

## Context

Claude Code [listed two enabled plugins](../../.capture/agent-plugins-boundaries/README.md#which-claude-code-installations-run-hooks)
with the same name from different marketplaces. Only one ran hooks. A
command inside the other plugin cannot detect that its caller skipped it.
Checking the build machine's plugin list would tell us nothing about the
recipient's installation. Even choosing a distinctive generated name
would not prevent installing the same package from two marketplaces.

## Decision

Require `hookBridge: { assumeUniquePluginName: true }` on a package
target whose verified translation depends on this condition. The
installer must keep the plugin name unique among enabled plugins across
marketplaces. The author must opt in separately for each such target.
An empty bridge config is insufficient. Reject the assumption where
it does not apply.

`inspect` states the requirement. `check` and `build` record the author's
assumption, not an observation about the recipient. The rating remains
`emulated` and applies only under the reported installation conditions.
The assumption does not establish event delivery, state isolation,
coexistence with a native dispatcher or direct `checkAgainst` support.
Each needs its own evidence over the whole requested version range.

## First application

The [Claude Code installation drive](../../.capture/agent-plugins-boundaries/README.md#translated-claude-sessionstart)
qualifies `SessionStart` via a user-scope local marketplace for the build
in `sessionBridgeEvidence`. `startup` and `fork` identify new root sessions.
`resume` retains the id. Pass the client's data directory to the command
host; never construct a directory from the plugin name. The earlier
build that let **distinct** names share data cannot qualify on this
assumption. Nor can two inline directories sharing the same data path.
