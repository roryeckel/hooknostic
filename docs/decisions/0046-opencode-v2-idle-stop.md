# ADR-0046: OpenCode v2 stop prevention at the idle boundary

## Status

Proposed, 2026-12-08. Not implemented. Option A changes when, and how often,
`turn.stop` dispatches on OpenCode v2, so it needs the owner's decision.
Option B changes only how a prevention posts while a background child runs.

## Context

**Today.** On OpenCode v2, `turn.stop` dispatches from the event subscription
when a top-level execution ends. Prevention posts the reason with
`session.synthetic` and `resume`, which starts a new execution. So:

- The first execution has already completed when the hook decides.
- The continuation is a new execution, which reports `turn.stop` again,
  without `correlation.turnId`.
- Prevention does not wait for a background subagent (every child runs in the
  background from 2.3.0). The continuation can run and stop again before the
  child's result arrives and starts yet another execution.

**The new route.** OpenCode 2.2.1 added a session hook, `experimental.idle`
(#59437). It receives `{ sessionID, background }`, and input it admits runs in
the same execution. It was probed on 2.2.4 and 2.4.6
(`.capture/opencode-v2-routes`, "experimental.idle"). The hook was accepted
but never called on 2.0.17, 2.0.28 and 2.0.29.

- **Timing.** It ran once the session had finished its model work and had no
  pending input, before the execution ended. Once per idle boundary: each
  admission was followed by another call.
- **Admission.** Admitting the reason with `session.synthetic` from the hook
  continued the same execution. There was one `session.execution.succeeded`,
  and the model read the reason as a user-role message. This held with
  `resume: false` too.
- **No cap.** Admitting at every call looped five times in one execution,
  until the probe stopped. The host's step allowance resets at each idle
  boundary (#59437).
- **Failure and interrupt.** It was not called after a model failure or a
  user interrupt.
- **Background children (2.4.6).** It ran with `background: [{ kind:
  "subagent", sessionID, childSessionID, agent, description }]` before the
  parent's execution ended. The child's result then started a second
  execution, whose idle call had `background: []`. An admission while the
  child ran continued the parent before the result arrived.
- **Foreground children (2.2.4).** With admission on for every session,
  children included, the parent had not finished after 20 s. This was seen
  once and not investigated. The shim never posts to a child today, and
  either option below would keep that.

The `experimental.` prefix marks the hook as unstable upstream.

## Options

**A. Dispatch `turn.stop` from the idle hook** (on builds that have it) for a
top-level session's succeeded work. Prevention admits the reason in the same
execution. Failed and interrupted executions keep dispatching from the
subscription. While `background` is not empty, the dispatch waits: the child's
wake calls the hook again.

What A changes for hooks:

- `turn.stop` fires before the execution's end event, not after it. It may
  fire several times in one execution, once per idle boundary; today it fires
  once per execution.
- A prevented stop's next `turn.stop` keeps the prompt's `correlation.turnId`.
  Today it has none.
- With a background child, the parent reports no `turn.stop` until the child's
  result has been handled. Today it reports one when its own execution ends.
- `turn.stop.observe` is no longer only an observation after the fact. Its
  rationale, the reload handover (which follows executions) and the
  `run --standalone` cut-off would all need reworking.
- `lastMessage` comes from `session.text.ended` on the subscription. Whether
  the last text has arrived by the time the idle hook is called is not
  captured. That needs a probe before A.

**B. Keep dispatch where it is; use the idle hook only to see background
work.** Register the hook without admitting anything, and remember each
session's `background`. When a prevention is due after an execution whose
idle call listed a background child, post the reason with `resume: false`
instead of `resume`, so it waits for the child's result. The evidence for
that wait is on 2.3.0: a pending notice reached the model in the execution
the child's result started. Unprobed: whether a child that fails, or is
cancelled, still wakes its parent. If not, the reason waits for the next
prompt, as a notice does today. B changes no event's meaning, only when a
prevention's continuation runs.

B has a race. `turn.stop` dispatches from the subscription after the
execution ends, and the post comes only after the stop hooks return. A child
that finishes fast can wake the parent in between. Its result then starts the
next execution, and `background` as last seen is stale. A `resume: false`
post made after that wake has no child left to wake the session. The reason
waits for the next prompt, so the prevention is lost, or comes a turn late.
B would have to check, when it posts, whether the session has woken since the
stop: a later idle call, or an execution started. If it has, B must fall back,
for example to `resume` as the shim posts today. Which fallback reaches the
woken execution, and whether a `resume: false` post made while the child's
result is still queued reaches that result's execution, is not captured.

**C. Keep everything as it is** and document the idle route as evidence only.

## Recommendation

B first, after one more probe: a failed and a cancelled background child, and
a child fast enough to wake the parent before the stop hooks return (the race
above). B fixes the background-subagent gap without changing `turn.stop`. A
is the closer match to a stop hook, but it changes what `turn.stop` means on
v2 and needs the `lastMessage` ordering captured first. Either way, the
`experimental.` prefix argues for a version-split record and a playback test
that fails if the hook stops being called.

## Consequences if accepted

- A: a new v2 profile split at the build that proves the hook (2.2.4 is the
  earliest probed); `turn.stop.prevent` could rise from approximate, and
  `turn.stop.observe` and the `turnId` field rationale would be rewritten.
- B: `turn.stop.prevent`'s rationale loses "Prevention does not wait for a
  background subagent", on builds from the one that proves it.
