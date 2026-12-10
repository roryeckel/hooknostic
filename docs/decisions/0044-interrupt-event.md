# Decision 0044 — A portable `turn.interrupt` event

**Status:** Proposed — 2026-12-09, revised three times the same day and again on
2026-12-10 after independent review. Not accepted, and nothing in it is implemented.
**Builds on:** ADR-0001 (capabilities are separate from events), ADR-0016 (the
precedent for a new portable event, and design §6.1's two-harness rule), ADR-0010
(every rated cell needs a scenario), ADR-0023 (dispatch refuses what a target never
produces), ADR-0027 (optional event fields), ADR-0039 (native deadlines and caps),
ADR-0043 (every rating names its evidence; a level never encodes doubt).
**Leaves open:** whether `turn.stop` on OpenCode v2 and pi later stops seeing
interrupted turns (open decision 2), and OpenCode v2's `turn.interrupt.observe`
rating, until the server-exit probe below runs.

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
| Claude Code | `Interrupt`; first in 2.1.335 (changelog), live on 2.1.337 only | an interrupt ends the main conversation's turn, "except where the work goes on by itself or Claude Code is exiting" (types). Captured for Esc and Ctrl+C on a pending request, Esc during a tool, Esc on a permission prompt (under `--permission-mode manual`; how auto mode prompts with its server-side check available is not established, `.capture/claude-hook-surface`), and a PermissionRequest hook's `interrupt: true`. An interrupted `/compact` was not probed | `source`: `user` \| `session` \| `system`; `reason`: `stop` \| `permission_denied` \| `rewind` \| `other`; optional `via`: `terminal` \| `client`; `prompt_id`, `permission_mode` (captured, types) | nothing: "its output is ignored" (types); a `systemMessage` reached neither screen nor model (captured) | no (captured) |
| Codex | `Interrupt`; first in rust-v0.150.0 (source: `hooks/src/events/interrupt.rs` is absent at rust-v0.149.0), live on 0.175.0 only | a top-level task is aborted as interrupted, before `TurnAborted` (source). Captured for Esc and Ctrl+C on a pending request and Esc during a tool; not for a UserPromptSubmit `continue: false` (captured). Its own test runs it for a **manual compaction task** (`Op::Compact`, no prompt) that a PreCompact hook stopped | `turn_id`, `model`, `permission_mode`, session, transcript, cwd; no cause, and nothing that tells a compaction task from a prompt turn (captured, source) | a `systemMessage`, shown in the TUI as a hook line, never to the model (captured in the TUI only); anything else fails the run (source); 1 s default and 3 s maximum timeout (source) | no (captured) |
| OpenCode v2 | `session.execution.interrupted` (bus) | an execution ends interrupted, a user's permission decline included (captured, 2.0.17 to 2.4.6, [PR #337](https://github.com/roryeckel/hooknostic/pull/337)) | `sessionID`, `reason`: `user`, or `shutdown` for a decline before 2.4.5 | observe, asynchronously | the adapter dispatches `turn.stop` for it |
| OpenCode v1 | no interrupt event | see "OpenCode v1" below | — | — | `session.idle` twice (captured, 1.18.25) |
| pi | `agent_settled { aborted }`; `agent_before_settle { outcome }` | a run settles after in-flight cancellation. Captured on 1.3.0 and 1.8.0 with `aborted: true`: Esc in the TUI and an RPC `abort`, each while a model request was pending, and an RPC `abort` during a tool (`fix/pi-no-prevent-after-abort`, commit `7cc96914`, `.capture/pi/README.md` there). An RPC `abort_retry` during the backoff after a 503 settled with `aborted: false` and the message's `stopReason: "error"` (there, and `.capture/pi/feature-evidence/1.3.0`). 0.84.4 has no `aborted` field | `aborted` (types 1.3.0 to 1.8.0); `outcome: "aborted"` (types, not captured) | observe; `agent_before_settle` may append entries and ask for one more request (types, not captured) | the adapter dispatches `turn.stop` |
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
  the parent's. Whether it also reports a server's exit as an interrupted execution is
  not known: `shutdown` was captured only for a user's permission decline.

## What counts as an interrupted turn

A **turn** is the main agent's work on one prompt the user submitted, from the prompt to
the agent's last reply, with the tool calls, permission prompts and automatic retries it
runs inside. **Interrupted** means the turn ended because something stopped it while the
agent would have gone on: a person (Esc, Ctrl+C, an interrupt request), a declined
permission, a hook that stops the turn (Claude's PermissionRequest `interrupt: true`),
or the harness.

Excluded, by this definition:

- **Standalone maintenance** started without a prompt, such as a manual `/compact`. Its
  interruption is out of scope.
- **A cancellation during a retry backoff.** A failed request attempt does not end the
  turn, and the automatic retry after it is part of the turn. Cancelling while the
  harness waits to retry is nevertheless excluded, explicitly: what it stops is the wait
  after a failed attempt, and the one harness with evidence reports it as a failure. pi's
  `abort_retry` settles with `aborted: false` and `stopReason: "error"`. Such a turn
  stays with failed turns, on `turn.stop` (open decision 6). Claude Code and Codex were
  not probed in a backoff.
- **A subagent's turn**, which no harness reports to its parent's interrupt hook.
- **Exit**, which is `session.end`'s.

What each harness then does against the definition:

- **Claude Code** defines its hook on the main conversation's turn. Its `exact` rating
  is pending two probes, an interrupted `/compact` and Esc during a retry backoff. Neither
  was run, and the rating stays a proposal until they are.
- **Codex's hook also fires for an interrupted standalone compaction** (its own test),
  and its payload has nothing that tells that task from a prompt turn. A stateless shim
  cannot join `turn_id` to an earlier UserPromptSubmit (ADR-0002). So Codex is rated
  `approximate` unless a capture demonstrates a filter.
- **pi's flag** matches the definition in every case captured on 1.3.0 and 1.8.0: Esc
  in the TUI, and an RPC `abort` during a request and during a tool, all settled with
  `aborted: true`; the RPC `abort_retry` in a backoff settled with `aborted: false`.
  Nothing captured contradicts `exact`. What keeps it pending is the same two gaps as
  Claude's: Esc in the TUI during a retry backoff (only the RPC `abort_retry` was
  captured, and whether the key reports an interrupt there is unknown), and an
  interrupted manual compaction.
- **A prompt steered into a running turn** joins it on every harness that allows one,
  and no harness reports an interrupt per prompt. OpenCode v2 records this: a prompt
  admitted while an execution runs changes nothing about it (the v2 profile's
  `turn.stop.correlation.turnId` rationale). It was not captured on the others. The
  promises below are stated per turn as each target observes it, so this is not a
  rating difference.

### What the event promises

- **A classification, not a delivery order.** `turn.interrupt` says that a turn ended
  interrupted. It promises no order against the harness's own abort record (Codex runs
  its hook synchronously, before it emits `TurnAborted`; OpenCode and pi report
  asynchronously, after) or against the next turn's `prompt.before`.
- **At most once per turn, as the target observes turns.** On Claude Code and Codex the
  unit is the hook's own turn; on OpenCode v2, where the adapter observes executions, it
  is the execution; on pi, the run. A prompt admitted while one runs gets no event of
  its own, so "once per prompt" is not promised on any target.
- **The turn it ended, only where the match is established.** Where
  `turn.interrupt.correlation.turnId` is rated, it is the `prompt.before` turn id of the
  prompt that started the interrupted turn. That is established for Claude's `prompt_id`
  and Codex's `turn_id` on a turn one prompt started: each matched the turn's
  UserPromptSubmit value in all eight captured cases. It is not promised:
  - for Codex's interrupted standalone compaction, whose `turn_id` has no
    `prompt.before` to match;
  - for a turn with a prompt steered into it, on any harness (not captured);
  - on OpenCode v2 beyond what `turn.stop` gets. The id is the same enrichment, so it
    is missing where that field's rationale says so, and wrong in the case it records:
    after a plugin reload that adds the first subscribing hook, a prompt steered into an
    execution the old instance never tracked can lend its id to a later execution
    (`packages/adapter-opencode/src/v2/profile.ts`, `turn.stop.correlation.turnId`).
    The adapter does not omit the id there, so the field is rated `approximate`
    (below);
  - on pi, where it is absent.
- **No cause.** A missing cause does not lower `turn.interrupt.observe`: under ADR-0027
  a field is rated on its own, so `turn.interrupt.reason` absent on Codex is an HN108
  for a hook that declares it, not a weaker observation.

## Decision (proposed)

1. **Add `turn.interrupt`** to the vocabulary with the meaning and promises above. Its
   payload is the base envelope plus optional fields registered under ADR-0027:
   - `turn.interrupt.reason`, the vendor's own reason string where one is reported
     (Claude's `reason`, OpenCode v2's `reason`), as `session.end.reason` is today;
   - `turn.interrupt.correlation.turnId`: Codex `turn_id` and Claude `prompt_id`,
     exact, with the join promised only where it is established (above); OpenCode v2
     `approximate`, because the adapter can report a known-wrong id after a reload
     rather than omit it (`emulated` only if the implementation omits the id in that
     case); pi absent. `turn.stop.correlation.turnId` on OpenCode v2 is rated
     `emulated` today with the same case recorded in its rationale; whether it should
     be `approximate` too is outside this record, and is noted for the owner.

   No normalized "who" field: only one harness states it (open decision 4).
2. **Capabilities: `turn.interrupt.observe` only**, with no `block`, `prevent` or
   `context.add`: no harness lets a hook change the outcome or reach the model.
   Proposed ratings, each citing its evidence under ADR-0043 and needing a
   capture-backed scenario (ADR-0010). A level states the behaviour observed; a cell
   whose deciding behaviour has not been observed is left undecided, not rated lower. A
   minimum version from a changelog or source is not a rating floor until a build there
   is probed:

   | Target | `turn.interrupt.observe` | Evidence and notes |
   | --- | --- | --- |
   | Claude Code | `exact` from 2.1.337 (live), **pending** the `/compact` and backoff probes above; 2.1.335 and 2.1.336 by changelog, to be probed before the split moves down | if a probe shows the hook firing outside the definition, the cell drops to `approximate` |
   | Codex | `approximate` from 0.175.0 (live); 0.150.0 by source, to be probed | also fires for an interrupted standalone compaction, indistinguishable in the payload. The native cap is 3 s, so the default 5 s handler budget cannot build (below) |
   | OpenCode v2 | **undecided**, pending the server-exit probe; not rated until it runs | every interrupt captured is inside the definition: a pending request the user interrupted (`reason: "user"`, 2.0.17, the `execution-interrupted-user` fixture) and a user's permission decline (`shutdown` on 2.0.17 and 2.4.4, the `execution-interrupted` fixture; `user` from 2.4.5, PR #337). What would put the event outside it, a server's exit also ending a running execution as interrupted, was neither captured nor read in source, so it cannot carry `approximate` (ADR-0043: a level never encodes doubt). **The probe:** start the v2 server over the loopback model with a subscribing plugin, start a prompt whose model request the loopback holds open, then shut the server down while the execution runs, both by disposing the instance (`.capture/opencode-dispose/drive-v2.mjs` disposes one, but only after `session.execution.succeeded`) and by ending the server process; record on each build in the range whether `session.execution.interrupted` reaches the plugin, and with which `reason`. If it does, the cell is `approximate`, citing that capture; if it does not, the cell is rated as pi's is, citing the interrupt captures, pending the same kinds of probe. Top-level sessions only, as on Claude and Codex. Asynchronous, which the event allows |
   | OpenCode v1 | not rated | a separate decision, after the probe above |
   | pi | `unsupported` below 1.3.0, the first build probed with `aborted` (0.84.4 has none); `exact` from 1.3.0 (live on 1.3.0 and 1.8.0), **pending** the TUI backoff and compaction probes above | TUI Esc and RPC aborts captured. As for Claude Code, a probe showing the flag outside the definition drops the cell to `approximate` |
   | Copilot | `unsupported` | no hook sees an interrupt |

3. **`turn.stop` is unchanged by this record.** It keeps its current dispatch on every
   adapter; whether OpenCode v2 and pi later exclude classified interrupts from it is
   open decision 2.
4. **Main turn only.** An interrupted subagent dispatches nothing new.

**Codex's timeout cap.** Codex caps an Interrupt handler at 3 s. Under ADR-0039 the cap
bounds one dispatcher process, so it applies to the **sum** of the budgets of every hook
that reaches `Interrupt`: each hook's `timeoutMs`, or `runtime.timeoutMs` for a hook
that sets none. Whatever the sum leaves of the 3 s is the start-up allowance; a sum over
3000 ms is refused at build (`assertNativeTimeoutFits`). So one `turn.interrupt` hook
with the default 5 s budget cannot build for Codex, as a `session.end` hook cannot
today. The fix is to lower the hooks' `timeoutMs`, or `runtime.timeoutMs` (which lowers
every hook that sets none), until the sum fits with room to start. ADR-0039 measured 1.5
to 2.0 s of start-up on a contended host, so a sum near 1000 ms keeps that margin, and a
sum of 3000 ms leaves none.

**No `notify`.** The capture shows Codex rendering an Interrupt `systemMessage` in its
TUI only; `codex exec` and other non-interactive surfaces were not captured, and no
other harness shows one. `turn.interrupt.notify` is deferred. If it is registered later,
it follows ADR-0036's user-only, best-effort notify contract and ADR-0005's
non-terminal effects, with non-interactive evidence first (open decision 5).

**Implementation, in a later change:**
- `HOOK_EVENT_NAMES` and its event type, and the strict schema twin;
- the capability and field registries;
- every profile, with the range splits above. Every rated cell, `turn.interrupt.observe`
  and each `turn.interrupt.*` field, carries a per-cell `evidence` reference as ADR-0043
  defines it: a `{ record: id }` naming one `validatedOn` record that has an `id`, is
  not a playback record, and lies inside the profile's range, or a `{ scenario }` whose
  drive decides the cell on that harness and is not declared inconclusive there. The
  cited evidence has the confidence ADR-0043 requires for the level: observed for
  `exact`, and for `approximate` observed evidence of the reduced behaviour its
  rationale states, or documented evidence of that behaviour. A cell with no such
  evidence is not rated;
- decoders, and fixtures promoted from `.capture/interrupt` (with the account name
  redacted, as `compile.mjs` does), one for every rated field (ADR-0027);
- native entries for `Interrupt` on Claude Code and Codex;
- `hooknostic dispatch`: it refuses `turn.interrupt` on a target where the event is
  unavailable, and a field the target never produces (ADR-0023, ADR-0027);
- scenarios: the Claude pty lane can drive the Claude scenario. Codex has no
  interactive playback driver yet (ADR-0010's recorded limit);
  `.capture/interrupt/codex-pty.mjs` is a start;
- the docs that list events, and the regenerated `docs/harness-support.md`;
- the committed example artifacts, rebuilt from the repo root in the same change
  whenever the implementation changes their generated bytes (ADR-0006). A new decoder or
  runtime change does that through the bundled runtime even though no example uses the
  event.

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

   Migrating is not free under any option. Adding a `turn.interrupt` hook to a config
   can fail its build two ways, and each has its own fix:
   - **HN202, the event is unavailable**: on Copilot, and on Claude Code, Codex and pi
     builds below their floors. The fix is to exclude that target from the hook
     (`targets: { exclude: [...] }`) or drop it from the build.
   - **HN201, observation below the minimum**: on each target the hook keeps where
     `turn.interrupt.observe` is `approximate` in the table above (Codex; OpenCode v2 if
     the server-exit probe shows the event at exit; Claude Code or pi too if a pending
     probe drops their cell), below the default
     `compatibility.minimum` of `emulated`.
     The fix is to opt into approximate fidelity there,
     `targets.<id>.compatibility: { minimum: "approximate" }`, or to downgrade the
     failure with `onBelowMinimum: "warn"`. Both are set per target, not per hook, so
     they lower the floor for every hook on that target.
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
- Hooknostic starts generating Claude and Codex `Interrupt` entries. The hooks reaching
  Codex's `Interrupt` must fit its 3 s cap together, with room left to start.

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
  and `retry-aborted`); on the `fix/pi-no-prevent-after-abort` branch, commit
  `7cc96914`, `.capture/pi/README.md` "Prevention after an incomplete run" and
  `probe-abort-prevent.mjs` (cases `tui-esc`, `rpc-abort`, `rpc-abort-tool`,
  `rpc-retry-abort` on 0.84.4, 1.3.0 and 1.8.0); `packages/adapter-pi/src/apply.ts`.
- Copilot CLI: the hooks reference (fetched 2026-12-09); `.capture/interrupt`.
- Process: `CONTRIBUTING.md` asks for an issue before a change to the portable
  vocabulary. This record was written at the maintainer's direction: on 2026-12-08 the
  maintainer explicitly asked for a Proposed ADR on a portable interrupt event, and on
  2026-12-09 waived the issue-first rule for work they direct. Its pull request
  therefore takes the issue's place, and carries the discussion of evidence and scope
  that the issue would hold.
