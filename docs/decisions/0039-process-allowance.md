# ADR-0039: A native deadline has two parts, and only one is a handler budget

## Status

Accepted, 2026-11-13. Amended 2026-12-08: under `onHookError: "block"`, a failure
past the native deadline blocks where the harness offers a switch (see below).
Amended 2026-12-15: a handler that throws or times out blocks wherever the target
rates the event's block, below `compatibility.minimum` too (see below).
Amended 2026-12-19: a wait the dispatcher makes before its handlers is a third
part of the deadline, budgeted beside them (see below).

## Context

A command-hook harness gives the generated dispatcher one deadline per native
event. Inside that window the dispatcher runs every matching hook in turn, each
under its own budget (`HookSpec.timeoutMs`, or `runtime.timeoutMs` when the hook
declares none). The deadline therefore covers more than handlers: the harness
spends the same window starting the process — on Windows a `cmd.exe` and then a
`node.exe` — writing stdin, and reading stdout.

`nativeTimeoutSeconds` already said so: a fixed `+ 1` second for "process start,
stdin read, decode and stdout flush". But it was a constant with no policy name
and no way to raise it, and it was the same second for every budget.

The cost showed up as a CI flake. A Codex 0.156.1 Code Mode deny drive, built
with a 1 s handler budget and so a 2 s native deadline, printed
`hook: PreToolUse Failed` and ran the command the guard denied.
`.capture/codex-hook-failure` measured why: on a contended Windows host Codex's
own clock spent 1.5–2.0 s per hook on start-up while the handler ran in under
200 ms, and the same drive failed open in 2 of 15 runs at 2 s and 0 of 15 at
11 s. A timed-out `PreToolUse` is non-blocking on Codex, so the guard's deny is
lost, not postponed (ADR-0008 record for 0.156.1).

Raising the constant would have fixed that instance and left a consumer on a
slower host no way to say so. A per-hook field would have let a guard's own
declaration shrink the margin that protects it.

## Decision

1. **`runtime.processAllowanceMs` is the start-up allowance**, default `5_000`.
   It is build-time only: the bundled dispatcher never reads it. It sizes each
   native deadline.
2. **A deadline is the event's handler budgets plus one allowance**:
   `ceil((sum of budgets + processAllowanceMs) / 1000)` seconds. The allowance is
   added once per native event, not once per hook, because one dispatcher
   process serves every hook on it.
3. **A harness cap shrinks the allowance, never the handler budgets.** For an
   event with a ceiling, the allowance is
   `min(processAllowanceMs, max(0, ceiling * 1000 - sum of budgets))` — never
   more than the policy grants, and less when the cap leaves less room. Taking
   all the headroom instead would turn the deadline into the cap itself. The
   dispatcher's own budgets still fit, so nothing is hidden; only budgets that
   alone exceed the cap reach `assertNativeTimeoutFits`, whose refusal is
   unchanged.
4. **The default is evidence-sized, and the evidence's limit is stated.** 5 s
   covers the 1.5–2.0 s start measured under ordinary contention. Adding the 5 s
   handler budget, a 10 s deadline exceeds the worst Codex-clock wall a 2 s drive
   produced (6.7 s). The capture's ~9 s start, under 96 busy-loop processes on 32
   cores, is not covered by default; `processAllowanceMs` is the escape hatch for
   a host that needs it.
5. **The field stays out of the policy the shim receives.**
   `dispatcherRuntimePolicy` passes only the values the dispatcher reads.
   `DEFAULT_RUNTIME` carries the field with the other defaults, so the bundled
   default object has it too, and nothing in the dispatcher reads it there: it
   sizes deadlines and stops.
6. **Generated artifacts change for every target.** At defaults every native
   timeout grows by the 4 s the allowance gained (1 s → 5 s), so committed
   example artifacts are rebuilt in the same change (ADR-0006), and the release
   that ships it names the change in its highlights.

## Consequences

- At defaults a `PreToolUse` deadline becomes 10 s on Codex, Claude and Copilot
  (5 s handler + 5 s allowance). Codex's `SessionEnd` keeps 3 s: Codex clamps
  that event, and the allowance takes the 1 s that is left. A plugin with a
  `session.end` hook and the default 5 s handler budget still cannot build for
  Codex, because the handler budget alone exceeds the cap. That is pre-existing,
  unchanged, and the refusal names the fix. Claude's `SessionEnd` cap is 60 s,
  so the 10 s default sits well inside it; only when the handler budgets exceed
  55 s (60 s minus the allowance) does that cap shrink the allowance.
  (Amended 2026-12-09: 1.5 s is Claude's default shared `SessionEnd` budget,
  and 60 s is what a settings-file hook's timeout can raise it to for the
  session, which covers project delivery. A plugin's own timeout cannot raise
  it, so a package-delivered `SessionEnd` dispatch runs under the default unless
  the user sets `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`. In
  `.capture/claude-hook-outputs` such a hook doing 3 s of work was cancelled, its
  last heartbeat 2.3 to 2.6 s after its process started; no 1.5 s cutoff was
  measured. The generator keeps the 60 s cap for both deliveries.)
- The dispatcher's handler timer is unchanged, so a hung handler still ends at
  its budget; the added time covers a slow start, or a process that died before
  it answered. The visible cost is a longer wait before the harness gives up on
  a wedged process.
- A consumer on a slower host raises `processAllowanceMs` and nothing else
  changes. Budgets that already fit stay as they are.
- A project integration generated by an earlier version reports its hook files
  as modified until `sync` runs again, because the native timeouts changed.
- The playback lane goes back to the product policy, so the CI gate exercises
  the artifact a consumer gets instead of a lane-only budget. The capture
  reproduces its tighter configuration by overriding both the handler budget and
  the allowance.
- No harness shape is claimed here. `.capture/codex-hook-failure` measured
  Codex's deadline behaviour; the allowance is a build-time number that only
  adds headroom to it.

## Alternatives considered

- **Raise the `+ 1` constant.** One line, no surface. It fixes the instance,
  leaves no escape hatch, and keeps a policy number inside a derivation nobody
  can find.
- **A per-hook `processAllowanceMs`.** Start-up is per process, so a hook-level
  value would be ignored for every hook but one, or multiply the deadline; and
  it would let a guard declare a smaller margin than the one protecting it.
- **Clamp the deadline to the cap.** The reasoning in `assertNativeTimeoutFits`
  still holds: lowering only the manifest leaves the bundle's budgets unchanged
  and hides the mismatch. Only the allowance, which is not a handler budget, may
  shrink.
- **Leave it to playback tuning (the first shape of this change).** The lane
  would carry a second copy of the same policy, divergent from the product, and
  the fail-open would remain for consumers. The capture supplies the number, so
  the number belongs in the model.

## Amendment — 2026-12-08: the native half of `onHookError: "block"`

The allowance made a native timeout rarer; it could not make one safe. A guard
whose process fails still failed open, under either policy, because the failure
happens where only the harness sees it. Claude Code (2.1.295) and Codex
(0.173.0) now offer a per-handler `onFailure: "block"`, which turns a hook that
cannot start, exits with an unexpected code, times out, or prints invalid output
into the event's block (`.capture/hook-on-failure`).

1. **`onHookError: "block"` now also asks the harness to block on a failed hook
   process**, by emitting `onFailure: "block"` on the Claude Code and Codex
   entries. The default, `"continue"`, emits nothing, so the native hook
   entries a default build writes are unchanged. The bundled runtime is not:
   the same change fixes the Codex reply encoding (point 6) and the
   surrogate-safe clipping of context and notifications, so default Codex
   runtimes and the committed example bundles differ.
2. **Only on the events where the dispatcher already blocks a failing
   handler**: the native events whose `<event>.block` capability the target
   rates. That means PreToolUse, UserPromptSubmit and PermissionRequest on both,
   and PreCompact on Claude Code. The guarantee stays one guarantee, whichever
   side of the process boundary fails. A test holds each adapter's event set to
   its profile.
3. **Never on other events**, because there the switch means something
   `onHookError` never claimed, and on Codex three of those are hazards:
   - a SessionEnd handler set to `block` is dropped with a warning;
   - a Stop hook that keeps failing under `block` keeps the turn going without
     end;
   - a SessionStart failure under `block` ends the turn.
4. **No version gate.** Builds before the feature ignore the key and still run
   the entry with the rest of the file applied. Emitting it costs those builds
   nothing, and they keep failing open on a native failure, as before. The
   evidence is bounded:
   - observed on Claude Code 2.1.238 and 2.1.294 (plugin and project settings)
     and on Codex 0.148.0 and 0.172.0;
   - not observed on Claude Code 2.1.139 through 2.1.237, the bottom of its
     supported range, which starts at 2.1.139 because generated exec-form hooks
     run only from that build (`.capture/claude-exec-form`). The capture also
     ran Claude Code 2.0.0, below the range, where generated hooks do not run
     at all; with shell-form entries it ignored the key the same way;
   - for Codex 0.140.0 and 0.147.0, the bottom of its range, by source
     inspection only: there `HookHandlerConfig` and `MatcherGroup` are not
     `deny_unknown_fields`, as on 0.148.0.
5. **Internal errors still fail open.** The command shims exit 0 on their own
   caught errors, with an empty or valid reply, so the switch cannot turn a
   Hooknostic defect it reports into a block. Only what the shim cannot catch
   (the bundle failing to load, the process dying, a reply cut short) counts as
   a failure, and that is the case this amendment exists for.
6. **Every reply must be one the harness accepts.** Under the switch, a reply
   the harness rejects is a failure too, so it blocks. Codex rejects a deny or
   `decision: "block"` with an empty reason, and `updatedInput: null`, and
   without the switch it dropped them and let the action go ahead
   (`.capture/codex-reply-acceptance`). "Empty" is Rust's `trim`, so a reason
   of U+0085 alone counts. A reply carrying an unpaired surrogate is rejected
   too (Codex parses with serde_json): with one in a deny's reason the call
   ran, and with one in a rewrite the original call ran. The runtime produced
   one whenever a context budget cut through an emoji, and a hook can write one
   itself (`"👋".slice(0, 1)`). The fixes:
   - the Codex encoder sends a default reason for one that is empty by Rust's
     rule;
   - it replaces an unpaired surrogate in context, a reason or a notification
     with U+FFFD, which Codex accepted;
   - a rewrite that is not a plain object, or holds an unpaired surrogate in a
     key or a string, is refused at dispatch (HN401), never altered. Both are
     judged on the frozen copy dispatch reads once, when it accepts the
     rewrite (ADR-0003, 2026-12-09 amendment), not on the hook's own value,
     which a Proxy can answer differently each time; an Array subclass, which
     can override its own methods, is refused by the SDK's JSON-value rules.
     Later hooks see that copy and the encoder sends it, so Codex runs the
     command they checked;
   - the runtime clips context and notifications at a character boundary;
   - a test feeds the built Codex shim every effect its capabilities admit and
     holds each reply to Codex's parser rules.

   Claude Code's replies have not had the same audit. It and GitHub Copilot CLI
   did accept an unpaired surrogate in context and in a deny's reason, and put
   U+FFFD in its place (`.capture/reply-surrogates`), so the repair stays in the
   Codex encoder.

Consequences: a consumer who chose `"block"` gets a gate that holds when the
gate's own process breaks. They also get the cost of that:

- **Codex trust.** On codex-cli 0.173.0 and later an entry's trust hash
  includes `onFailure` (by upstream source: `discovery.rs`, test
  `failure_policy_is_preserved_in_discovery_and_trust_hashes`). Switching the
  policy, or rebuilding or syncing a `"block"` project with a release that
  emits the key, changes the three entries, and Codex can skip them until they
  are trusted again: a fail-open consequence of a fail-closed setting. The
  docs tell consumers to re-approve each entry and confirm a harmless deny by
  its effect.
- **Broken installations block,** on every call the native entry receives,
  which can be wider than the hook's portable match: Codex's PreToolUse entry
  has no native matcher on its recommended range. A missing Node or runtime
  blocks on every route. An edited runtime blocks only where Codex's
  `hooknostic sync` bootstrap checks owned files; Claude Code runs it as
  edited.
- **Slow starts block.** A process allowance too small for the host now blocks
  the guarded actions instead of letting them through; `processAllowanceMs`
  remains the remedy.

A playback drive breaks one entry's runtime path and requires the block from
the build the profiles' live-probe record names. A default build, as the
control, must fail open.

## Amendment — 2026-12-10: Codex PreCompact

Codex now rates `context.compact.before.block`. A PreCompact reply of
`continue: false` skips the compaction and interrupts the turn, on every build
probed from 0.148.0 (`.capture/codex-model-request`). So by point 2 of the
2026-12-08 amendment, Codex's PreCompact entry gets the switch too. It was
emitted only after the native half was observed: on an auto-compaction over the
loopback model, codex-cli 0.173.0 and 0.175.0 were each driven with three arms
per failure:

- a PreCompact hook that exited 1, or that outlived its 3 s timeout, under
  `onFailure: "block"`: the compaction was skipped and the turn interrupted. No
  compaction request was sent, PostCompact and Stop did not run, and `codex exec`
  exited 1. That is the same outcome as `continue: false`;
- the same failure with the key unset or `"continue"`: the compaction ran;
- a hook that succeeded under `"block"`: the compaction ran.

The observations are in `.capture/hook-on-failure/observations.json`. Point 2's
list therefore reads PreToolUse, UserPromptSubmit, PermissionRequest and
PreCompact on both harnesses, and the guarantee holds for Codex PreCompact
whichever side of the process boundary fails. A manual `/compact`, and the builds
between 0.173.0 and 0.175.0, were not driven. Builds before 0.173.0 ignore the
key, as point 4 says. The Codex trust consequence now covers four entries.

## Amendment — 2026-12-10: a Claude package's SessionEnd budget warns HN111

The 2026-12-09 note under Consequences found that a plugin's own `timeout`
does not raise Claude Code's shared SessionEnd budget, 1.5 s by default per the
hooks reference, so a package-delivered `session.end` hook can be cut off
(`.capture/claude-hook-outputs`, section 3). Until now only the documentation
and the `session.end.observe` rationale said so. The build now warns.

1. **HN111 is new, and a warning.** A Claude target with `delivery: "package"`
   warns when the handler budgets of the `session.end` hooks on its one
   SessionEnd entry total more than 1,500 ms: each hook's `timeoutMs`, or
   `runtime.timeoutMs` when it declares none. They are summed because one
   dispatcher runs them in turn under the one shared budget, and the warning is
   raised once per target, naming each hook, its budget and the emitted
   `timeout`. The build report records it; the 60 s cap, the target's
   generated artifacts and the build's exit status are unchanged.
2. **It compares handler budgets, not the emitted `timeout`.** The deadline is
   handler budgets plus `processAllowanceMs` (point 2 above), which is 5 s by
   default and plugin-wide. A test on the emitted value would fire for every
   package `session.end` hook, and only cutting the allowance would silence it,
   which would shrink every other event's start-up margin. A hook's own
   `timeoutMs` is what an author can honestly lower, and the dispatcher
   enforces it. So 1,500 ms or less between them silences the warning.
3. **The generator decides it** where it emits the entry, and hands it to the
   build through `AdapterCompileOptions.warn`. The build stamps the target and
   the `warn` severity, so no `components.*` or `compatibility` setting makes
   it fatal. A generator's refusal is still a thrown error, reported as HN301.
4. **Its wording cites only the evidence.** The 1.5 s default and the 60 s
   ceiling are the reference's figures. The capture's builds come from the
   profile's `claude-session-end-budget-*` records, which the
   `session.end.observe` rating now cites (ADR-0043), and the capture shows
   what it measured: 3 s cut, 1 s and none finished, and the variable and
   project delivery each letting 3 s finish.

HN106 was considered and not used. It reports an Agent Plugin component that a
harness treats differently from the specification, only where the projection
runs, and `components.onDeviation: "error"` makes it fatal. HN103 is the
runtime's report of a budget it enforced. Project delivery, other harnesses and
other events never warn.

## Amendment — 2026-12-15: a failing handler blocks wherever the target can block

Point 2 of the 2026-12-08 amendment puts the native switch on "the native events
whose `<event>.block` capability the target rates", because those are where the
dispatcher blocks a failing handler. The dispatcher did not quite do that. It
asked the failing hook's own capability view, and the compatibility floor
filters that view: below `compatibility.minimum`, a capability the hook does not
declare `required` reads as unsupported. An observer declares nothing. Three
blocks are rated below exact, all approximate: Codex `context.compact.before`,
and `permission.request` on OpenCode 1.x and 2.x. At the default floor,
`"emulated"`:

- **Codex.** A `context.compact.before` handler that threw or timed out let the
  compaction run. The same hook's process exiting 1 blocked the compaction
  through `onFailure: "block"`, so the guarantee split at the process boundary.
- **OpenCode 1.x.** A failing `permission.request` handler left the ask pending
  for the user instead of rejecting it.
- **OpenCode 2.x.** The same gap, but only in a build that admits the hook below
  the floor. Its `permission.request.observe` is approximate too, so the build
  admits such a hook at minimum `"approximate"`, where the block was visible, or
  under `onBelowMinimum: "warn"`, where it was not.

The owner chose to change the code, not the promise.

1. **A handler that throws or times out is judged against the target's own
   ratings.** Under `onHookError: "block"` it blocks wherever the target rates
   `<event>.block` anything but unsupported, at every minimum. The floor says
   which effects a hook may rely on. The policy's block is the consumer's
   setting, not an effect any hook returned.
2. **Nothing else changes.** `ctx.capabilities` keeps the floor, so below it a
   hook that does not declare the block `required` still reads it as
   unavailable, and a `block(...)` it returns is still refused as HN401. A hook
   that declares it `required` sees it and can return it, as before, in a build
   that admits the hook below the floor (`onBelowMinimum: "warn"`). A refused effect (HN401) still blocks under
   `"block"` only where the failing hook's own view has the block. Judging it by
   the target instead would let a hook below the floor get its block through
   by being refused, which would empty the floor for the one effect it hides.
3. **The failure stays on record.** The block's reason is
   `hook "<id>" failed: <message>`, the error is reported as before, and no
   later handler runs.
4. **A timeout counts even when the handler settles on the abort.** The timer
   used to abort the hook's signal before it failed the race. A handler whose
   own promise resolved in an abort listener was then first in line, so the race
   took its result: no timeout was recorded, nothing blocked, and later handlers
   ran, under either policy and at any minimum. The timer now fails the race
   first and aborts after.

Consequences of points 1 to 3 apply under `"block"` only. The default
`"continue"` is unchanged by them, and so is every generated hook entry; the
bundled runtime changes, so the committed example bundles differ. Point 4 applies
under either policy: a handler that settles on the abort after its budget is now
reported as `hooknostic timeout [<id>]`, whatever it returned is dropped, and
under `"block"` it blocks where the target can.

- **Codex ends the turn.** A `context.compact.before` handler that throws or
  times out now answers `continue: false` at every minimum. Codex then skips the
  compaction and interrupts the whole turn: no compaction request is sent, no
  further model request follows, Stop does not run, and `codex exec` exits 1
  (`.capture/codex-model-request`). That is what the native switch already did
  for a failed process (2026-12-10 amendment), and why the block is rated
  approximate. A compaction hook that can throw ends the user's turn; keep such
  hooks from throwing, or keep `"continue"`.
- **OpenCode 1.x rejects the ask.** A failing `permission.request` handler now
  answers the ask with `response: "reject"` through the server API, and the turn
  halts as for any rejected ask (1.18.25). It is still best-effort, as the
  rating says: without a client or the ask's ids, or when the reply fails, the
  ask stays with the user.
- **OpenCode 2.x denies it,** where the build admits the hook: `deny` is written
  onto the evaluation. The call fails as an ordinary tool error, and the
  execution goes on.
- **Nothing else moves.** Every other `<event>.block` a shipped adapter rates is
  exact on every range, so no other target or event changes.
- **Point 2 of the 2026-12-08 amendment now holds as written.** The native
  switch covers exactly the events where a failing handler blocks, on both sides
  of the process boundary.
- **A hook source that throws while it loads is not a failing handler.** On the
  command harnesses the shim reports it as `hooknostic internal` and exits 0, so
  neither the dispatcher nor the native switch blocks: the call proceeds without
  hooks, under `"block"` too.
- **Point 5 of the 2026-12-08 amendment is about the command shims.** The
  OpenCode 2.x shim has had one exception since #355. While a hook's
  `requestApproval` is due, an internal error blocks the call instead of
  releasing it unapproved, whatever `onHookError` says. That covers an earlier
  hook's rewrite that cannot be written, and an approval request that cannot be
  built. The internal error is reported first.

Tests hold all three through their real profiles and shims, the built Codex
command shim and both OpenCode plugin modules, at each minimum, for a throw and a
timeout that settles on the abort, and under `"continue"` as the control. A
mutant that judges refused effects by the target fails the HN401 cases.

## Amendment — 2026-12-19: a wait before the handlers is budgeted beside them

Decision 2 gives a deadline two parts, the handler budgets and one allowance.
GitHub Copilot CLI's dispatcher now does a third kind of work on `agentStop`.
Where a `turn.stop` hook declares `turn.stop.lastMessage`, it waits for the
session event log to hold the stop before any handler runs, and starts no wait
once 1 s has passed (ADR-0027, 2026-12-18 amendment). That wait is not a
handler's, and it is not process start. Left out of the deadline it came out
of both: a 500 ms handler budget under a 500 ms allowance gave `timeoutSec: 1`,
and a transcript that never arrived spent that whole second before the handler
ran.

1. **A deadline may have a third part: the dispatcher's own wait before its
   first handler.** `ceil((sum of budgets + wait + processAllowanceMs) / 1000)`
   seconds; `nativeTimeoutSeconds` takes the wait as `gatherMs`. It is zero for
   every event of every other target, and for every Copilot event but
   `agentStop`, so decision 2 holds there as written.
2. **It is added only where the wait can happen.** Copilot's generator adds it
   to the `agentStop` entry when a hook that reaches the event declares the
   field and the target's range rates it: what the shim asks before it reads.
   A plugin that declares no such field keeps the deadline it had.
   (2026-12-19: the shim asked it of the plugin it loaded, and the generator
   of the build's IR, so the two could disagree and a shim could wait where
   no second was added. It is now one decision, made at build time from the
   IR's hooks, `copilotGathersStopTranscript`: the generator sizes the
   deadline by it, and the generated entry hands it to the shim, which never
   waits without it. The build passes those hooks to the entry as
   `ShimEntryOptions.hooks`. The shim still asks the loaded plugin as well,
   and does not wait under an entry registered for another event.)
3. **One constant.** The amount is the reader's own bound, which the generator
   imports, so the deadline cannot fall behind the wait.
4. **Under a cap it is part of what must fit** (decision 3): it is budgeted as
   a handler is, and the allowance takes what the cap leaves after both.
   Copilot caps no event, so no build is refused by this today.
5. **Still build-time only** (decision 5). The shim's bound is a constant, and
   the dispatcher still reads nothing of the allowance.

Consequences:

- A Copilot `agentStop` entry whose hooks declare the field has a deadline 1 s
  longer: 11 s at defaults. No other entry and no other target changes. The
  committed examples declare no field, so their native deadlines are
  unchanged. Their Copilot runtime artifacts are rebuilt, as for any change
  to the shim: they hold the reader, and since 2026-12-19 their entries no
  longer tell the shim it may wait.
- The 1 s bounds the shim's waits, not the hook. A look under way when it
  passes is finished, and is the last look if it read the file; one that
  found the file unchanged and read nothing is followed by one last look. A
  timer that fires late is not cut short. That overrun comes out of the
  allowance, as a slow start does, and a filesystem call that stalls is not
  bounded.
- What Copilot does to an `agentStop` hook that outlives its `timeoutSec` is
  not captured, so nothing is claimed about a wait that does outrun it.
