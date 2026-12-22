# ADR-0059: Check the loaded declarations of a generated Agent Plugins group

## Status

Chosen for Agent Plugins 1.1, 2026-12-21. Extends
[ADR-0054](0054-agent-plugins-generated-groups.md).

## Context

The compiler evaluates the entry to decide what can ship. A fresh process
evaluates it again on each invocation. For example, a prompt group can
declare a reminder and a guard at build time but only the reminder when
`PLUGIN_ROOT` is set. That command used to succeed and return context
instead of a denial. A tool guard could also acquire a matcher that the
compiler would have rejected.

## Decision

Embed the selected declarations in the generated command for both standalone
and checked exports. Before matching or calling any handler, compare the
invoked event's ordered hook ids, capabilities and requirement levels,
declared fields, matcher membership and timeout overrides. Target selectors
matter through the hooks they select. Reordering fields or listing the same
native tool name twice does not change the requirement.

Run the checked group with the functions loaded for this invocation. A
mismatch fails the command with a diagnostic, exit 1 and no reply. It is
outside `onHookError`, just like a failed import. A
[failed invocation](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#733-command-execution-and-results)
cannot express a denial. Other events and independent commands have their
own invocations.

[`dispatch`](../testing-your-hooks.md#agent-plugins-11-exports) uses its
initial analysis as the reference for every fresh instance, including
events that initially had no hooks. It cannot replay installation settings.
The check compares declarations, not function bodies or values read inside
`run`. A hook absent at build time cannot create its own registration later.
