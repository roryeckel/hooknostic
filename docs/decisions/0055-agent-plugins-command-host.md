# ADR-0055: Opt in to hosting Agent Plugins commands on a native target

## Status

Chosen for Agent Plugins 1.1, 2026-12-19. Resolves the process policy in
[proposed ADR-0042](https://github.com/roryeckel/hooknostic/pull/332).

## Context

When a client reads a standard package directly it chooses its own command
limits. Translating that package into a native hook transfers this job to
Hooknostic. A package can contain an opaque command, an earlier export of a
TypeScript group, or both. A TypeScript handler timeout cannot bound the
whole process, and the group's context limit cannot curtail its siblings.

The [native controls](../../.capture/agent-plugins-boundaries/README.md#can-a-native-codex-plugin-host-sessionstart)
also show why a native event with the right name is insufficient. A resume
can run the event again. Two same-name installations have distinct data
directories, initially absent, with no corresponding binding in a native
stdio server.

## Decision

- A named package target must explicitly set `hookBridge: {}` to authorize
  a verified translation. Otherwise a build needing translation fails. An
  upgrade cannot start hosting commands just because an adapter learned a
  new route. `checkAgainst` still requires direct consumption of the exact
  standard package.
- Require evidence for the entire requested range and installation route,
  including the session boundary, delivery across plugins, persistent state
  and failure isolation. The adapter owns those decisions. A translated
  command has one native registration owner and no discoverable portable
  registration. Report the route, command pointers and budgets.
- Start with `SessionStart` and packaged Node scripts. The adapter supplies
  a new root session and an absolute, per-installation data path. Resolve the
  plugin root, create the data directory before launching, set both reserved
  variables and expand their exact placeholders once in argv. Do not derive
  an installation id from a plugin name. A package with stdio servers needs
  evidence that both surfaces share the same state.
- Run one child per occurrence in waves of four per plugin with identical
  [§7.3.3 input](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#733-command-execution-and-results).
  `hookBridge.timeoutMs` defaults to 5,000 per child. `maxOutputBytes`
  defaults to 1,048,576 **combined** across stdout and stderr. Drain both;
  keep stdout as bytes for strict UTF-8 validation. A failed command,
  including one exceeding either limit, contributes nothing, even if it
  already wrote a reply. Keep all successful contexts.
- On cancellation stop active trees and launch no further children. On
  timeout or overflow stop only that tree. Use the same process-group or
  bounded Windows tree termination as `runProcess`; report uncertain cleanup.
  Forced termination of the bridge itself cannot guarantee cleanup.
- Size the native deadline for each wave's timeout **plus** its worst-case
  tree termination wait, then add `runtime.processAllowanceMs` once for the
  bridge ([ADR-0039](0039-process-allowance.md)). A Windows kill can take
  five seconds. Include that time on every build platform because the
  artifact can move. This is headroom, not a guarantee against OS stalls.

The host alone qualifies no client or event. In particular, it cannot
implement cross-plugin prompt discard by running a reducer inside each
plugin.

## First delivery: Codex local marketplace

The [installation probe](../../.capture/agent-plugins-boundaries/README.md#translated-packages)
establishes this route for `codex exec` on the exact builds in the adapter's
`sessionBridgeEvidence`. The client rejects direct 1.1 input, and both the
native and portable registrations use the name `hooks.json`. Give the native
plugin one registration and an independent bundle, and put the validated
portable package under `portable/`. A portable script can read its own
manifest and registrations there. Moving the installation changes no
embedded path. Only the captured `source: "startup"` enters the host.

The native manifest carries the corresponding identity metadata and
display name. Privacy and terms URLs remain in the inner manifest. This
route is hook-only. A separately authored native dispatcher needs evidence
of coexistence before it may share the registration. An exported group
already inside the package runs like any other command.

The [mixed installation control](../../.capture/agent-plugins-boundaries/README.md#mixed-native-and-translated-hooks)
establishes coexistence for native `session.start` and `prompt.before`.
Check the selected entry hooks and the whole requested range against
`sessionCompanionEvidence`, independently of `sessionBridgeEvidence`.
Merge the two compiler-owned registrations in the outer `hooks.json`.
Each process keeps its own timeout and failure policy. Native hooks see
the same package files as the hosted commands through `ctx.plugin.root`
([ADR-0020](0020-hook-plugin-root.md)). Their lifecycle stays native, including
resume and delegated prompts.
