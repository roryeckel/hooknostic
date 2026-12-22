# ADR-0060: Give each generated Agent Plugins handler its own event

## Status

Chosen for Agent Plugins 1.1, 2026-12-21. Applies
[ADR-0003](0003-one-dispatcher-composition.md) to generated standard commands.

## Context

A logger redacted `tool.input.change.channel` in place and returned nothing.
The next handler saw `"redacted"` and let a production release through.
The client's request still said `"production"`: a standard command has no
input rewrite effect. The same edit in `dispatchEvents()` also changed the
caller's fixture. Neither hook threw, so `onHookError` had no bearing on
the decision.

## Decision

Give each matching TypeScript handler a writable copy of the original
decoded event when it runs. This applies to standalone and checked exports
and to their simulations. Keep matching, effect validation and error handling
on the original event. Return effects to compose decisions and context in
declaration order. Edits stay local even if a handler throws or times out.

Copy nested JSON, including `raw` and unrecognized fields. Within one copy,
an object under `raw.tool_input` or `raw.tool_result` is still the same
object as `tool.input` or `output`, respectively. Keep the separately
decoded, deeply frozen [`tool.profile`](0051-agent-plugins-tool-profiles.md)
read-only.

## Consequences

Copying a large tool result costs time and memory for each handler that
runs. Freezing the whole event instead would turn ordinary local edits into
possible handler errors and, under a blocking policy, denials. Handlers
still share the module and process. The copy isolates event data, not
other state the handlers choose to share.
