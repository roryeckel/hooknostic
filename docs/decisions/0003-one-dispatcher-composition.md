# Decision 0003 — One entry point runs all your hooks, in order

**Status:** Accepted — 2026-08-20 · Referenced from code and docs as **ADR-0003**
**Superseded in part by:** ADR-0005, which replaces composition rules 4–6 and amends
rule 3 (context additions and notifications accumulate under separate caps). Rules 1,
2, 7 and 8 stand. **Amended by:** ADR-0025 — one handler may return an ordered list of
effects, applied as consecutive handlers' effects would be; and the 2026-12-09
amendment below — a replacement is read once, into a frozen copy.

**In short:** if every hook you wrote became its own native hook, each agent tool would
decide the ordering and how results merge — differently. Instead, Hooknostic registers
*one* native hook per lifecycle point and runs your handlers itself, in the order you
declared them, with the same rules everywhere.

## Context

Claude Code and Codex may run multiple matching native hooks independently and
potentially concurrently, with harness-defined (or undefined) ordering and
result-merging behavior. If each portable handler were emitted as its own native hook,
composition semantics would be owned by each harness and differ per target.

## Decision

Hooknostic generates **one native entry point per lifecycle event/matcher group** and
dispatches all matching portable handlers internally, in declaration order.

Composition rules (v0.1):

1. Handlers execute sequentially in declaration order after matcher filtering.
2. Input replacements apply immediately; later handlers see the updated input.
3. Context additions accumulate in declaration order, subject to a conservative
   configurable size cap.
4. A `block` effect is terminal for the dispatch.
5. A `requestApproval` effect is terminal (mutating after escalation is ambiguous).
6. For post-tool events, output replacements apply immediately; `blockContinuation` is
   terminal.
7. No effect means continue unchanged.
8. Conflicting terminal effects resolve to the first terminal effect in declaration
   order; the runtime records which handler terminated dispatch.

## Consequences

- Ordering is deterministic and identical on every target.
- The host harness never merges Hooknostic results; it sees exactly one hook result per
  lifecycle point.
- Handler errors/timeouts are governed by the plugin's configured policy
  (`onHookError: "continue"` default, per ADR-0001 visibility rules).

## Amendment — 2026-12-09: a replacement is read once

Rules 2 and 6 say later handlers see a replacement. Until this amendment they saw the
object the hook returned, and every adapter read that object again to emit it. A Proxy
can answer differently on each read, and the hook keeps a reference it can edit after
returning it, as can any later handler through `event.tool.input`. So a later guard could
check one command while the target received another, and a payload the target's
validator accepted could change before it was sent.

Now dispatch reads a replacement payload once, when it accepts the effect
(`replaceInput`, `replaceOutput`, and the input an `updateShell` lowers to), into a
deep structural copy, and freezes it. That one copy is:

- what the target's `validateEffect` judges;
- what later handlers see as `event.tool.input` or `event.output`, and what the shell
  and file views are derived from;
- what every adapter emits.

The copy is structural, not a JSON round trip, because not every target receives JSON.
Command-hook adapters (Claude Code, Codex, Copilot) serialize the payload, but pi and
OpenCode hand it to their harness as live JavaScript arguments, where a JSON round trip
would change values: `-0` would become `0`, and a null-prototype object would gain
`Object.prototype`. So the copy keeps every value the SDK's JSON-value check accepts as
it is: null, booleans, strings, finite numbers with `-0` included, arrays, and plain
objects with their own prototype (`Object.prototype` or null) and own `__proto__` keys as
data. It reads each array element and own enumerable property once, in the order
JSON.stringify would. The SDK checks the hook's value by its property descriptors, which
a Proxy can answer one way while it returns another, so the copy checks what it reads
again. A payload whose read returns anything else, or throws, is refused as HN401.
Validation and the wire still see a JSON value: everything in the copy is one.

Consequences:

- A later handler cannot edit an accepted replacement in place: the write throws, and
  the handler fails under `onHookError`. To change the payload, it copies it and returns
  a replacement of its own, which goes through the same checks. A harness's original
  input, before any replacement, is not frozen.
- pi and OpenCode v1 hand their harness an unfrozen copy of the frozen payload, made the
  same way (`copyPayload`), so the harness can write into the arguments it runs and
  receives every value as the hook wrote it. OpenCode v2 already handed over a
  `structuredClone`, which keeps `-0` but not a null prototype; it is unchanged here.
