# ADR-0051: Expose reported tool profiles and keep portable guards unfiltered

## Status

Chosen for the standard export, 2026-12-19. This resolves the tool API
question in [proposed ADR-0042](https://github.com/roryeckel/hooknostic/pull/332).

## Context

[Agent Plugins 1.1 §§7.3.6–7](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#736-pretooluse)
defines a profile as a partial projection of **one call**. The client can
send a tool name and input without any profile. The [boundary probes](../../.capture/agent-plugins-boundaries/README.md)
observed both unclassified calls and a single patch with a write, an edit,
a move and a deletion. Picking one kind for that patch loses information.
Even classifying an unknown call as `other` cannot help a guard filtered to
`file.edit`: the guard never runs.

## Decision

- Export `tool.before` and `tool.after` to `PreToolUse` and `PostToolUse`.
  The former sees the transformed, pending call and can deny it. The latter
  sees the completed result, including a reported failure, and can add
  context. It does not also dispatch `tool.error`. Expose the required
  `tool_use_id` as `correlation.toolCallId` on both. The client owns the
  correlation; the dispatcher does not remember calls between invocations.
- Keep the native fields verbatim and add optional `tool.profile` under
  [ADR-0027](0027-event-field-fidelity.md). Exact here means **faithful when
  reported**, not present on every call. A profile is a client statement,
  never inferred by a native adapter. The shipped native profiles have no
  rating for this field. A generic input or output rewrite invalidates the
  whole projection; a standard command cannot request such a rewrite.
- Retain recognized, validated profiles in wire spelling. Ignore additive
  fields recursively; preserve opaque MCP objects. If the profile is absent,
  malformed or unknown, including an unknown operation or content type, give
  no view rather than a partial list. `raw` still has the original. A
  completed profile must have a result. Freeze the projection independently
  of the raw input.
- Use the profile name as `kind` where the SDK has that kind. Use `other`
  for `file.modify` and unclassified calls. Keep every operation, including
  repetitions and both ends of moves. A profile provides neither a native
  argument codec, a shell dialect, an MCP server identity nor an execution
  directory. It cannot justify fabricating those normalized views.
- Reject `match.kind` on a format target. Reject `match.nativeName` unless
  the hook only observes or adds context, in which case warn about the
  client-specific selection. The hook author decides how to treat an unknown
  call inside the handler. The compiler cannot prove the handler's policy
  from TypeScript.

These are format guarantees. A checked output still needs direct evidence
for those events on the requested clients. Successful replay of recorded
input through a generated command alone cannot establish that route.
