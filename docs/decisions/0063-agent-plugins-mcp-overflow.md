# ADR-0063: Keep the MCP profile when a JSON number overflows

## Status

Chosen for Agent Plugins 1.1, 2026-12-21. Applies [ADR-0051](0051-agent-plugins-tool-profiles.md)
and [ADR-0061](0061-agent-plugins-number-text.md) to MCP numbers.

## Context

A guard denied an MCP `publish` call with `1e308` in an argument. Changing
only that number to `1e309` made the command exit successfully with no
decision. The input was valid JSON, but `JSON.parse` returned `Infinity`.
The check for finite numbers discarded the entire profile, including the
tool name. The same check hid completed calls with large numbers in results.

## Decision

Treat opaque MCP arguments and results as decoded JSON in the wire reader
and the SDK's tool schemas. Keep positive and negative overflow as
`Infinity` and `-Infinity`, just as in `raw`. Keep the detached projection
read-only. No JSON number decodes to `NaN`. Event fields with their own
numeric constraints, such as HTTP status codes, still have to satisfy them.

For generated commands and JSON Lines simulations, the parser checks the
original JSON syntax first. `Infinity` itself is not a JSON token.
[Object fixtures](0062-agent-plugins-object-fixtures.md) supply values
directly and must pass the finite-number check before decoding. Outgoing
replacement payloads must also contain only finite numbers.

## Consequences

A guard can identify `publish` independently of the magnitude of an
argument. Use `ctx.rawNumberText?.("/tool_profile/input/arguments/limit")`
for the original digits. Serializing the decoded number with `JSON.stringify`
would turn an overflow into `null`.
