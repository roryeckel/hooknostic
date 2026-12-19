# ADR-0049: An event can carry the model the harness reports

## Status

Accepted, 2026-12-14: the owner accepted the decision below, answering each
question the proposal left open as it recommended (decisions 9 to 13). The
capture order in "Capture plan" is a plan, not a decision. Nothing in it was
implemented when it was accepted. The field, its ratings, the dispatch rule and
the per-adapter source data decision 7 calls future work landed later, in #412,
which the 2026-12-15 amendment describes.

Proposed the same day. The owner had decided that a record should propose an
optional, portable field for the model a harness reports, with three
constraints: it is filled only where a harness sends it and absent
otherwise, `raw` stays untouched, and there is no context-window field for
now.

Builds on ADR-0002 (a command hook remembers nothing between events),
ADR-0023 (dispatch refuses what a target never produces), ADR-0027 (optional
event fields, rated per target), ADR-0043 (every rating names its evidence)
and ADR-0045 (the closest precedent: an optional normalized field filled only
where captured, and `session.root` left out because nothing qualified for its
promise).

**Process.** `CONTRIBUTING.md` asks for an issue before a change to the
portable vocabulary. The owner directed this record, so its pull request
carries the evidence and scope discussion an issue would hold, as for
ADR-0048.

## Context

### Why a portable field

Five of the six adapter families send a model id on some events, each with
committed fixtures: Claude Code, Codex, both OpenCode families and pi.
Codex sends one on almost every event. No surveyed
Copilot payload carries one. A hook author who wants it today reads
`event.raw` and learns each harness's key, which is the work the canonical
event exists to remove. A portable field would serve:

- **per-model policy:** refuse or rewrite a tool call, or add context, only
  for some models;
- **audit:** record the model reported on a tool or stop event, when present;
- **routing within a hook:** pick prompt text for a model family.

Each of these is a decision about what the harness says it is running. None
needs Hooknostic to know what a model id means.

### What each harness sends

Evidence is marked **captured** (a hook payload this repository recorded),
**schema-derived** or **type-derived** (built from wire schemas or published
type declarations), **declared** (the committed hook-surface snapshots in
`.capture/harness-surface`, which read declarations), **doc-derived**
(vendor changelog or documentation), **constructed**, or **not
established**. Under ADR-0043, only a captured payload of the event is
observed evidence for a field. Every other class supports no rating.

| Family | Events and native path | Type and example | Evidence |
| --- | --- | --- | --- |
| Claude Code 2.x | `PreToolUse`, `PostToolUse`, `Stop`: top-level `model` | string, the `--model` value passed (`"hooknostic-drift"`) | captured 2.1.347, Linux, harness-watch run 49413878041 (`fixtures/claude/2.1/pre-tool-bash-model`, `post-tool-bash-model` and `stop-model`, merged in #405). In the same session `SessionStart`, `UserPromptSubmit` and `SessionEnd` carried none (captured absence). |
| | `PermissionRequest`, `SubagentStop`, and `SessionStart` "when known" | as above | type-derived: `BaseHookInput.model` in `@anthropic-ai/claude-agent-sdk@0.3.347`. The 2.1.337 snapshot declared an optional `model` on `SessionStart` only. The CHANGELOG adds the field to "tool, permission and Stop hooks" in 2.1.345 (doc-derived). |
| | none, on 2.1.337 | none | captured absence: `.capture/interrupt/observations-claude-2.1.337.json` has `PreToolUse`, `PermissionRequest`, `Stop`, `UserPromptSubmit`, `SessionEnd` and `Interrupt` payloads, none with `model` |
| Codex | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`: top-level `model` | string (`"gpt-5.3-codex-spark"`; `"hooknostic-playback"` in loopback runs) | captured payloads retained: 0.148.0 (`fixtures/codex/0.148`); tool events again on 0.156.1 and 0.174.0; on 0.175.0, `SessionStart`, `UserPromptSubmit`, `PreToolUse` and `Stop` (`.capture/interrupt`), and `PostToolUse` (`fixtures/codex/0.175`). Key lists only, without values: `.capture/codex-tool-cwd/observations.json` records `model` among the keys of all five events on 0.148.0, 0.165.0, 0.166.0 and 0.174.0. |
| | `PermissionRequest` | as above | captured payloads retained on 0.148.0 and 0.174.0 |
| | `PreCompact`, `PostCompact` | as above | captured payloads retained on 0.148.0 only (the `-auto` pair) |
| | `PreModelRequest` (and `PostModelRequest`, which the adapter declines) | as above | captured payloads retained on 0.175.0 (`fixtures/codex/0.171`). The probe's payload-key survey (`.capture/codex-model-request/README.md`, "Compaction") lists `model` on both events from 0.164.0 through 0.175.0, 0.171.0 to 0.174.0 included, without retaining those payloads. |
| | `Interrupt` (no portable event; ADR-0044 proposes one) | as above | captured 0.175.0 (`.capture/interrupt`) |
| | `SubagentStart`, `SubagentStop` | as above | schema-derived fixtures only. Declared on both in the 0.174.0 snapshot. |
| | `SessionEnd` | none | captured absence on 0.148.0 and 0.175.0. The 0.174.0 snapshot declares no `model` there either. |
| GitHub Copilot CLI 1.x | none captured | none | No committed payload carries a model key. The 1.0.122 snapshot's `BaseHookInput` declares none. |
| OpenCode 1.x | `chat.message` (`prompt.before`): `input.model` | `{providerID, modelID}` (`{"providerID":"drift","modelID":"hooknostic-playback"}`) | captured 1.18.32 (Windows) and 1.18.33 (Linux drift lane). Declared optional in `@opencode-ai/plugin` 1.19.6. |
| | `experimental.chat.system.transform` (`model.request.before`): `input.model` | declared as the full `Model` object | **constructed**: the fixture's `input.model` is type-derived. Its probe recorded only a summary (`fixtures/opencode/1.18/README.md`). |
| | tool callbacks, bus events | none | none captured, none declared |
| OpenCode 2.x | `context` callback (`model.request.before`): `event.model` | `{id, providerID}` (`{"id":"hooknostic-playback","providerID":"playback"}`) | captured 2.0.17 (Windows), 2.0.22, 2.4.1 and 2.4.6 (Linux) |
| | `title` and `generate` callbacks (`model.request.before`): `event.model` | as `context`, with `variant` on `generate` (`"default"`) | captured 2.0.17 only |
| | `compaction` callback: `event.model`. The shim runs it as `model.request.before` and as `context.compact.before` (`packages/adapter-opencode/src/v2/shim.ts`, the `compaction` registration), so one payload feeds both portable events | as `generate` | captured 2.0.17 only |
| | `session.compaction.ended` (`context.compact.after`): `event.data.model` | as `generate` | captured 2.0.17 |
| | a child's `session.created` (`agent.start`): `event.data.model` | as `generate` | captured 2.0.17 in `session-created-child`. But `subagent-start`, also a 2.0.17 child's `session.created`, carries no `model` and no `permissions`, and neither does the child's `session.created` in `subagent-stop/events-2.3.0.jsonl`. When the key is sent is not established. |
| | `session.step.started` (no portable event): `event.data.model` | as `context` | captured 2.0.17 and 2.3.0 (`fixtures/opencode/2.0/subagent-stop`). It is a separate bus event. The execution terminal events that decode as `turn.stop` and `agent.stop` carry no model of their own, and decision 3 forbids carrying one over from an earlier step. |
| | prompt, tool, permission, root `session.created`, execution terminal events | none | none captured |
| Pi 1.x | `before_agent_start` (`prompt.before`): `event.systemPromptOptions.model` | `{id, name, provider}`, strings | captured 1.10.0, Windows and Linux, the Linux run in harness-watch run 49413878041 (`fixtures/pi/1.3/before-agent-start*-1.10.*`, with their `.enrichment.json` files, merged in #409). Declared optional in 1.10.0's `system-prompt.d.ts` (schema-derived). The changelog adds it in 1.9.1 (doc-derived); 1.9.x is not captured. |
| | the extension context (`ctx`) | not established | The shim serializes only `cwd` and `mode`, and no capture records a model on `ctx`. |
| Pi 0.84 | none | none | not captured, and earlier than the 1.9.1 changelog entry |

A key list shows that a build sent the key. It does not show the value, so
it cannot back a canonical fixture, which ADR-0027 requires for each rated
cell. Where only a key list exists in a profile's range, the gap below is a
missing retained in-range value, not an unobserved key.

The model also appears where it is not the event's own:

- Pi's `session_before_compact` branch entries and the shim's
  `agent_settled` enrichment record each past message's `model` and
  `provider` (captured). That is history, not the model reporting this event.
- Claude's `Agent` tool input has a `model` argument (declared). That is a
  tool argument, which stays in `tool.input`.

### What the values do and do not establish

- **The value is the harness's string.** Claude's captured value is the
  `--model` name the drive passed. Whether Claude reports an alias such as
  `sonnet` as given, or resolved to a full id, is not established. Codex's
  loopback captures report the model name the drive configured.
- **The model of a request may not be the session's.** OpenCode 2.x has
  separate `title`, `generate` and `compaction` callbacks, and its 2.4.5
  declarations resolve a model per request kind
  (`session.experimental.model.resolve`, `kind: "compaction" | "generate" |
  "primary" | "title"`). OpenCode 1.x declares an
  `experimental.provider.small_model` hook. In every capture all requests used
  the one loopback model, so whether a title request reports another model is
  not established. Nothing promises that the model an event reports is the one
  the session's next turn will use.
- **The model can change mid-session.** Pi's changelog says 1.10.0 fixed
  `before_agent_start` reporting the model of the last reload, not the current
  one, after a model switch (doc-derived). Claude declares `PreModelSwitch` and
  `PostModelSwitch` events, pi a `model_select` event, and OpenCode 2.x a
  `session.model.selected` bus event (declared, none mapped). No capture has
  driven a switch on any harness.
- **The provider is a second id, not part of the model's.** OpenCode and pi
  state the provider apart from the model id. A model id alone can be
  ambiguous there: the same id can be configured under two providers.
  Claude Code and Codex state no provider.

## Options

### Placement

**(P1) `session.model`.** The session block holds `id` and `cwd`. But the
value is per event, and per request on OpenCode, as above. `session.cwd`
became "the directory the harness reports for this event" only after
captures showed it moving (ADR-0045), and the owner left `session.root` out
because no value met a session-scoped promise. Putting a per-event value in
`session` repeats the first mistake. Promising it is the session's would meet
the second objection: no harness's value is shown to be the session's.

**(P2) A top-level `model` on the envelope, beside `correlation`.** One
optional field on `BaseHookEvent`, meaning "the model the harness reports on
this event". It is registered per event under ADR-0027, as the correlation
ids are, so each event's rating is separate: `tool.before.model.id`,
`turn.stop.model.id`, `model.request.before.model.id`. No event-relative path
starts with an event name, so `canonicalField` and `fieldPath` stay
unambiguous.

**(P3) Per-event fields** such as `tool.model` on tool events only. The
harnesses send the value on different events: Codex on nearly all, pi on one.
A per-event name would be one field in several places.

**(P4) `harness.model`.** Not every `harness` field is fixed for the
process: `harness.nativeEvent` varies per event, so a per-event value would
not be out of place there. And the model is something the harness reports,
which suits a block of harness facts. But the block identifies the harness:
which adapter (`id`), which build (`version`), and which native event fired
(`nativeEvent`). All three describe the harness itself. The model is
configuration the harness is running, often chosen by the user or a request
kind, and it can change without the harness changing. Putting it there
blurs "which harness sent this" with "what it was running".

### Value

**(V1) A string: the model id.** Claude and Codex map directly. Pi takes
`id`, OpenCode 1.x `modelID`, OpenCode 2.x `id`. The provider is not lost:
it stays in `raw`, and a later sibling field such as `modelProvider` could
normalize it without changing the string's type. It is the shortest form for
the two harnesses that state no provider.

**(V2) `{ id: string; provider?: string }`.** `id` as in (V1). `provider` is
the harness's provider id, only where the event states one: pi's `provider`,
OpenCode's `providerID`. Absent on Claude Code and Codex. Each sub-field is
its own ADR-0027 field, so a target rates `model.id` and `model.provider`
separately. Its advantage over (V1) is that it keeps the two identifiers the
harness reports together, under one name, where a model id alone can be
ambiguous across providers.

**(V3) The native object, verbatim.** Not portable. A hook would branch on
the harness to read it, and that is what `raw` is for.

**(V4) A joined `provider/id` string.** It synthesizes a value no harness
sent, and a separator that may occur in either part.

Pi's `name` is a display name, OpenCode 2.x's `variant` a configuration
selector. Both stay in `raw` under every option.

## Decision

1. **Placement: (P2).** `BaseHookEvent` gains an optional top-level
   `model`. It means the model the harness reports on this event, and only
   that. It does not promise the session's model, the model of the next
   request, or the model that produced a tool call's arguments, unless a
   harness's evidence says so.
2. **Value: (V2).** `model: { id: string; provider?: string }`. Both are the
   harness's strings, copied verbatim: never trimmed, lowercased, resolved
   from an alias, mapped to a vendor's canonical id, or joined. `id` is
   required when `model` is present. A harness that states a provider without
   an id gets no `model`.
3. **Filled only where the native event carries it.** An adapter sets
   `model` from that event's own payload. It never copies a value seen on one
   event to another (ADR-0002 makes that impossible for command hooks anyway,
   and an in-process shim must not do it either), never reads the harness's
   configuration, and never asks the host. Every rating is therefore `exact`.
   Enrichment (pi's `ctx`, an OpenCode client call) is left to a later
   decision (decision 12).
4. **Absence carries no meaning beyond "not reported".** An absent `model`
   says the harness did not send one on this event, or that the adapter has no
   captured evidence for the event. It does not mean the model is unknown to
   the harness, unchanged since the last event, or the same as on another
   event. That is the documented fallback-to-raw signal (AGENTS.md:
   normalization is additive). `event.raw` keeps every native key, including
   `context_window`, `name` and `variant`.
5. **Mid-session changes are per event.** Each event reports what the harness
   said at that moment. Hooknostic does not track switches, and adds no
   switch event here: Claude's `PreModelSwitch`/`PostModelSwitch`, pi's
   `model_select` and OpenCode 2.x's `session.model.selected` stay unmapped.
   A build documented to report a stale model after a switch is not rated.
   Pi 1.9.x is such a build, by its changelog, and that value may be wrong
   with nothing in the event to tell (ADR-0045's rule).
6. **Ratings and evidence.** The fields are registered per event in
   `OPTIONAL_EVENT_FIELDS`, as `model.id` and `model.provider`. A profile
   rates a field `exact` only on a range containing a build where a captured
   payload of that native event was retained with the key's value, and the
   rating cites that record (ADR-0043 decision 2). A key list without values,
   type-derived, schema-derived, declared, doc-derived and constructed
   evidence supports no rating. Each rated cell needs a canonical fixture
   (ADR-0027 decision 2).

   Where several native sources decode to one portable event, the decoder
   sets the field only from a source with such a payload in the range, and
   the rating's rationale names those sources. That is ADR-0045's rule for
   partial availability: a rating states the fidelity of the value when the
   decoder sets it, and its rationale says when it is set. The first ratings:

   | Family and range | `model.id` rated on (native source) | `model.provider` |
   | --- | --- | --- |
   | Claude Code, from 2.1.347 (decision 11) | `tool.before`, `tool.after`, `turn.stop` | not rated |
   | Codex `>=0.140 <0.171` (retained 0.148.0, 0.156.1) | `session.start`, `prompt.before`, `tool.before`, `tool.after`, `permission.request`, `context.compact.before`, `context.compact.after`, `turn.stop` | not rated |
   | Codex 0.175.0, the `tool.cwd` profile (retained 0.175.0) | `session.start`, `prompt.before`, `tool.before`, `tool.after`, `turn.stop`, `model.request.before` | not rated |
   | Codex from 0.171 except 0.175.0 (retained 0.174.0) | `tool.before`, `tool.after`, `permission.request` | not rated |
   | Copilot | none | none |
   | OpenCode 1.x `>=1.10 <2` (retained 1.18.32, 1.18.33) | `prompt.before` (`chat.message`) | `prompt.before` |
   | OpenCode 2.x `>=2.0.17 <2.0.29` (retained 2.0.17, 2.0.22) | `model.request.before` (`context`, `title`, `generate`, `compaction`), `context.compact.before` (`compaction`), `context.compact.after` (`event`: the `session.compaction.ended` bus event) | the same events and sources |
   | OpenCode 2.x `>=2.0.29 <2.2.0` | none: no payload retained in range | none |
   | OpenCode 2.x `>=2.2.0 <3` (retained 2.4.1, 2.4.6) | `model.request.before` from `context` only | the same |
   | Pi from 1.10.0, a new split of `>=1 <2` (retained 1.10.0) | `prompt.before` (`before_agent_start`) | `prompt.before` |

   A source in parentheses is named as the decoder emits it in
   `harness.nativeEvent`. The other rows have one source per portable event,
   emitted as the hook's own name: Claude's and Codex's PascalCase hook
   names (`PreToolUse`, `PreModelRequest`, …), OpenCode 1.x's
   `chat.message`, and pi's `before_agent_start`. OpenCode 2.x emits a
   callback's name (`context`, `compaction`) for callbacks, but `event` for
   every bus event. So its `context.compact.after` source is `event`, and the
   rationale names the bus event behind it.

   On OpenCode 2.x `>=2.2.0 <3`, the `title`, `generate` and `compaction`
   callbacks stay unfilled, so `model.request.before` carries no `model` when
   one of them dispatches it, and `context.compact.before` carries none at
   all, until a payload of each is retained in that range.

   Candidates, absent until a payload with the value is retained in the
   profile's range:

   - Claude Code: `permission.request`, `agent.stop` and `session.start`.
   - Codex: `agent.start` and `agent.stop` on every profile.
   - Codex: compaction on every build from 0.171. No payload is retained there.
   - Codex: `permission.request` on 0.175.0. Its fixture README says 0.175.0
     sent the same keys, but no payload was retained.
   - Codex on `>=0.171 <0.175.0 || >0.175.0 <1`: `session.start`,
     `prompt.before` and `turn.stop`. `.capture/codex-tool-cwd`'s key lists
     record the key on 0.174.0, without a value.
   - Codex on `>=0.171 <0.175.0 || >0.175.0 <1`: `model.request.before`.
     `.capture/codex-model-request`'s key survey records the key on 0.171.0
     to 0.174.0, without a value.
   - OpenCode 1.x: `model.request.before`, whose fixture is constructed.
   - OpenCode 2.x: `agent.start` on every profile.
   - OpenCode 2.x on `>=2.0.29 <2.2.0`: every event.
   - OpenCode 2.x on `>=2.2.0 <3`: the `title`, `generate` and `compaction`
     sources, above.

   On the `agent.*` events a capture must also show whose model it is, the
   parent's or the child's, before the field is rated there ("Capture
   plan", below).
7. **Dispatch and schemas.** The SDK's strict `baseHookEventSchema` gains
   `model`. `hooknostic dispatch` accepts a stated `model.id` or
   `model.provider` only on an event whose field the target rates, as
   ADR-0027 decision 6 has it, and refuses a `model` without an `id`. A
   rewrite never touches `model`: it is envelope, not tool input.
   `schemaVersion` stays 1, because the field is additive and optional.

   **A stated native event.** Today dispatch keeps no list of native event
   names. A test may name any nonempty string as `harness.nativeEvent` (the
   SDK schema requires at least one character), and one that names none gets
   `hooknostic.dispatch`, which marks the event as synthetic (ADR-0023). The
   field check reads only the portable event's rating
   (`packages/cli/src/dispatch.ts`, `completeEvent`). Under decision 6,
   though, a rating can cover only some of an event's native sources. On
   OpenCode 2.4.6, `model.request.before` is rated from `context`, and
   `title` is not a source. So the implementation follows this rule:
   - each adapter declares, for each rated `model` field and range, the
     native sources that fill it, as data that `inspect` can print. A source
     is named as the decoder emits it in `harness.nativeEvent` (decision 6's
     table), so a faithful replay of a captured event matches its own
     declaration: OpenCode 2.x's compaction end is `event`, not
     `session.compaction.ended`;
   - when a test states `model` and names a native event, dispatch looks up
     the portable event, the field, the target's range and that emitted
     `harness.nativeEvent`. A name that is not a declared source for them is
     refused, whether the adapter knows it as another source or not at all.
     On OpenCode 2.4.6, a `model.request.before` naming `title` with a
     `model` is refused, and one naming `context` is accepted;
   - when a test names a native event and states no `model`, no source
     lookup is needed, and the name is left as ADR-0023 leaves it;
   - a test that names no native event (`hooknostic.dispatch`) claims no
     source, and is checked against the event's rating alone.

   **A synthetic event.** Decided, as the owner confirmed: a dispatched event
   that names no native event, so that `harness.nativeEvent` stays
   `hooknostic.dispatch`, is accepted on the event's rating alone (the last
   rule above). Two reasons:
   - the field is optional, so a hook already copes with a call that lacks
     it;
   - the `hooknostic.dispatch` marker tells a hook that no harness sent the
     event.

   `tool.cwd` is stricter, and deliberately so. Dispatch derives an
   input-backed directory and refuses one a test states, and it accepts a
   stated envelope-backed one only where the target's classifier gives that
   tool one (ADR-0045). A stated directory is something a hook acts on as a
   path. A model id is a label a hook compares, so a synthetic event may
   carry one wherever the target's rating allows.

   The rejected alternative refused a stated `model` without a named source
   wherever the target's sources for that event are partial, which would
   have made every such test name one.

   **Future work, part of the implementation.** The per-adapter data that
   maps a rated `model` field to its native sources (the first rule) does not
   exist yet. Nothing maps a native event to the fields it fills today: each
   decoder's per-callback knowledge lives in its code. The implementing change
   adds that data, and with it the second rule's refusal of a named native
   event that is not a declared source. *Landed in #412:* each rated `model`
   field lists its native `sources`.
8. **Hooks declare what they read.** A hook that reads the model lists
   `fields: ["model.id"]`, and `HN108` reports a target that never produces
   it. A hook using the value for policy must decide what to do without it.
   It also must not assume a canonical form: the value is whatever the harness
   printed, so a guard keyed on one spelling misses another.

The questions the proposal left open, as the owner answered them:

9. **Placement.** Decided: a top-level `model` (P2), not `session.model`
   (P1). (P2) states what the value is, a per-event report. (P1) would
   promise a session scope that OpenCode's per-request callbacks and pi's
   switches contradict.
10. **Value shape.** Decided: `{ id, provider? }` (V2), not a plain string
    (V1). It keeps the model id and the provider that OpenCode and pi state
    together, as the harness reports them.
11. **Claude's lower bound.** Decided: Claude Code is rated from 2.1.347,
    where the key is captured; it is captured absent on 2.1.337. The bound
    moves down to 2.1.345, the build the CHANGELOG names, only after a
    loopback playback capture on 2.1.345, which costs no model credits.
12. **Enrichment.** Decided: not now. Only the event's own payload fills the
    field (decision 3). Each other source, such as pi's `ctx`, would need a
    capture of what it holds on each event.
13. **OpenCode's title and compaction requests.** Decided: if a capture shows
    one of them reporting a model other than the agent's, the field is still
    right, because it is that request's model. The difference is explained in
    the rating's rationale, not in this record, as `session.cwd`'s
    per-harness meaning is explained beside the field.

### Out of scope

- **The context window.** By owner decision there is no field for it now.
  Claude's `context_window.context_window_size` stays in `raw`. Nothing in
  (V2) prevents adding it later, under a record of its own.
- **Model metadata:** display names, variants, reasoning effort (Claude's
  `effort`), token usage, cost. They stay in `raw`.
- **A portable model-switch event**, and any per-session model state.
- **Interpreting the id:** families, vendors, aliases, capability tables.

## Consequences

- A hook reads `event.model?.id` on every harness that sends a model, without
  `raw`, and learns from `HN108` at build time which targets never do.
- Codex gains the widest coverage at once. Its captured payloads carry the
  key on every mapped event except `session.end` and the two subagent events,
  whose fixtures are schema-derived. Not every profile's range has a retained
  value yet. OpenCode and pi gain the provider beside the id. Copilot gains
  nothing until a captured payload carries a model.
- Existing canonical fixtures change wherever the decoders start setting the
  field: most Codex canonicals, OpenCode 2.x's request and compaction
  canonicals, OpenCode 1.x's `chat-message`, Claude's `*-model` canonicals,
  and pi's `before-agent-start-1.10` and `before-agent-start-isolated-1.10`
  canonicals. That is additive.
- Claude's and pi's profiles split at the build where the key starts, as
  Codex's did for `tool.cwd` (ADR-0045). The contract suite holds each rated
  cell to a fixture. *Not so as implemented:* the profiles do not split, and
  each rating names the builds it holds for instead (2026-12-15 amendment, (a)).
- The field's meaning stays narrow on purpose. A hook that needs "the
  session's model" or "the model of the next request" has to read `raw`, and
  be content with what its one harness promises.

## Alternatives considered

- **(P1) `session.model`.** Rejected above: the value is per event and per
  request, and no harness's value is shown to be the session's.
- **(P3) and (P4).** Rejected above.
- **(V1) a plain string.** Simpler, and enough on Claude Code and Codex. The
  provider three families state would stay in `raw`, and a later sibling
  field could normalize it without changing the string's type. Its cost is
  that the two identifiers the harness reports together would sit apart. It
  was the main alternative, and the owner chose (V2) (decision 10).
- **(V3) and (V4).** Rejected above.
- **Filling the field from configuration or the host** (Codex's
  `config.toml`, an OpenCode client call, pi's `ctx.model`). That would be
  `emulated` at best, with no capture showing the value matches what the
  harness used, and it would put a value on events whose payload never
  carried one.
- **Waiting for more harnesses.** Five families already send it, and the
  first ratings rest on captured payloads in each. The rest follows
  ADR-0027's per-target rating.

## Capture plan

A plan, not a decision: the order in which the proposal recommended the
captures that bear on the candidates, kept as it was. Each lands through the
harness-capture skill. A capture supports a new rating only when it meets
decision 6: a retained payload of that native event, in the profile's range,
carrying the key's value. It may not. A child session's payload might still
lack the key, and a switch probe might confirm an existing rating without
adding one.

1. Claude's `PermissionRequest` and `SubagentStop` over the loopback model,
   each showing whose model a subagent's event reports, and a loopback
   capture on 2.1.345 for decision 11.
2. Codex's `SubagentStart` and `SubagentStop`, which have only
   schema-derived fixtures.
3. OpenCode 2.x's child `session.created`, to establish when it carries
   `model`.
4. OpenCode 1.x's `experimental.chat.system.transform`, whose fixture is
   constructed.
5. Retained in-range payloads where a range has only key lists or nothing
   today: Codex's session, prompt, stop and model-request events on a build
   from 0.171 other than 0.175.0, Codex's compaction pair from 0.171, and
   OpenCode 2.x's `title`, `generate` and `compaction` callbacks from 2.2.0.
   Each is one more loopback run that keeps the payloads.
6. A model switch on pi 1.10, Claude and Codex, to confirm that each event
   reports the model current at that moment.

## Not established

- Whether Claude reports a `--model` alias as given or resolved, and what
  `SessionStart` carries "when known".
- Whose model a subagent's events report, on any harness.
- Whether any harness reports a model switch on the next event, except pi
  1.10.0 by its changelog.
- Whether OpenCode's title and compaction requests report a model other than
  the agent's.
- A model on any Copilot hook: no surveyed payload carries one.
- Pi 1.9.x's key, captured on no build.

## Amendment, 2026-12-15: field-local scopes, and Codex 0.177.4's approvals

This amendment records how the change that lands the field applies decision
6. It decides nothing new: each point below follows from decision 6 and
ADR-0043 decision 2 as written above.

**(a) A model rating carries its own range within its profile, instead of a
profile split.** Decision 6's table, and the Consequences above, expected
Claude Code's and pi's profiles to split where the key starts (at 2.1.347 and
1.10.0). The implementation does not split them. A split had two costs, both
outside this record's scope:

- a target range that reached both halves with an explicit prerelease bound,
  such as one starting at a 2.1.346 or 1.9.9 prerelease, could no longer be
  proved covered, so a target that built before failed with HN203;
- each capability rating's evidence must cite a record of its own profile
  whose build lies in that profile's range (ADR-0043 decision 2), so the later
  half's existing capability cells lost every citation to an earlier build.

Instead, a model rating may name the builds it holds for inside its profile
(`FieldEntry.range`), and the profile itself, its capabilities and its other
fields keep their full range and evidence. The rule a target resolves by: for
each profile the target's range intersects, the target's builds within that
profile must be proved to lie inside the rating's range; where that cannot be
proved for any intersecting profile, the field is unrated for the target. A
target range that admits a prerelease leaves `model` unrated, and so does one
reaching earlier builds of the profile; either still builds as before, without
`model`.
Claude Code is rated from 2.1.347 and pi from 1.10.0 this way, and Codex's
session, prompt, stop and model-request events are rated on 0.175.0 alone
inside the profile that also holds 0.177.4 for `tool.cwd`: the table rates them
from 0.175.0's retained payloads, and 0.177.4 retained none.

**(b) Codex 0.177.4's `permission.request` stays unrated.** 0.177.4 is a build
of the table's "from 0.171 except 0.175.0" row, which rates
`permission.request` from 0.174.0's retained payload. But decision 6 rates a
field `exact` only on a range containing a build where a payload of that native
event was retained with the value, and the rating cites that record, which
must be a record of the rating's own profile. 0.177.4 shares a profile with
0.175.0, not with 0.174.0, and no 0.177.4 PermissionRequest was retained, so
the rating does not hold there. A retained 0.177.4 PermissionRequest carrying
`model` would qualify it. Its tool events stay rated: 0.177.4's own PreToolUse
and PostToolUse payloads were retained with the value.
