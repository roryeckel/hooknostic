# ADR-0061: Read the original spelling of a number in an Agent Plugins event

## Status

Chosen for Agent Plugins 1.1, 2026-12-21. Complements
[ADR-0051](0051-agent-plugins-tool-profiles.md) and
[ADR-0060](0060-agent-plugins-private-events.md).

## Context

A guard compared a release id to `"9007199254740993"`. With that id sent
as a JSON number, the guard saw `9007199254740992` in `tool.input`, the
MCP arguments and `raw`. Both ids become the same JavaScript number.
Converting it back to a string cannot tell them apart. The hook author
doesn't necessarily control how the client sends the id.

## Decision

Generated commands expose `ctx.rawNumberText(pointer)`. Use a JSON Pointer
relative to the original wire object, such as `/tool_input/release`.
The result is the exact numeric token as a string, including any minus
sign, trailing zeros and exponent. A quoted value, a missing number or
an invalid pointer gives `undefined`. Edits to a handler's private event
do not change the answer. Parse the token view only on first use.

`dispatch` and `runDispatch()` have the JSON Lines text. Use the fixture's
`raw` object when supplied, otherwise map the fixture's `tool.input`,
`tool.profile` and `output` to their wire names. The reader is absent for
`dispatchEvents()` objects and native targets. A handler can distinguish
no source (`!ctx.rawNumberText`) from a source with no number at a path.

## Consequences

Ordinary fields still use JavaScript numbers. Converting large integers
automatically to `bigint` would change arithmetic and break JSON logging,
and would not preserve decimals. Use the reader when spelling matters.
It cannot recover digits a client has already rounded or establish what
an opaque field means. Reading raw data does not validate a tool profile.
