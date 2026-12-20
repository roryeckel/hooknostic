# ADR-0054: Check the declared needs of a generated Agent Plugins group

## Status

Chosen for Agent Plugins 1.1, 2026-12-19. Extends
[ADR-0051](0051-agent-plugins-tool-profiles.md) and resolves the tool
correlation question in [proposed ADR-0042](https://github.com/roryeckel/hooknostic/pull/332).

## Context

[§7.3.6](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#736-pretooluse)
requires a unique `tool_use_id` within the session. In the
[collision control](../../.capture/agent-plugins-boundaries/README.md#does-the-call-id-identify-a-unique-pending-call),
two model conversations each issued just one call. Copilot passed through
their identical ids while both calls were pending in the same session.
An id-indexed guard could associate a result with the wrong request.

An independent guard can still deny a call based on its input. The
[installation drive](../../.capture/agent-plugins-copilot/README.md#tool-delivery-in-a-standard-package)
also verified post contexts, including after failure and in a child
agent. Neither generated group needed the id.

## Decision

- Keep the protocol mapping exact. Pass the client's value through; do
  not synthesize a key, drop the field or modify the exported bytes.
- An adapter may qualify **generated groups only** for an event. Require
  direct package evidence and independent group evidence for the entire
  requested range. Check every selected hook's declared fields and every
  capability the dispatcher can use, including observation. This includes
  the [policy's block](0039-process-allowance.md#amendment--2026-12-15-a-failing-handler-blocks-wherever-the-target-can-block)
  even for an observer. A [failed module load](../../.capture/agent-plugins-copilot/README.md#what-does-onhookerror-cover-in-a-generated-command)
  produces no such decision. An optional
  effect with no wire encoding is already unavailable to the dispatcher.
- Use the current export plan's event and output pointer to identify each
  generated occurrence in the validated tree, before materialization and
  again on final output. An authored sibling, even with identical argv,
  cannot inherit that proof. A re-import has no TypeScript declarations.
- For these Copilot builds, check `tool.before` observation and denial,
  `tool.after` observation and context, and the optional `tool.profile`
  view. Reject `correlation.toolCallId` and opaque tool commands with HN205.
  Report the limitation on success too. `inspect` rates the authored
  component separately from the generated-only route.

This checks declarations, not arbitrary TypeScript or raw reads. Authors
who need the id must declare it. A future client that disambiguates these
calls needs new evidence before the restriction can be lifted.
