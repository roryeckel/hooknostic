# Decision 0044 — A portable `turn.interrupt` event

**Status:** Proposed — 2026-12-09. Not accepted, and nothing in it is implemented.
**Builds on:** ADR-0001 (capabilities are separate from events), ADR-0016 (the
precedent for a new portable event, and design §6.1's two-harness rule), ADR-0010
(every rated cell needs a scenario), ADR-0023 (dispatch refuses what a target never
produces), ADR-0027 (optional event fields). **Would change:** what `turn.stop` means on
the OpenCode v2 and pi adapters.

**In short:** Claude Code (2.1.335) and Codex (0.150.0) each added a hook that fires when
the main turn is interrupted, and neither sends its Stop event then. OpenCode v2 and pi
report the same moment on their event streams, and Hooknostic currently delivers it to
`turn.stop` hooks there. So `turn.stop` means "the agent finished" on three harnesses
and "the turn ended for any reason" on two. This record proposes a portable
`turn.interrupt` event, observe-only, meaning *the main turn ended before the agent
finished it, because something stopped it*. It also proposes narrowing `turn.stop` to
turns the agent finished, which changes behaviour on OpenCode v2 and pi. Who stopped the
turn is not portable, and no hook can undo an interrupt anywhere. The capture is
`.capture/interrupt`.

## Context

A consumer wants to know when a turn was cut short: to clean up a task the hook started,
to log or audit the interrupt, or to keep a stop gate from fighting the user. Today:

- On Claude Code, Codex and Copilot, `turn.stop` never fires for an interrupted turn:
  their stop events are not sent (captured on 2.1.337, 0.175.0 and 1.0.123).
- On OpenCode v2 the adapter dispatches `turn.stop` for
  `session.execution.interrupted`, and on pi for every `agent_settled`, including
  `aborted: true`. On OpenCode v1 an aborted turn fires `session.idle` twice, so
  `turn.stop` runs twice.
- A `turn.stop` hook that prevents stopping is therefore treated differently by
  harness. OpenCode v2 deliberately posts nothing after an interrupted execution. The pi
  adapter, by source, sends its continuation after an aborted run as after any other, so
  a stop gate would restart work the user just stopped. That is not captured.

### What each harness exposes

Evidence classes: **captured** (observed live, `.capture/interrupt` unless noted),
**source** (read in the harness's source), **types** or **docs** (its published types or
reference), **changelog**.

| Harness | Native surface | Fires when | Fields | What a hook can do | Stop event too? |
| --- | --- | --- | --- | --- | --- |
| Claude Code 2.1.335 or later | `Interrupt` | an interrupt ends the main conversation's turn, "except where the work goes on by itself or Claude Code is exiting" (types). Captured for Esc and Ctrl+C on a pending request, Esc during a tool, Esc on a permission prompt, and a PermissionRequest hook's `interrupt: true` | `source`: `user` \| `session` \| `system`; `reason`: `stop` \| `permission_denied` \| `rewind` \| `other`; optional `via`: `terminal` \| `client`; `prompt_id`, `permission_mode` (captured, types) | nothing: "its output is ignored" (types); a `systemMessage` reached neither screen nor model (captured) | no (captured) |
| Codex 0.150.0 or later | `Interrupt` | a top-level turn is aborted as interrupted, before `TurnAborted` (source). Captured for Esc and Ctrl+C on a pending request and Esc during a tool. Not for a UserPromptSubmit `continue: false` (captured), but yes for a PreCompact `continue: false` (Codex's own test) | `turn_id`, `model`, `permission_mode`, session, transcript, cwd; no cause (captured, source) | a `systemMessage`, shown to the user as a hook line, never to the model (captured); anything else fails the run (source); 1 s default and 3 s maximum timeout (source) | no (captured) |
| OpenCode v2 | `session.execution.interrupted` (bus) | an execution ends interrupted, including a user's permission decline (captured, 2.0.17 to 2.4.6, PR #337) | `sessionID`, `reason`: `user`, or `shutdown` for a decline before 2.4.5 | observe, asynchronously | the adapter dispatches `turn.stop` for it |
| OpenCode v1 | none; `session.error` with `MessageAbortedError` | the processor's interrupt path (source, v1.19.6) | `sessionID`, `error.name` | observe, asynchronously | `session.idle` fires twice (captured, 1.18.25) |
| pi | `agent_settled { aborted }`; `agent_before_settle { outcome }` | a run settles after in-flight cancellation (captured on 1.3.0 by RPC abort; types 1.3.0 to 1.8.0) | `aborted`; `outcome: "aborted"` | observe; `agent_before_settle` may append entries and ask for one more request (types, not captured) | the adapter dispatches `turn.stop` |
| Copilot CLI | none | — (docs; captured on 1.0.123: no hook ran for Ctrl+C on a pending request or a running tool, or Esc on an approval prompt) | `sessionEnd.reason: "abort"` is session-level | — | `agentStop` did not fire (captured) |

Both Claude Code and Codex tell the model about the interrupt on the next turn, in their
own words (`[Request interrupted by user for tool use]`; a `<turn_aborted>` message).
That is not a hook channel on either.

## Is there a shared meaning?

Yes, and it is narrower than "the user interrupted". Four harnesses report a turn that
ended because something stopped it, at the moment it ended, and two of them do it with a
dedicated hook. That clears design §6.1's two-harness rule outright; unlike ADR-0016's
`model.request.before`, no exception is needed.

What does **not** carry across:

- **Who stopped it.** Only Claude Code says, and it distinguishes a person, another
  session and "the system", which includes hooks. Codex's hook runs for interrupts a hook
  caused (its PreCompact test) and is silent about the cause. OpenCode v2 named the same
  user action `shutdown` before 2.4.5 and `user` after. pi gives a boolean.
- **Any control.** The turn is already over. Claude ignores the output, Codex shows a
  message to the user, and the bus-based harnesses only observe.
- **Subagents and exit.** Claude covers the main conversation only and not exit; Codex
  skips subagent sessions. OpenCode v2 reports a child session's interruption as it does
  the parent's, and its `shutdown` reason may also mean a server stopping.

So the portable meaning is: **the main turn ended before the agent finished it, because
something stopped it (a person, a declined permission, a hook, or the harness), and the
agent will not continue it by itself.** Exit is `session.end`'s, and failures (an API
error ending the turn) are out of scope.

## Decision (proposed)

1. **Add `turn.interrupt`** to the vocabulary with that meaning. Its payload is the base
   envelope plus optional fields registered under ADR-0027:
   - `turn.interrupt.reason`, the vendor's own reason string where one is reported
     (Claude's `reason`, OpenCode v2's `reason`), as `session.end.reason` is today;
   - `turn.interrupt.correlation.turnId` (Codex `turn_id` and Claude `prompt_id`, exact;
     OpenCode v2 as for `turn.stop`, emulated; pi absent).

   No normalized "who" field: only one harness states it (open decision 4).
2. **Capabilities: `turn.interrupt.observe` only**, with no `block`, `prevent` or
   `context.add`: no harness lets a hook change the outcome or reach the model.
   Proposed ratings, each needing a capture-backed scenario (ADR-0010):

   | Target | `turn.interrupt.observe` | Notes |
   | --- | --- | --- |
   | Claude Code | `exact` from 2.1.335, `unsupported` below | profile split by range |
   | Codex | `exact` from 0.150.0, `unsupported` below | includes hook-caused aborts; the native timeout cap is 3 s, so the generated deadline (hook budget plus `processAllowanceMs`, ADR-0039) must be clamped to it, as SessionEnd's already is |
   | OpenCode v2 | `approximate` | asynchronous; top-level sessions only, as on Claude and Codex; `shutdown` may also be a server shutting down |
   | OpenCode v1 | `approximate`, after a capture confirms `session.error` | the double `session.idle` then stops dispatching `turn.stop` |
   | pi | `exact` | the native flag at the settle boundary; Escape in the TUI to be captured |
   | Copilot | `unsupported` | no hook sees an interrupt |

   `turn.interrupt.notify` would be honoured only by Codex (the hook line above);
   whether to register it is open decision 5.
3. **Narrow `turn.stop` to turns the agent finished.** That is already what it means on
   Claude Code, Codex and Copilot, captured. On OpenCode v2 an interrupted execution
   dispatches `turn.interrupt` instead of `turn.stop`. On pi an aborted settle does the
   same, so a stop gate can no longer restart an aborted run there. A failed execution
   keeps dispatching `turn.stop`, as now, until failures get their own decision.
4. **Main turn only.** An interrupted subagent dispatches nothing new: Claude and Codex
   do not report one, and OpenCode v2's child interruption keeps its current handling
   until it is captured against this meaning.

Implementation, in a later change: `HOOK_EVENT_NAMES` and its event type; the strict
schema twin; the capability and field registries; every profile, with the range splits
above; decoders and fixtures promoted from `.capture/interrupt`; native entries for
`Interrupt` on Claude Code and Codex; scenarios; `hooknostic dispatch` and its refusals
(ADR-0023); and the docs that list events. The Claude pty lane can drive the Claude
scenario. Codex has no interactive playback driver yet (ADR-0010's recorded limit);
`.capture/interrupt/codex-pty.mjs` is a start.

## Open decisions for the owner

1. **The name.** `turn.interrupt` follows `turn.stop` and `tool.error`. `turn.abort` is
   the other candidate; "interrupt" is what Claude Code and Codex call it.
2. **Changing `turn.stop` on OpenCode v2 and pi.** A consumer whose `turn.stop` hook
   relied on running after interrupts there would need a `turn.interrupt` hook too. The
   options: change it in one release with a release note; dispatch both for one release
   and warn; or leave `turn.stop` as is on those adapters and document the difference.
   The recommendation is the first, because the current behaviour lets a stop gate
   override a user's interrupt on pi.
3. **Hook- and harness-caused interrupts.** Proposed in scope, because only Claude Code
   distinguishes them, and a consumer can read `reason` there. The alternative, "a person
   stopped it", could be rated `exact` only on Claude Code.
4. **A normalized `by` field** (`user` / `system`). One harness states it; others would
   rate it absent. Deferred until a second harness does.
5. **`turn.interrupt.notify`**, Codex only, captured. Registering it is cheap; it would
   be the event's only effect.
6. **Failed turns** (Claude `StopFailure`, OpenCode v2 `execution.failed`, Copilot
   `errorOccurred`): a separate decision. They differ more than interrupts do.

## Alternatives considered

- **Stay vendor-only**, as Claude's `Interrupt` and Codex's are today, with no adapter
  generating them. This keeps the vocabulary small, but four harnesses expose the moment
  and the vocabulary already leaks it into `turn.stop` on two of them, so it does not
  avoid the inconsistency; it only leaves it unnamed.
- **A `turn.stop` field such as `reason: "interrupted"`** (ADR-0027), dispatching
  `turn.stop` from `Interrupt` on Claude Code and Codex. It needs no new event, but:
  - every existing `turn.stop` hook, stop gates included, would start running on
    interrupts and could try to prevent them;
  - `turn.stop.prevent` is rated per event, not per instance, so it would claim a
    capability that cannot work on part of the event's instances;
  - fields license nothing (ADR-0027), so a hook could not declare "finished turns
    only"; every handler would have to check the field.
- **One `turn.end` event with an outcome** (finished, interrupted, failed), replacing
  `turn.stop`. Cleaner in the end, but it renames the most-used stop event and pulls in
  failures, whose evidence is thinner. It remains possible later.

## Consequences

- Consumers get one place to notice an interrupted turn on Claude Code, Codex, OpenCode
  and pi, and a capability analysis that says plainly it is unavailable on Copilot and on
  older Claude Code and Codex builds.
- `turn.stop` means the same thing on every harness, at the cost of a behaviour change
  on OpenCode v2 and pi (open decision 2).
- Hooks cannot act on an interrupt. That is a property of every harness today, not a
  choice made here.
- Hooknostic starts generating Claude and Codex `Interrupt` entries, whose native
  timeouts are short (Codex caps them at 3 s), so a `turn.interrupt` hook must be quick.

## Source notes

- Claude Code: CHANGELOG 2.1.335; `@anthropic-ai/claude-agent-sdk` 0.3.337 `sdk.d.ts`
  (`InterruptHookInput`, `HOOK_EVENTS`); the 2.1.337 binary's hook-input schema; the
  hooks reference (fetched 2026-12-09) has no `Interrupt` section, and documents
  `StopFailure` for API errors.
- Codex: openai/codex#40511; `codex-rs/hooks/src/events/interrupt.rs` and
  `interrupt_tests.rs`, `core/src/hook_runtime.rs` (`run_turn_interrupt_hooks`),
  `core/src/tasks/mod.rs`, and `core/tests/suite/interrupt_hooks.rs`, at rust-v0.175.0;
  absent at rust-v0.149.0.
- OpenCode v1: `packages/opencode/src/session/processor.ts` and
  `packages/schema/src/v1/session.ts` at v1.19.6; `.capture/opencode-client`.
- OpenCode v2: `fixtures/opencode/2.0/execution-interrupted-user`,
  `.capture/opencode-v2-session`, and the decline audit in PR #337's `.capture/opencode-v2`.
- pi: `dist/core/extensions/types.d.ts` in `@earendil-works/pi-coding-agent` 1.3.0 to
  1.8.0; `.capture/pi/feature-evidence/1.3.0`; `packages/adapter-pi/src/apply.ts`.
- Copilot CLI: the hooks reference (fetched 2026-12-09); `.capture/interrupt`.
