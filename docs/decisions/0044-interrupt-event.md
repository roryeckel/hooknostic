# Decision 0044 — A portable `turn.interrupt` event

**Status:** Proposed — 2026-12-09, revised the same day after independent review. Not
accepted, and nothing in it is implemented.
**Builds on:** ADR-0001 (capabilities are separate from events), ADR-0016 (the
precedent for a new portable event, and design §6.1's two-harness rule), ADR-0010
(every rated cell needs a scenario), ADR-0023 (dispatch refuses what a target never
produces), ADR-0027 (optional event fields), ADR-0039 (native deadlines and caps).
**Leaves open:** whether `turn.stop` on OpenCode v2 and pi later stops seeing
interrupted turns (open decision 2).

**In short:** Claude Code and Codex each added a hook that fires when the main turn is
interrupted, and neither sends its Stop event then. OpenCode v2 and pi report the same
moment on their event streams, where Hooknostic delivers it to `turn.stop` today. This
record proposes a portable `turn.interrupt` event, observe-only: *a turn the user
started ended before the agent finished it, because something stopped it*. It defines
what counts as such a turn, rates each harness on that definition, and promises a
classification, not a delivery order. It does **not** change `turn.stop`: moving
interrupted turns off `turn.stop` on OpenCode v2 and pi adds no safety (neither posts a
stop continuation after an interrupt once the separate pi fix lands) and would remove
side effects consumers may rely on, so it is an open decision with its options
compared. The capture is `.capture/interrupt`.

## Context

A consumer wants to know when a turn was cut short: to clean up a task the hook started,
or to log or audit the interrupt. Today:

- On Claude Code, Codex and Copilot, `turn.stop` never fires for an interrupted turn:
  their stop events are not sent (captured on 2.1.337, 0.175.0 and 1.0.123).
- On OpenCode v2 the adapter dispatches `turn.stop` for
  `session.execution.interrupted`, and on pi for every `agent_settled`, `aborted: true`
  included. So a `turn.stop` hook there runs at an interrupt, and cannot tell it from a
  finished turn.
- A stop gate must not override an interrupt. OpenCode v2 already posts nothing after
  an interrupted or failed execution (`packages/adapter-opencode/src/v2/shim.ts`, the
  `post` guard). The pi adapter sent its continuation after an aborted run; that is a
  bug, fixed separately (`fix/pi-no-prevent-after-abort`) and independent of this
  record.
- OpenCode v1 is a separate question (below).

### What each harness exposes

Evidence classes: **captured** (observed live, `.capture/interrupt` unless noted),
**source** (read in the harness's source), **types** or **docs** (its published types or
reference), **changelog**.

| Harness | Native surface | Fires when | Fields | What a hook can do | Stop event too? |
| --- | --- | --- | --- | --- | --- |
| Claude Code | `Interrupt`; first in 2.1.335 (changelog), live on 2.1.337 only | an interrupt ends the main conversation's turn, "except where the work goes on by itself or Claude Code is exiting" (types). Captured for Esc and Ctrl+C on a pending request, Esc during a tool, Esc on a permission prompt, and a PermissionRequest hook's `interrupt: true`. An interrupted `/compact` was not probed | `source`: `user` \| `session` \| `system`; `reason`: `stop` \| `permission_denied` \| `rewind` \| `other`; optional `via`: `terminal` \| `client`; `prompt_id`, `permission_mode` (captured, types) | nothing: "its output is ignored" (types); a `systemMessage` reached neither screen nor model (captured) | no (captured) |
| Codex | `Interrupt`; first in rust-v0.150.0 (source: `hooks/src/events/interrupt.rs` is absent at rust-v0.149.0), live on 0.175.0 only | a top-level task is aborted as interrupted, before `TurnAborted` (source). Captured for Esc and Ctrl+C on a pending request and Esc during a tool; not for a UserPromptSubmit `continue: false` (captured). Its own test runs it for a **manual compaction task** (`Op::Compact`, no prompt) that a PreCompact hook stopped | `turn_id`, `model`, `permission_mode`, session, transcript, cwd; no cause, and nothing that tells a compaction task from a prompt turn (captured, source) | a `systemMessage`, shown in the TUI as a hook line, never to the model (captured in the TUI only); anything else fails the run (source); 1 s default and 3 s maximum timeout (source) | no (captured) |
| OpenCode v2 | `session.execution.interrupted` (bus) | an execution ends interrupted, a user's permission decline included (captured, 2.0.17 to 2.4.6, [PR #337](https://github.com/roryeckel/hooknostic/pull/337)) | `sessionID`, `reason`: `user`, or `shutdown` for a decline before 2.4.5 | observe, asynchronously | the adapter dispatches `turn.stop` for it |
| OpenCode v1 | no interrupt event | see "OpenCode v1" below | — | — | `session.idle` twice (captured, 1.18.25) |
| pi | `agent_settled { aborted }`; `agent_before_settle { outcome }` | a run settles after in-flight cancellation: captured on 1.3.0 for an RPC `abort` mid-request. An RPC `abort_retry` during the backoff after a 503 settled with `aborted: false` and the message's `stopReason: "error"` (`.capture/pi/feature-evidence/1.3.0`). TUI Escape not captured. 0.84.4 has no `aborted` field (`.capture/pi`) | `aborted` (types 1.3.0 to 1.8.0); `outcome: "aborted"` (types, not captured) | observe; `agent_before_settle` may append entries and ask for one more request (types, not captured) | the adapter dispatches `turn.stop` |
| Copilot CLI | none | — (docs; captured on 1.0.123: no hook ran for Ctrl+C on a pending request or a running tool, or Esc on an approval prompt) | `sessionEnd.reason: "abort"` is session-level | — | `agentStop` did not fire (captured) |

Both Claude Code and Codex tell the model about the interrupt on the next turn, in their
own words (`[Request interrupted by user for tool use]`; a `<turn_aborted>` message).
That is not a hook channel on either.

### OpenCode v1

Not rated here; a separate decision. The live trace (1.18.25,
`.capture/opencode-client`) of one `POST /session/{id}/abort` shows `session.idle`, then
`message.updated`, then a second `session.idle`. The `session.error` with
`MessageAbortedError` that would mark the abort is a source read of a different build
(v1.19.6, `session/processor.ts`, `halt`), not observed. Before any v1 rating, a probe
must establish the ordering of `session.error` against both idles, how to dedupe them,
and whether the adapter's idle-based stop prevention can post a continuation after an
abort.

## Is there a shared meaning?

Yes, and it is narrower than "the user interrupted". Four harnesses report a turn that
ended because something stopped it, at the moment it ended, and two of them do it with a
dedicated hook. That clears design §6.1's two-harness rule outright; unlike ADR-0016's
`model.request.before`, no exception is needed.

What does **not** carry across:

- **Who stopped it.** Only Claude Code says, and it distinguishes a person, another
  session and "the system", which includes hooks. Codex is silent about the cause.
  OpenCode v2 named the same user action `shutdown` before 2.4.5 and `user` after. pi
  gives a boolean.
- **Any control.** The turn is already over. Claude ignores the output, Codex shows a
  message in its TUI, and the bus-based harnesses only observe.
- **Subagents and exit.** Claude covers the main conversation only and not exit; Codex
  skips subagent sessions. OpenCode v2 reports a child session's interruption as it does
  the parent's, and its `shutdown` reason may also mean a server stopping.

## What counts as an interrupted turn

A **turn** is the main agent's work on one prompt the user submitted, from the prompt to
the agent's last reply, with the tool calls, permission prompts and automatic retries it
runs inside. **Interrupted** means the turn ended because something stopped it while the
agent would have gone on: a person (Esc, Ctrl+C, an interrupt request), a declined
permission, a hook that stops the turn (Claude's PermissionRequest `interrupt: true`),
or the harness.

Not interrupted turns, by this definition:

- **Standalone maintenance** started without a prompt, such as a manual `/compact`. Its
  interruption is out of scope.
- **A cancelled retry backoff.** The turn has already failed when the backoff begins; a
  person cancelling the retry ends a failed turn, not an interrupted one. pi agrees: its
  `abort_retry` settles with `aborted: false` and `stopReason: "error"`. Failed turns
  stay on `turn.stop` (open decision 6).
- **A subagent's turn**, which no harness reports to its parent's interrupt hook.
- **Exit**, which is `session.end`'s.

What each harness then does against the definition:

- **Codex's hook also fires for an interrupted standalone compaction** (its own test),
  and its payload has nothing that tells that task from a prompt turn. A stateless shim
  cannot join `turn_id` to an earlier UserPromptSubmit (ADR-0002). So Codex is rated
  `approximate` unless a capture demonstrates a filter.
- **Claude Code** is defined on the main conversation's turn; whether it fires for an
  interrupted `/compact` was not probed, and its rating depends on that probe.
- **pi's flag** matches the definition for an RPC abort; the TUI's Escape is the
  everyday case and is not captured.

### What the event promises

- **A classification, not a delivery order.** `turn.interrupt` says that this turn
  ended interrupted, at most once per turn. It promises no order against the harness's
  own abort record (Codex runs its hook synchronously, before it emits `TurnAborted`;
  OpenCode and pi report asynchronously, after) or against the next turn's
  `prompt.before`.
- **The turn it ended.** Where `turn.interrupt.correlation.turnId` is rated, it equals
  the interrupted turn's `prompt.before` turn id: Claude's `prompt_id` and Codex's
  `turn_id` matched the turn's UserPromptSubmit value in every captured case (eight of
  eight).
- **No cause.** A missing cause does not lower `turn.interrupt.observe`: under ADR-0027
  a field is rated on its own, so `turn.interrupt.reason` absent on Codex is an HN108
  for a hook that declares it, not a weaker observation.

## Decision (proposed)

1. **Add `turn.interrupt`** to the vocabulary with the meaning and promises above. Its
   payload is the base envelope plus optional fields registered under ADR-0027:
   - `turn.interrupt.reason`, the vendor's own reason string where one is reported
     (Claude's `reason`, OpenCode v2's `reason`), as `session.end.reason` is today;
   - `turn.interrupt.correlation.turnId` (Codex `turn_id` and Claude `prompt_id`, exact;
     OpenCode v2 as for `turn.stop`, emulated; pi absent).

   No normalized "who" field: only one harness states it (open decision 4).
2. **Capabilities: `turn.interrupt.observe` only**, with no `block`, `prevent` or
   `context.add`: no harness lets a hook change the outcome or reach the model.
   Proposed ratings, each anchored to a validation record and needing a capture-backed
   scenario (ADR-0010). A minimum version from a changelog or source is not a rating
   floor until a build there is probed:

   | Target | `turn.interrupt.observe` | Evidence and notes |
   | --- | --- | --- |
   | Claude Code | `exact` from 2.1.337 (live); 2.1.335 and 2.1.336 by changelog, to be probed before the split moves down | subject to the `/compact` probe above |
   | Codex | `approximate` from 0.175.0 (live); 0.150.0 by source, to be probed | also fires for an interrupted standalone compaction, indistinguishable in the payload. The native cap is 3 s, so the default 5 s handler budget cannot build (below) |
   | OpenCode v2 | `approximate` | asynchronous; top-level sessions only, as on Claude and Codex; `shutdown` may also be a server shutting down |
   | OpenCode v1 | not rated | a separate decision, after the probe above |
   | pi | `unsupported` below the first build with `aborted` (0.84.4 has none); `approximate` from 1.3.0, where an RPC abort is captured; `exact` only after a TUI Escape capture | |
   | Copilot | `unsupported` | no hook sees an interrupt |

3. **`turn.stop` is unchanged by this record.** It keeps its current dispatch on every
   adapter; whether OpenCode v2 and pi later exclude classified interrupts from it is
   open decision 2.
4. **Main turn only.** An interrupted subagent dispatches nothing new.

**Codex's timeout cap.** Codex caps an Interrupt handler at 3 s. Under ADR-0039 a cap
shrinks the process allowance, never the handler budgets, and a handler budget that
alone exceeds the cap is refused at build (`assertNativeTimeoutFits`). So a
`turn.interrupt` hook built for Codex with the default 5 s budget fails to build, as a
`session.end` hook does today; it must declare `timeoutMs` of 3000 or less, and 2000 or
less to keep a second for the process to start.

**No `notify`.** The capture shows Codex rendering an Interrupt `systemMessage` in its
TUI only; `codex exec` and other non-interactive surfaces were not captured, and no
other harness shows one. `turn.interrupt.notify` is deferred. If it is registered later,
it follows ADR-0036's user-only, best-effort notify contract and ADR-0005's
non-terminal effects, with non-interactive evidence first (open decision 5).

**Implementation, in a later change:**
- `HOOK_EVENT_NAMES` and its event type, and the strict schema twin;
- the capability and field registries;
- every profile, with the range splits above and a `validatedOn` record per rated cell;
- decoders, and fixtures promoted from `.capture/interrupt` (with the account name
  redacted, as `compile.mjs` does), one for every rated field (ADR-0027);
- native entries for `Interrupt` on Claude Code and Codex;
- `hooknostic dispatch`: it refuses `turn.interrupt` on a target where the event is
  unavailable, and a field the target never produces (ADR-0023, ADR-0027);
- scenarios: the Claude pty lane can drive the Claude scenario. Codex has no
  interactive playback driver yet (ADR-0010's recorded limit);
  `.capture/interrupt/codex-pty.mjs` is a start;
- the docs that list events, the regenerated `docs/harness-support.md`, and the example
  artifacts if an example uses the event (ADR-0006).

## Open decisions for the owner

1. **The name.** `turn.interrupt` follows `turn.stop` and `tool.error`. `turn.abort` is
   the other candidate; "interrupt" is what Claude Code and Codex call it.
2. **Whether `turn.stop` on OpenCode v2 and pi should exclude classified interrupts.**
   Only interrupts the adapter classifies would move; failures and OpenCode v2 child
   interrupts stay on `turn.stop` either way. Moving them adds no safety: OpenCode v2
   posts nothing after an interrupt already, and the pi continuation bug is fixed
   separately. What it changes is that cleanup and audit hooks on `turn.stop` stop
   running at an interrupt there. The options:
   - **Leave `turn.stop` as it is** (recommended now). The two harnesses keep running
     `turn.stop` at an interrupt, as their `turn.stop.observe` rationales already say,
     and `turn.interrupt` is added beside it. Nothing breaks.
   - **A versioned cutover** later: from a named release, `turn.stop` there excludes
     classified interrupts, with a release note and the `turn.stop.observe` rationales
     updated. Consistent across harnesses, at the cost above.
   - **Dual dispatch** for a deprecation window, then the cutover. A consumer who adds a
     `turn.interrupt` hook mirroring a `turn.stop` cleanup runs that cleanup twice
     during the window. Not recommended.

   Migrating is not free under any option. A `turn.interrupt` hook is unavailable on
   Copilot and on older Claude Code, Codex and pi builds (HN202), and on OpenCode and
   Codex its observation is `approximate`, below the default `compatibility.minimum`
   of `emulated` (HN201 for the implicit observe capability). So adding the hook to a
   config with those targets breaks its build unless the consumer excludes those
   targets (`targets: { exclude: [...] }`) and opts into approximate observation.
3. **Hook- and harness-caused interrupts.** Proposed in scope, because only Claude Code
   distinguishes them, and a consumer can read `reason` there. The alternative, "a person
   stopped it", could be rated `exact` only on Claude Code.
4. **A normalized `by` field** (`user` / `system`). One harness states it; others would
   rate it absent. Deferred until a second harness does.
5. **`turn.interrupt.notify`**, deferred above. It would need non-interactive Codex
   evidence and would be the event's only effect.
6. **Failed turns** (Claude `StopFailure`, OpenCode v2 `execution.failed`, Copilot
   `errorOccurred`, pi's cancelled retry): a separate decision. They differ more than
   interrupts do.
7. **OpenCode v1**, after the ordering and dedup probe above.

## Alternatives considered

- **Stay vendor-only**, as Claude's `Interrupt` and Codex's are today, with no adapter
  generating them. This keeps the vocabulary small, but four harnesses expose the moment
  and two already hand it to `turn.stop` hooks indistinguishably, so consumers still
  cannot tell an interrupt from a finished turn.
- **A `turn.stop` field such as `reason: "interrupted"`** (ADR-0027), dispatching
  `turn.stop` from `Interrupt` on Claude Code and Codex. It needs no new event, but:
  - every existing `turn.stop` hook, stop gates included, would start running on
    interrupts on Claude Code and Codex and could try to prevent them;
  - `turn.stop.prevent` is rated per event, not per instance, so it would claim a
    capability that cannot work on part of the event's instances;
  - fields license nothing (ADR-0027), so a hook could not declare "finished turns
    only"; every handler would have to check the field.
- **One `turn.end` event with an outcome** (finished, interrupted, failed), replacing
  `turn.stop`. Cleaner in the end, but it renames the most-used stop event and pulls in
  failures, whose evidence is thinner. It remains possible later.

## Consequences

- Consumers get one place to notice an interrupted turn on Claude Code, Codex, OpenCode
  v2 and pi, and a capability analysis that says plainly where it is unavailable or
  approximate.
- `turn.stop` keeps its meaning on every adapter until open decision 2 is taken.
- Hooks cannot act on an interrupt. That is a property of every harness today, not a
  choice made here.
- Hooknostic starts generating Claude and Codex `Interrupt` entries. A hook built for
  Codex must fit its 3 s cap.

## Source notes

- Claude Code: CHANGELOG 2.1.335; `@anthropic-ai/claude-agent-sdk` 0.3.337 `sdk.d.ts`
  (`InterruptHookInput`, `HOOK_EVENTS`); the 2.1.337 binary's hook-input schema; the
  hooks reference (fetched 2026-12-09) has no `Interrupt` section, and documents
  `StopFailure` for API errors.
- Codex: openai/codex#40511; `codex-rs/hooks/src/events/interrupt.rs` and
  `interrupt_tests.rs`, `core/src/hook_runtime.rs` (`run_turn_interrupt_hooks`),
  `core/src/tasks/mod.rs`, and `core/tests/suite/interrupt_hooks.rs`
  (`self_aborted_turn_runs_interrupt_hook_before_turn_aborted`, which submits
  `Op::Compact`), at rust-v0.175.0; absent at rust-v0.149.0.
- OpenCode v1: `packages/opencode/src/session/processor.ts` and
  `packages/schema/src/v1/session.ts` at v1.19.6; `.capture/opencode-client` (1.18.25).
- OpenCode v2: `fixtures/opencode/2.0/execution-interrupted-user`,
  `.capture/opencode-v2-session`, and the decline audit in
  [PR #337](https://github.com/roryeckel/hooknostic/pull/337)'s `.capture/opencode-v2`;
  `packages/adapter-opencode/src/v2/shim.ts` for the post guard.
- pi: `dist/core/extensions/types.d.ts` in `@earendil-works/pi-coding-agent` 1.3.0 to
  1.8.0; `.capture/pi/feature-evidence/1.3.0/completion-win32.json` (cases `aborted`
  and `retry-aborted`); `packages/adapter-pi/src/apply.ts`.
- Copilot CLI: the hooks reference (fetched 2026-12-09); `.capture/interrupt`.
- Process: `CONTRIBUTING.md` asks for an issue before a change to the portable
  vocabulary. None has been opened for this record; whether to open one is the
  owner's call.
