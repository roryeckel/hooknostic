# ADR-0056: One translated continuation per chain

## Status

Chosen for native translation, 2026-12-19. Extends the command host in
[ADR-0055](0055-agent-plugins-command-host.md).

## Context

[Agent Plugins §7.3.8](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#738-stop)
allows a positive finite limit on consecutive continuations. The
[Codex controls](../../.capture/agent-plugins-boundaries/README.md#can-codex-combine-stop-requests)
ran through 64 identical continuation requests. Bounding each command's
time and output does nothing to bound that loop.

The client knows whether the current response fulfilled an earlier hook
request. No individual plugin knows how many other hooks asked, which
request the client honored, or when new input superseded it. Independent
counters can disagree, especially after an update or a failed command.

## Decision

Use the client's aggregate flag. Require evidence that it describes the
root work, survives intervening tools and resets on a new user request.
An absent or malformed flag is not evidence for `false`.

- Run every selected command at every eligible root stop. Supply only the
  common input and `continuation_active`. Apply normal process limits and
  discard each failed invocation independently.
- When the flag is `false`, submit all successful reasons together. Require
  the client to combine requests across installations into one continuation.
- When it is `true`, withhold the request even when the earlier continuation
  came from a different plugin or native hook. Report the limit if at least
  one successful reply requested more work. It is not a command failure.
- A new user request can start another chain. The bridge stores no counter
  and offers no per-installation override. The limit governs requests from
  translated commands, not independent native hooks or client behavior.

State this limit in build reports and inspection. A hook needing a second
automatic review pass cannot count on getting it via translation.
[Standard exports](0052-agent-plugins-stop.md) leave continuation policy
to their consuming client. A host policy alone qualifies no adapter.
