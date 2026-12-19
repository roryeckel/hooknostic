# Decision 0027 — Hooks declare the optional event fields they read

**Status:** Accepted — 2026-09-28; amended — 2026-12-18 · Referenced from code and docs as **ADR-0027**
**Builds on:** ADR-0001 (capabilities are separate from events), ADR-0022 (shortfall
policy), ADR-0023 (dispatching portable events).

**In short:** an optional event field such as `turn.stop`'s `lastMessage` or
`correlation.turnId` is rated per target, like a capability. A hook lists the ones it
reads in `fields`. A target that cannot produce a listed field exactly reports
`HN108`, which fails the build when the field is never produced, unless the author
accepts it by id. `hooknostic dispatch` refuses a field the target's decoder never
produces.

## Context

The canonical event marks a field optional when some harness may not supply it
(`events.ts`: "adapters must not invent IDs"). Nothing said *which* harness. Claude
Code and Codex fill `turn.stop.lastMessage` from `last_assistant_message` and
`correlation.turnId` from `prompt_id` / `turn_id`. Both OpenCode decoders set
neither, on any event: OpenCode 1.x decoded `session.idle` into a bare `turn.stop`,
and OpenCode 2.x did the same with `session.execution.succeeded`. The omission was
accidental. No profile note, TODO or ADR recorded it.

So a hook that summarized each turn's last message compiled, checked and built
clean for OpenCode, and received `undefined` there on every turn. Capability
analysis could not see it: capabilities are behaviours (can the hook block, add
context, prevent a stop), and reading a field is none of them. No diagnostic code
covered fields. `hooknostic dispatch` accepted the same optional fields on every
target, so a consumer's test dispatched a `turn.stop` with a `lastMessage` to its
OpenCode target and passed, although no OpenCode decoder could ever produce one.
That contradicts ADR-0023's rule that a test cannot hand a hook an event its
harness never would.

Fixing OpenCode's decoders fixes this instance. The class survives it: the next
field one decoder omits would pass the same tests.

## Decision

1. **A registry of optional event fields.** Each event's optional payload fields
   (`session.start.how`, `session.end.reason`, `tool.error.error.message`,
   `context.compact.before.trigger`, `agent.start.agent.id` and `.agent.type`,
   `agent.stop.agent.id`, `.agent.type` and `.lastMessage`, `turn.stop.lastMessage`)
   and its correlation ids (`<event>.correlation.turnId`, `.agentId`,
   `.parentAgentId`, and `.toolCallId` on tool-scoped events) have stable ids,
   `ALL_EVENT_FIELD_IDS` in the SDK. Ids are event-scoped for the same reason
   capability ids are: Claude Code sends `prompt_id` on every event except
   `SessionStart`. Required fields (`prompt`, `tool`, `session.cwd`) and
   `session.id` are not in it.
2. **Profiles rate fields.** A capability profile carries a `fields` matrix beside
   `matrix`, with the same `{ level, rationale }` entries. `exact`: the native event
   carries the value. `emulated` or `approximate`: the adapter derives it by other
   means, with a rationale saying how it can differ. Absent: the decoder never sets
   it. Several profiles resolve to the least capable level, as capabilities do. The
   contract suite holds the matrix to the fixtures: every registered field a
   canonical fixture carries must be rated, and every rated field must be carried by
   some fixture.
3. **Hooks list the fields they read.** `hook("turn.stop", { fields: ["lastMessage",
   "correlation.turnId"], … })`. Keys are event-relative or full ids, canonicalized
   by `hook()` as capability keys are. It is a list, not a map of requirement levels:
   every registered field is already optional in the event's type, so the handler
   already copes with its absence. What differs is the target, and ADR-0022's
   acceptance by id already speaks per target.
4. **One shortfall, `HN108`.** For each declared field on each target where the
   hook's event is observable, a level below `exact` is reported:
   - never produced (absent): **error**;
   - `emulated` or `approximate` below `compatibility.minimum`: the severity of
     `compatibility.onBelowMinimum`;
   - otherwise: **info**.

   An accepted instance is reported as info whatever its level. The build report
   records every instance under the target's `fields`, with its qualified id, its
   level and whether it was accepted. A hook whose event is unavailable on a target
   gets HN202 and no field diagnostics.
5. **Acceptance by id.** `compatibility.accept` lists qualified ids,
   `<adapter>:<event>.<field>`, such as `"opencode:turn.stop.correlation.turnId"`. The
   global and per-target lists add up. An id that names no configured target's
   adapter, or a field no profile of that adapter rates below `exact`, is an HN501
   error, so a typo cannot silently accept nothing. Every profile of every version
   family counts, at either scope, as ADR-0022 has it for components: an accepted
   id may belong to a range the target does not cover yet. The option lives in
   `compatibility` rather than `components.accept` because a hooks-only build has
   no `components`, and because it extends the hook-fidelity policy that
   `minimum` and `onBelowMinimum` already set.
6. **Dispatch refuses what the decoder never produces.** A dispatched event that
   carries a registered field its target leaves absent is rejected, naming the
   field. `emulated` and `approximate` fields are accepted: the decoder can
   produce them.
7. **A declaration is also a request.** An in-process adapter may do per-event work
   to produce a field, such as a request to the host or a buffer of streamed
   events. It may skip that work when no hook applying to the target declares the
   field, so on such a target an undeclared read can be absent where the profile
   rates the field. What it gathers reaches the decoder beside the native
   envelope, never inside it: `event.raw` stays what the harness sent, so a hook
   that declared nothing is not handed a session's history. Command targets
   decode the whole payload either way.
8. **Undeclared means unchecked.** A hook without `fields` gets no field diagnostics
   and no warning. Nothing can see which fields a handler reads, and most hooks
   read none, so a warning on every hook that declares nothing would be noise.

The first ratings: Claude Code and Codex rate what their captured fixtures carry.
OpenCode 1.x reads the session's messages through the plugin client at
`session.idle` to produce `turn.stop.lastMessage` and `turn.stop.correlation.turnId`
(`emulated`), and takes `prompt.before.correlation.turnId` from the created user
message (`exact`). OpenCode 2.x buffers the `session.text.ended` events of each
execution from its event subscription for `lastMessage`, and remembers the prompt
hook's `messageID` for `turnId` (`emulated`). Each rests on a live capture recorded
in the profile.

## Consequences

- A hook that reads an optional field states it, and a target that cannot supply it
  fails the build or says how it differs. The consumer case above now reports
  `HN108` on any target that leaves `lastMessage` absent.
- Adding a field to the registry is a vocabulary change: it needs every profile's
  rating, from captured evidence, and a fixture per rated cell.
- A consumer test that dispatched a field its target never produces now fails, as
  ADR-0023 intended. The fix is to drop the field from that target's test event.
- Declaring nothing keeps today's behaviour, including silent absence.
- `hooknostic inspect` and the generated harness support page list each target's
  field ratings, so the answer to "does this harness send X" has one home.

## Alternatives considered

- **Fields as capability ids** (`turn.stop.lastMessage.read`). Capabilities license
  effects and carry requirement levels. A read licenses nothing, and folding fields
  in would multiply the capability registry by events and fields.
- **Requirement levels per field.** Declaring a field optional would switch the check
  off on every target at once. Acceptance names one target and one field.
- **Narrowing the handler's event type to the declared fields**, so an undeclared
  read fails to compile, as an undeclared effect does. That is the strongest form,
  but it breaks every existing read of an optional field, including the tutorial's
  `event.reason`, and still cannot see reads through `raw`. It can follow later with
  a migration path.
- **Tracking reads at runtime** with a proxy over the event. It costs every dispatch
  in production, and a proxy changes what handlers observe (identity, cloning).
- **Only fixing the OpenCode decoders.** It fixes this field, not the class.

## Amendment — 2026-12-18: a command target may gather beside its payload

Decision 7 ends "Command targets decode the whole payload either way". That
was true while every field a command target rated was in its payload. GitHub
Copilot CLI's `agentStop` payload carries no message text. It names a file,
the session's event log (`transcriptPath`, or `transcript_path` in the
PascalCase format), and that file holds the turn's messages.

So a command target may also do per-event work beside its payload to produce
a field, under decision 7's rules for an in-process adapter:

- **Only when asked.** The generated hook process reads the file only when a
  hook that applies to the target declares the field, and only where the
  target's range rates it. An undeclared read is absent, and a plugin that
  declares nothing pays neither the read nor its wait. (2026-12-19: the build
  asks this of the hooks it compiles and hands the hook process its answer;
  see "The build's gate" below.)
- **Beside the envelope.** What the shim reads reaches the decoder beside the
  payload, never inside it. `event.raw` stays the payload as the harness sent
  it, and the decoder stays the one producer of the field.
- **Bounded, and fail open.** The work has a fixed bound on its waits and on
  the bytes it reads. A file that is missing, unreadable, malformed or not yet
  written costs the field alone: the exit code, the reply and every other
  field are as they were. If decoding what was gathered throws, the event
  decoded from the payload alone is dispatched.
- **Budgeted.** The build adds the bound to the native deadline of the event
  that may wait, and only where it may (ADR-0039, 2026-12-19 amendment). The
  wait is not taken from a handler's budget or from the process allowance.

Copilot's `turn.stop.lastMessage` is rated `emulated` this way, in every
profile. What the capture showed (`.capture/copilot/README.md`, "Stop
transcript"; 1.0.101 to 1.0.129, Windows and Linux, a loopback model):

- **The file is usually written about 100 ms behind the hook.** On Windows,
  in 604 of the 609 stops whose hook did not delay, the read came too early,
  47 to 98 ms after the payload's timestamp: 508 found the file without the
  turn's final message, and 96 found no file. The stop's own events were
  readable 101 to 130 ms after the timestamp. The other 5, read at 113 to
  167 ms, held them. On Linux the hook starts sooner, and a read made at once
  came from 19 ms: 580 of 601 such reads were too early, and the other 21,
  read at 102 to 149 ms, held the events. No first read before 100 ms held
  them on either platform: the latest without them came at 98 ms and the
  earliest with them at 102 ms. They were readable from about 100 ms, and
  only at 150 to 171 ms in four Linux TUI stops run beside other work.
- **An early read is wrong, not merely short.** The last assistant text then
  in the file was an earlier step's, the previous prompt's, the reply a
  blocked stop was blocked on, or a subagent's.
- **One event marks the stop, and its links name the message.** A
  `hook.start` records each stop, with the payload's timestamp, session and
  agent in it. Its `parentId` was the id of an `assistant.turn_end` of the
  same agent, and that event's `parentId` the id of the agent's final
  `assistant.message`: at all 729 such events on Windows and all 721 on
  Linux. Once a read held the `hook.start`, nothing more was appended while
  the hook ran.
- **A stop's `hook.end` comes after its hooks.** Each `hook.start` had one
  `hook.end`, tied by `data.hookInvocationId`, written once every entry of the
  stop had run. No read a hook made held its own stop's (3,707 reads, a
  second entry's 64 among them), and every earlier stop of the same agent in
  a read had its `hook.end` there.
- **A real model changed none of it.** Against `halogen-qwen3.8-flash-next`
  on an OpenAI-compatible endpoint, completions wire, streaming (32 stops;
  1.0.101, 1.0.110 and 1.0.129 on Windows, 1.0.129 on Linux), each
  `assistant.message` was first seen whole, after its stream ended, and
  the file did not change while a step streamed, for up to 56 s. (2026-12-19:
  this said "written once". The runner sampled the file every 20 ms, which
  shows that no read found a message in part, not that Copilot made one
  physical write of it.) All 32
  immediate reads lacked the stop's events, which were readable at 102 to
  114 ms. The linked message was the reply `-p` printed in every stop, and
  reasoning stayed in `reasoningText`.

**The rule is the links.** The shim waits for that `hook.start`: the last one
that states the payload's timestamp, session and agent. One whose invocation
has already ended is an earlier stop's, and the read is not settled. The
message is then the `content` of the `assistant.message` the `hook.start`
links to through its `assistant.turn_end`, and nothing the links do not reach
is read as the message. Any break is no message: a missing id, another kind
of event, another agent's, a line that does not parse where a linked event
should be, a linked event before the bytes read. An earlier form of the rule
scanned back from the `hook.start` to the agent's last finished model step.
With the final step's `assistant.turn_start` deleted from the captured
transcripts, that scan walked into the step before and answered with its
text; the links answer with the stop's own message or with none.

**Note, 2026-12-19: four things the rule gained after a second review.** The
review built inputs, none of them a captured shape, that the rule as written
above answered with an earlier stop's or an earlier prompt's text. The rule
now also holds these, and the paragraph above stands with them added:

- **What follows the `hook.start` is read whole.** Every line after it is
  parsed, not only those that mention `hook.end`. The read is not settled
  while a line there is not a JSON object, or while the file ends inside a
  line: a `hook.end` half written, or written with an escape in its type or
  its invocation id, had let an ended stop's marker through. In all 3,803
  kept reads the text ended with a newline and every line parsed, and in the
  2,770 that held a marker it was the last line. For the same reason the
  read is not settled where the stopping agent has gone on after the marker
  (a `user.message`, `assistant.turn_start`, `assistant.message` or
  `assistant.turn_end` of its own): that stop is over even if its `hook.end`
  is missing.
- **The two linked events state one `turnId`.** Both must state it, a string,
  and the same. The rule had compared them only where both stated one; every
  captured pair states both (those 2,770 reads).
- **Nothing newer of the agent lies between the message and the
  `hook.start`.** A `user.message`, an `assistant.turn_start`, another
  `assistant.message` or `assistant.turn_end` of the stopping agent there,
  or a line that is not a JSON object, means the links lead back past a
  newer prompt or reply: no message. Other agents' events and hook events
  there are passed over, as a policy: in the captures the linked turn end
  was the only line between the two, in all 2,770 reads.
- **One read is judged within a budget of parses.** A line is parsed only if
  it begins with `{` and ends with `}`, and one call parses at most 2,048
  lines over everything it does. Spent before a marker is accepted, the read
  is not settled; spent after, it is settled with no message. A captured
  read costs three. Without it the cost followed whatever the file held: a
  mebibyte of short lines that mention `hook.start` and `agentStop` was
  52,428 parses.

Replayed over the 3,803 kept reads, the rule so amended gave the answer it
gave before on every one.

**Note, 2026-12-19: the read is the file as it stood, or nothing.** A read
that ends short of the size it was told hands on no text; nor does one after
which the file is smaller, or the same size with another modification time.
A file that only grew is accepted, the log being appended to. None is a
captured case.

**The build's gate (2026-12-19).** "Only when asked" was checked in the hook
process alone, of the plugin as it loads there, while the deadline was sized
at build time from the plugin as the build evaluated it. A plugin whose
hooks differ between the two could wait a second nobody budgeted. Both now
come from one decision made at build time, from the hooks the build compiles
(`ShimEntryOptions.hooks`): the target's range rates the field and a hook
that reaches the `agentStop` entry declares it. Where it holds, the entry's
deadline has the second and the hook process is told it may wait; it then
waits only if the loaded plugin declares the field too, and only when the
entry was not registered for another event (a payload that states `Stop` is
a `turn.stop` under any entry, and the `agentStop` entry is the only one
budgeted). A shim bundled without the build's hooks never waits.

**The bound.** The shim looks every 20 ms, reads at most the file's last
mebibyte, and starts no wait once 1 s has passed since its first look. A look
under way at that moment is finished, a timer that fires late is not cut
short, and one last look is made, which reads the file whatever its size and
time say. A filesystem call that stalls is not bounded. The shim cannot read
`runtime.processAllowanceMs` (ADR-0039), so the bound is a constant, and the
generator adds that same constant to the `agentStop` entry's `timeoutSec`
when a reaching hook declares the field and the target's range rates it.
What Copilot does to an `agentStop` hook that outlives its `timeoutSec` is
not captured.

(2026-12-19, to match the reader: the look under way when the bound passes
is itself the last look when it read the file. Only a look that found the
file's size and time unchanged, and so read nothing, is followed by one
more, which reads the file whatever they say.)

Measured through the generated hook (`.capture/copilot/README.md`, "The
dispatcher's looks"), the wait was short on a quiet host: the stop was held
on the first to third look on Windows and the fourth or fifth on Linux, after
at most 82 ms.

The playback lane, whose lifecycle drive asserts one ordinary final reply
against the real binary, passed on Windows and on Linux, on 1.0.101 and
1.0.129.

The file's format is Copilot's own and undocumented. A build that drops the
`hook.start` costs each stop of a declaring plugin the wait and the field; one
whose links do not match is declined; one that keeps the links and changes
what they mean could go undetected. Not established: macOS; a model on
GitHub's own provider, where issue #422's five stops held the final message
at an immediate read, which the real-model runs did not reproduce on that
build (18 of 18 early); a real model on the Responses wire, in the TUI, with
a subagent or after a blocked stop; any other model or endpoint; a host under
load; an interrupted turn; parallel or background subagents; a custom agent;
a stop after compaction; a session longer than two prompts; and builds after
1.0.129, beyond what the scheduled playback verifies. The profile's rationale
says so.