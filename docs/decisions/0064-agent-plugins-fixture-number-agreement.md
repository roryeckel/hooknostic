# ADR-0064: Require the same number text in both views of a fixture

## Status

Chosen for Agent Plugins 1.1, 2026-12-21. Extends
[ADR-0061](0061-agent-plugins-number-text.md) for JSON Lines simulations.

## Context

A guard denied release `9007199254740993` in a test. Adding a `raw` request
with release `9007199254740992` made the same test pass. The decoded values
agreed in JavaScript, so the simulator accepted the fixture. The guard read
the original digits from `raw` and saw a different release.

## Decision

When a JSON Lines fixture supplies `raw`, compare the original number
tokens where the fixture also states the corresponding value in `tool.input`,
`output` or `tool.profile`. Require identical spelling, including the sign,
decimal part and exponent. A hook can distinguish `9` from `9.0`, even
though the values are mathematically equal.

Validate every fixture before the first handler runs. A conflict fails
`dispatch` and `runDispatch()` with exit 2 and no result lines. For numbers
that decode alike but differ in spelling, report the event number and both
JSON Pointers. Compare by key and array index, allowing extra fields in the
wire profile and a profile supplied only in `raw`.

## Consequences

The simulator reads the number tokens of a tool fixture with `raw` during
validation and reuses the checked wire data for `ctx.rawNumberText`. A
single-source fixture or generated command can still read numbers lazily.
An [object fixture](0062-agent-plugins-object-fixtures.md) has no original
spelling to compare.
