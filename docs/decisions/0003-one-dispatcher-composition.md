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
data.

The check and the copy are one walk: `copyJsonValue` in the SDK shares its
implementation with `findNonJsonPath`, the check behind the effect schema. Every object
the copy meets passes the same rules before any value is read from it: no `toJSON` of
its own (refused by its key) or on its prototype chain; own keys taken with symbols
included, so a symbol or non-enumerable key is refused rather than skipped; an array
with exactly its indices, so a hole (which would read an inherited element) or an extra
property (which JSON drops) is refused; and exactly the prototype the copy will have:
`Array.prototype` for an array, `Object.prototype` or null for an object. So the copy's
prototype chain is the one that was checked for `toJSON`, and a subclass, null-prototype
or foreign-prototype array is refused rather than normalized into a chain nobody
checked. Everything about an object is derived from observations each made once: its
own keys, its prototype, each own key's descriptor, and, above the validated
prototype, each link's `toJSON` descriptor and prototype, a walk that never comes back
to the object itself. Values come from those data descriptors: an accessor is refused
without being called, and no Proxy `get` trap runs. A Proxy can still answer the effect
check and the copy differently, but within the copy it is never asked twice, so the
copy holds only what it checked, and the check accepts the copy. A
payload that breaks a rule, or a trap that throws, is refused as HN401; the check never
inspects what a trap threw, so neither it nor the copy can be made to throw anything
else. The input an `updateShell` lowers to, which no effect
check sees, goes through the same walk. Validation and the wire still see a JSON value:
everything in the copy is one.

Consequences:

- The accepted replacement seen by later handlers is read-only; the hook's original
  object stays writable, since the copy is detached from it. To make another change, a
  handler copies the replacement and returns a new effect, which goes through the same
  checks. In strict-mode code an in-place write throws and `onHookError` decides; in
  non-strict code the write is silently ignored. A harness's original input, before any
  replacement, is not frozen.
- An array subclass, or an array with a null or any other prototype than
  `Array.prototype`, is no longer a JSON value: a replacement holding one is refused as
  HN401, as a class instance already was.
- pi and OpenCode v1 hand their harness an unfrozen copy of the frozen payload, made the
  same way (`copyJsonValue`), so the harness can write into the arguments it runs and
  receives every value as the hook wrote it. OpenCode v2 already handed over a
  `structuredClone`, which keeps `-0` but not a null prototype; it is unchanged here.
- `copyJsonValue` is a new SDK export, beside `findNonJsonPath` and `isJsonValue`.

## Note — 2026-12-10: an object with an internal slot is not a JSON value

The 2026-12-09 amendment's walk judged an object by its own keys, its prototype and its
own descriptors. An object whose meaning lives in an internal slot (a typed array, a
`Date`, a `Map`, a boxed primitive), given `Object.prototype` by `Object.setPrototypeOf`,
passed all of those, and its copy was a plain record of what its slot does not hold: a
typed array's elements became keys, and a `Date` or `Map` an empty record. A target's
validator, which judges the copy, could not tell; OpenCode's, which refuses anything
but a plain record, accepted such a rewrite and wrote it.

The walk now also asks, once per object, whether the engine or the host made it with
state no own property shows, with checks taken when the SDK loads that read no property,
run no Proxy trap and throw nothing (`packages/sdk/src/slots.ts`): `ArrayBuffer.isView`
and `node:util`'s `types` predicates everywhere, and on Bun an engine-class check. That
check reads the engine's own class for the object from `bun:jsc`'s `jscDescribe` and
refuses only the class names on a committed list, built per Bun build from the
observations below for kinds nothing else refuses, and checked against them by a test.
Any other name refuses nothing and leaves the object to the walk's own rules, so a Bun
build that names some valid record differently cannot block a call. Such an object is
refused as HN401 whatever its prototype. The check and the copy are still one walk, so
they cannot disagree, and every adapter gets the refusal.

`jscDescribe` is a debugging aid, so the engine-class check is used only after showing,
when the SDK loads, that it names plain, null-prototype, parsed and frozen records
`Object` and a Proxy `ProxyObject`, and a boxed BigInt, a boxed Symbol and a `Blob`,
each with either prototype, by a listed name. Anything missing during that check (no
`bun:jsc`, no `Blob`), any throw, and any other answer disables the engine-class check
and nothing else: the SDK still loads and plain records are still accepted.

What is refused depends on the runtime, and how. Each kind was observed on 2026-12-10,
with `Object.prototype` and with null, on Node 22.22.2 and 24.23.0 and on Bun 1.3.14,
1.4.2 and 1.4.4, the Bun builds OpenCode 1.18.18, 2.0.17 and 1.19.6 to 2.5.0 name in
their `packageManager` (`.capture/sdk-slot-checks`, which has the table):

- **Refused on every one of those runtimes by checks that do not depend on Bun's
  self-check:** a typed array (a `Buffer` too) or `DataView`, an `ArrayBuffer` or
  `SharedArrayBuffer`, a Boolean, Number or String wrapper, a `Date`, `RegExp`, `Map`,
  `Set`, `WeakMap` or `WeakSet`, a `Map` or `Set` iterator, a generator or async
  generator, a `Promise`, an `Error`, and an `Event` (on Bun its own `isTrusted`
  accessor, which rule (e) refuses). A BigInt or Symbol wrapper is refused this way
  everywhere but Bun 1.3.14.
- **Refused on Node by those checks, and on Bun only while the self-check passes:** a
  `Blob`, `File`, `ReadableStream`, `WritableStream` or `TransformStream`, an
  `AbortSignal`, `EventTarget`, `TextEncoder`, `TextDecoder`, `DOMException`,
  `MessageChannel`, `MessagePort` or `BroadcastChannel`. Node refuses most of them by
  the symbol-keyed own properties it gives them, and a `DOMException` as a native
  error. A `Request`, `Response` or `FormData` falls here on Node 22.22.2, and is not
  detected on Node 24.23.0, whose undici keeps their state in private fields.
- **Refused on Bun only while the self-check passes, and not detected on Node:** a
  `URL`, `URLSearchParams`, `Headers`, `AbortController`, `WeakRef`,
  `FinalizationRegistry`, an array or string iterator, and `WebAssembly` objects; and
  on Bun 1.3.14 a BigInt or Symbol wrapper, which its `node:util` cannot tell once the
  prototype changed. Node keeps these kinds' state in private fields or internal slots
  that only a throwing brand check or a property read could see.
- **Not detected on any runtime where tested:** the `Intl` kinds tested
  (`Intl.DateTimeFormat`, `Intl.NumberFormat`, `Intl.Collator`, `Intl.PluralRules`,
  `Intl.RelativeTimeFormat`, `Intl.ListFormat`, `Intl.Locale`, `Intl.Segmenter` and
  `Intl.DisplayNames`), which Bun names `Object`. `Temporal.Instant` was tested only
  where the runtime has it, on Bun 1.4.2 and 1.4.4, and is not detected there.

A refusal on Bun by the engine-class check holds only while it passes its load-time
check and for the names on its list. If the check is disabled, or a Bun build names one
of these kinds differently, the kind is accepted on that build as below. On a Bun build
nobody has observed, the check uses the union of the observed builds' lists, and only
after passing its load-time check there; a class name on no list refuses nothing, so a
kind that build names differently is accepted until it is observed and listed.
For anything not refused, the copy, and so what an adapter writes, is only the object's
own enumerable data properties, each a JSON value by the walk's rules.

Before the walk refused these, OpenCode's validator ran a `structuredClone` of the value
it judged, and refused one that did not clone as a plain record. Some host objects throw
or clone as their own kind there, so that check caught some of them on some runtimes.
Since the 2026-12-09 amendment, though, the validator judges dispatch's copy, made of
plain records and arrays, so that clone caught nothing more. Running it on the hook's own
value instead would read that value a second time, which the amendment forbids. So the
refusals live in the walk, at the one read.

A runtime that lacks a check, or whose `bun:jsc` cannot pass the load-time check, leaves
the kinds only that check tells undetected, and the SDK still loads; a shim that failed
to load would run no hook. `node:util` itself is imported statically, so a runtime
without that module does fail to load: every supported runtime has it.