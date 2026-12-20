# ADR-0052: Export `turn.stop` with the client's continuation flag

## Status

Chosen for the standard export, 2026-12-19. Resolves the continuation
question in [proposed ADR-0042](https://github.com/roryeckel/hooknostic/pull/332).

## Context

[Agent Plugins 1.1 §7.3.8](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#738-stop)
requires a boolean `continuation_active` on input and a nonempty `reason`
to continue. A response to a continuation can reach `Stop` again. The
[boundary probes](../../.capture/agent-plugins-boundaries/README.md) saw
two independent reasons delivered together, repeated continuations, a
client limit, and a fresh user request resetting the flag on resume.
Keeping a counter in the dispatcher would neither survive command invocations
nor account for other plugins.

## Decision

- Map `Stop` to `turn.stop` only. It describes the point where a root
  response has completed normally and the agent would yield. It carries
  neither a `lastMessage` nor a guarantee that the session is ending.
- Expose the boolean as `continuationActive`, an optional SDK field
  ([ADR-0027](0027-event-field-fidelity.md)). Require the actual flag on
  the wire and in format simulations. Never infer `false` from absence.
  The flag identifies work requested by any qualifying hook. It is up to
  the handler whether to ask again.
- Encode `preventStop(reason)` as `continue` with the instruction verbatim.
  For `preventStop()` use `hooknostic: continue working`, the native
  adapters' existing default. This keeps existing handlers usable without
  requiring configuration for a missing argument the compiler cannot detect.
  The instruction can reach the model. An explicit `""` is invalid: report
  HN401 before the effect can end the group. There is no block result on
  `Stop`, so even the block-on-error policy cannot synthesize a continuation.
- The first valid `preventStop` ends the ordered TypeScript chain. Independent
  commands still run. The client takes all successful reasons as one request
  and decides whether to honor it. No portable continuation limit is implied.

This defines an encoding. Checked delivery still requires evidence for the
event and its results on the requested builds and delivery routes.

## Native `Stop` (2026-12-20)

Claude Code and Codex report the same distinction in `stop_hook_active`.
On `turn.stop`, copy a boolean value to `continuationActive` and leave the
field absent otherwise. A malformed native flag neither implies a fresh
response nor invalidates an otherwise usable native event. `SubagentStop`
remains `agent.stop`. The [native and translated stop controls](../../.capture/agent-plugins-boundaries/README.md#native-and-translated-stop-in-one-package)
check both channels in the same session, including when only another
plugin asked. Only the [command host](0056-agent-plugins-stop-bridge.md)
applies the one-follow-up limit. It still requires an actual boolean
before it can produce the required portable input.

Copilot CLI exposes the same boolean on a root `agentStop`. Its
[child controls](../../.capture/copilot/README.md#root-and-child-continuation-flags)
show why the mapping stops there: on continued work a child's `agentStop`
still said `false` while `subagentStop` said `true`. Leave the field absent
on the child's `turn.stop`. The client's separate `subagentStop` remains
`agent.stop`. The original payload is available in `raw` in both cases.
