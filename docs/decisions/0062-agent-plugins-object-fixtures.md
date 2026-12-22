# ADR-0062: Give object fixtures the same data model as a 1.1 command

## Status

Chosen for Agent Plugins 1.1, 2026-12-21. Applies
[ADR-0023](0023-dispatch-portable-events.md) and
[ADR-0060](0060-agent-plugins-private-events.md) to `dispatchEvents()`.

## Context

A test supplied `reviewer: undefined`. Its guard checked whether `reviewer`
was present and let the release through. JSON omitted the key, so the
exported command denied the release. A second test reused a single object
as both `preview` and `release`. Redacting `preview` also redacted `release`
in the test, but a command would receive two separate values.

## Decision

For a standard export, check each object fixture as JSON data before
running any handler. Reject the batch with `ok: false` and the event
number and field path for invalid data. Read data properties without
calling getters or serializers. For example, a function is invalid even
when it is named `toJSON`, but a string under that key is ordinary data.

Copy a reused object independently at each occurrence. This is about the
input to decoding: the decoder still links `tool.input` and `output` to
their respective fields in `raw` within one handler's private event.

## Consequences

Omit missing fields deliberately, convert dates to text and supply only
finite numbers in object fixtures. A `JSON.stringify` round trip could
silently discard fields, change values or execute a getter. It could
also lose negative zero. For [exact number text](0061-agent-plugins-number-text.md),
use JSON Lines with `runDispatch()` or the CLI.
