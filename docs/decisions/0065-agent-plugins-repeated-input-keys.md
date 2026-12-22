# ADR-0065: Reject repeated keys in Agent Plugins hook requests

## Status

Chosen for Agent Plugins 1.1, 2026-12-21. Complements
[ADR-0061](0061-agent-plugins-number-text.md) and
[ADR-0064](0064-agent-plugins-fixture-number-agreement.md).

## Context

One tool input contained both `"release":9007199254740993` and
`"releas\u0065":9007199254740992`. The guard required review for only the
first id. JavaScript kept the last value, so reversing two members of the
same object changed a denial into no decision. Reading the original number
text could not tell the guard which field the sender meant.

## Decision

Require unique keys within each object in a generated command's JSON input
and each JSON Lines fixture for a format target. Compare decoded names,
including escaped spellings. Reject a repeat even when the values match or
the object is nested inside tool data or an otherwise ignored field.

The command names the repeated key on stderr and exits 1 before loading
the plugin. It writes no reply. This is a failed invocation, outside
`onHookError`: the client may still proceed. The simulator reports the
event number and key, exits 2 and runs no handlers in the batch.

## Consequences

Check the original text after syntax validation and before decoding the
event. A JavaScript object passed to `dispatchEvents()` cannot reveal a
repeat already lost during parsing. Separate objects can use the same
key, including the two views of a fixture. Arrays can still carry identical
items, including repeated file operations.
