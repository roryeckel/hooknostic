# OpenCode v2 plugin routes

These probes cover plugin routes that `@opencode/plugin` added after the
2.0.17 baseline. Each route was a candidate for a cell the v2 profile rated
unsupported or approximate. Every result below comes from a run, not from the
route's type definitions.

## How the probes run

- **Plugin.** `routes-probe.js` is loaded beside `../opencode-v2/capture.js`,
  without generated hooks. Each callback rereads a control file at
  `HKN_ROUTE_CONTROL`, so one `serve` process runs every scenario. Its records
  go to `captured/events.jsonl` as `route.*` rows.
- **Scenarios over `serve`.** `routes-audit.mjs` runs them under
  `drive.mjs route-assert`, `route-idle`, `route-instructions` and
  `route-form`. Results are written to `routes.json`.
- **`opencode run`.** `drive.mjs route-assert-run` runs with `--auto`, and
  `route-assert-run-manual` without it.
- **The real TUI.** `tui-probe.mjs` drives it under node-pty and rebuilds the
  screen with `@xterm/headless` (`drive.mjs route-approval-tui`,
  `route-form-tui`). The raw stream positions the cursor for each character,
  so it cannot be read as text.

## Isolation, and runner changes after these observations (2026-12)

The observations below were recorded before the runner changed as follows,
and were not captured again:

- Every `route-*` mode runs through the drive's launch (`scripts/isolated-launch.mjs`;
  `../opencode-v2/README.md`, "Runner changes after these observations"). Before,
  OpenCode inherited the host's environment, with only `HOME`, `USERPROFILE`
  and the XDG folders redirected.
- The TUI modes open their terminal through the repository's shared PTY host
  (`scripts/pty-process.mjs` `startPtyHost`, `scripts/pty-host.mjs`), a
  separate process with the launch's environment in the project. node-pty
  starts the Windows console host, and on kill its console-list helper, from
  the process that owns the terminal; before, that was the drive itself, with
  its own environment and folder. The host ends after the TUI exits, after a
  kill, and when the drive dies (`docs/testing.md`, "The shared PTY host").
- On macOS the host checks node-pty's `spawn-helper` first and refuses with
  the repair when it cannot run (`scripts/pty-helper.mjs`; `docs/testing.md`,
  "node-pty on macOS").

All runs were on Windows on 2026-12-08, against the loopback session model
(`../opencode-v2/session-model.mjs`) with isolated XDG state, using scratch
installs of `@opencode/cli`. The model's replies are constructed. The hook
payloads, permission requests, bus events and screens are OpenCode's.

```
HKN_OPENCODE_BINARY=<install>/node_modules/@opencode/cli/bin/opencode.exe \
  node --experimental-strip-types .capture/opencode-v2/drive.mjs route-assert
```

## `ctx.permission.assert`: `tool.before.requestApproval`

**Question.** Can a `tool.before` hook ask the user to approve a call, and
what happens under `serve`, under `run` and in the TUI?

**Availability.** `ctx.permission.assert` is a function from 2.0.29. It is
missing on 2.0.28 and 2.0.17, and a call there throws a TypeError
(`route-assert-run-manual`).

The probe asserts from `execute.before` for the model's shell call. Its input
was `{ sessionID, agent, action, resources, source: { type: "tool",
messageID, id }, metadata }`. The scenarios ran over `serve` on 2.0.29 and
2.4.6, with the same results except where noted:

| Scenario | What happened |
| --- | --- |
| Session rules allow everything | `assert` resolved without asking, and the call ran |
| The same, with an evaluate hook that turns the request's `allow` into `ask` | One pending permission (action `hooknostic-approval`). Allow once: `assert` resolved and the call ran |
| Forced ask, Reject | `assert` rejected with `Permission.DeclinedError`. Rethrown, it stopped the call, and the execution ended interrupted (reason `shutdown` on 2.0.29, `user` on 2.4.6) |
| Forced ask, Reject with a message | `assert` rejected with a `Tool.Error` carrying the message. Rethrown, it stopped only the call: the model read `{"error":{"type":"permission.rejected","message":...}}` and the execution succeeded |
| A deny rule for the action | `assert` rejected with `Tool.Error` "Permission denied: hooknostic-approval" without asking. No evaluate hook saw the request |
| Rules that ask for every action | The request asked, then the tool's own `shell` prompt asked too: two prompts. Under the action `shell` there were also two prompts |
| Forced ask, Always, then a second call | The second call asked again. Without `save` patterns nothing is remembered; the tool's own `shell` Always was remembered |
| `run --auto` | The forced request was approved unasked, and the call ran |
| `run` without `--auto` | Rejected with a `Tool.Error`: "This non-interactive run cannot ask the user for permission, so the request was rejected. Continue without this action." The call did not run |
| TUI, 2.4.6 (`route-approval-tui`) | Under the pending shell call: "Permission required", "Call tool hooknostic-approval", "Tool: hooknostic-approval", with Allow once and Reject. `metadata.reason` was not shown. Escape rejected it, the call did not run, and the execution ended interrupted |

**Outcome.** Implemented as approximate, for target ranges from 2.0.29. The
shim asserts under its own action, `hooknostic-approval`, with the tool's name
as the resource and the reason in `metadata`. Its own action keeps the user's
rules for the tool meaningful, and the dialog names the request. An evaluate
hook turns only that request's `allow` into `ask`; a deny never reaches the
hook. Any rejection is rethrown as it came. `assert` resolves without asking
for an evaluation left at `allow` (the allow-rules row above), so a resolved
`assert` is not taken as approval. Nor is an evaluation seen at `ask`: the
host may evaluate a request more than once, and a later permission hook can
turn `ask` back into `allow`, so an intermediate `ask` says nothing about what
the host did.

The host's own signal is `permission.asked`. Each request carries an id in its
`metadata`, which 2.0.29 and 2.4.6 pass on to the evaluation and to that event.
The route probe recorded, with one counter, when its assertion settled and
when each permission event reached its subscription (`route-assert`,
`route-assert-run`, 2.0.29 and 2.4.6):

- Wherever the host asked (Allow once, Reject, Reject with a message, Always,
  rules asking for every action, `run --auto`), `permission.asked`, with the
  request's `metadata`, session and action, arrived before `assert` settled.
- Where it did not ask (an allow rule, a deny rule), no `permission.asked`
  came.
- `permission.replied` came after `assert` settled, with no `metadata`.

So the call goes on only after the shim heard `permission.asked` for that
request id, session and action, and for the same tool call: the event's
`source` (`type` tool, `messageID` and call `id`), which both builds carried on
the evaluation and on `permission.asked`. The evaluate hook makes only that
call's evaluation ask, and a call without those ids is blocked unasked. It
waits at most 2 s after `assert` resolves,
in case the subscription runs late. Otherwise it is blocked: when the host did
not ask, whatever an evaluation said on the way, when the request cannot be
built, or when an earlier hook's rewrite of the call could not be written. A
rewrite the shim cannot write in place (anything but an object replacing an
object input, such as `replaceInput(null)`, a string or an array) is refused
before that (HN401), and the call is asked about as it stands.
On a build without `assert`, the call is blocked too. The request id is
visible to other plugins. It only correlates, and the event is what proves the
host asked; a co-loaded plugin that answers the permission API itself is
beyond what the shim can check. Nor is it unique across plugins: it is a
random prefix per loaded bundle and a counter, so two Hooknostic plugins'
request ids coinciding for the same call is negligible but possible.

The rating is approximate rather than exact because:

- under `run --auto` it is no human approval gate: OpenCode replies `once`
  itself, with no one asked (plain `run` rejects, and the call does not run);
- the reason is not shown;
- a deny rule denies without asking;
- rules that already ask for the tool produce two prompts.

The generated shim is checked end to end by `../opencode-v2/drive.mjs
approval` (README, "Approval from a tool.before hook") and its fixtures in
`fixtures/opencode/2.0/approval/`. The profile splits at 2.0.29.

## `ctx.session.instructions.entry`: context cells

**Question.** Can instruction entries carry `session.start.context.add` or
`prompt.before.context.add`, and perhaps `tool.after.context.add` and
`tool.error.context.add`? For each nonce in the recorded requests: where does
it first appear, under which role, how long does it last, and does it survive
compaction?

**Availability.** `put`, `list` and `remove` exist from 2.2.0. On 2.1.4
`ctx.session.instructions` is undefined. The probe (`drive.mjs
route-instructions` and `route-instructions-more`) found the same behaviour
on 2.2.0 and 2.4.6:

| Put or change | Where the model read it |
| --- | --- |
| Before the session's first model request (at `session.created`, or in the first prompt hook) | In the system message, as `<context key="k">value</context>`, from the first request on. A put at `session.created` followed at once by a prompt still made the first request (2.4.6, one run) |
| In a later prompt hook | A user-role `<system-update>` just before that prompt, around `&lt;context key="k"&gt;…&lt;/context&gt;`. `<`, `>` and `&` in the value become entities; quotes do not. The system message does not change |
| In `execute.after` | The same `<system-update>`, after the tool result, at the next step |
| A new value for an existing key | `The context under "k" changed and supersedes the previous value:` and the new value. The system message keeps the old one |
| `remove` | `The context under "k" no longer applies. Disregard it.` The system message keeps the block |
| Compaction | The compaction request had the entries. Afterwards every entry, including one only announced before, was in the system message |

Every announcement stays in the history that later requests carry. A key must
match `^[a-z0-9][a-z0-9._-]*$`; a key with capitals or a colon is rejected
with a validation error.

**Outcome.**

- **`prompt.before.context.add`: implemented** (approximate) for ranges from
  2.2.0. The prompt hook puts one entry per prompt per plugin when the
  prompt is posted.
  An entry is session state, announced at the session's next request, so the
  prompt's first request has it when the prompt starts an execution or is
  steered into a running one, where it is announced just before the prompt.
  A prompt queued behind a running execution has its context announced in
  that execution's next request, a step before the queued prompt arrives
  (`drive.mjs prompt-context`, 2.2.0 and 2.4.6). The shim removes no entry:
  a removal announces "no longer applies. Disregard it." while the old block
  stays in the system message, so it would not make context turn-local. The
  key was `hooknostic-prompt-` and the message id, with each capital written
  as `.` and its lower case (message ids carry capitals); the captures here
  were made with that key. It is now `hooknostic-prompt-<plugin>-<prompt>`:
  `<plugin>` is the first 12 hex digits of the SHA-256 of the id the
  generated entry gives OpenCode (`hooknostic.<plugin name>.<target id>`),
  and `<prompt>` is the message id written as before. With the earlier key,
  two plugins adding context to one prompt wrote one key, and the second put
  superseded the first (the table above). Two plugins' entries now coexist,
  on the captured behaviour that distinct keys do, and a shim test shows it;
  no capture ran two plugins. `<plugin>` is a 48-bit prefix of a hash of
  the id's UTF-16 code units, so two plugins installed together sharing it is
  negligible but possible, and then the later put replaces the earlier
  context, as before. No capture records a length limit for keys,
  and none is claimed. The rendering differs
  between the first prompt and later ones. Values are escaped in an
  announcement. Entries accumulate and come back in the system message after
  a compaction. `../opencode-v2/drive.mjs prompt-context` checks this end to
  end, with fixtures in `fixtures/opencode/2.0/instructions/`.
- **`session.start.context.add`: not implemented.** `session.start` comes
  from the event subscription, so a put races the first request. The race was
  not lost in the probe, but nothing orders the two. A server's first session
  can precede lazy plugin setup and so reports no `session.start` at all.
- **`tool.after.context.add`: not implemented.** A put per call would leave
  every call's context in force for the rest of the session. One key per
  session would tell the model that each value supersedes the last. Neither
  matches context added beside one tool result.
- **`tool.error.context.add`: not probed for a failing call**, so it is left
  as it was.

## `ctx.session.form`: a user-only notice?

**Question.** Can a form carry `session.start.notify`, `turn.stop.notify` or
`agent.stop.notify`: shown to the user, kept from the model, under the TUI
and `serve`?

**Availability.** From 2.4.5; on 2.4.4 `ctx.session.form` is undefined. The
probe created a form titled `hooknostic-form-notice` with one optional
string field, on 2.4.6:

| Scenario | What happened |
| --- | --- |
| `serve`, created after a succeeded execution (`route-form`) | `create` returned the form, and the bus published `form.created`. `GET /api/session/:id/form` listed it before and after the next turn. The next turn ran normally, and none of its model requests had the title or the field's label |
| The TUI, created in the prompt hook (`route-form-tui`, screen rebuilt with `@xterm/headless`) | `form.created` was published. The TUI showed no title and no field during the turn or after it; the turn completed. Escape did nothing visible |

**Outcome.** Not implemented. The model does not see a form, but the
built-in TUI does not show one either, so it is no notice a user would see.
Only a client that lists forms or reads `form.created` would show it.
`session.start.notify` and `agent.stop.notify` stay unsupported, and
`turn.stop.notify` keeps its approximate `session.synthetic` route. #67863
also says no hook was added and `Form.ask` is not exposed.

## `ctx.experimental.push.send`: not implemented

From 2.4.4 (`route.setup` on 2.4.4, 2.4.5 and 2.4.6). The 2.4.6 types say
`send({ id, sessionID, title?, body, attention? })`:

- it "runs this location's `send` hooks, then sends to the phones that want
  it", and "does nothing when no phone is registered";
- `clear(ids)` removes sent notifications;
- a `send` hook sees `{ id, type: "turn" | "form" | "permission" | "plugin",
  sessionID, directory, time, attention, data, title, body, skip }` and may
  change `title`, `body`, `attention`, `data` and `skip`.

Whether a notification reaches a phone, and what it shows, cannot be checked
without a paired phone, so this route stays unused and unrated.

## MCP evaluations carry `metadata.input` (from 2.3.0)

An MCP tool's permission evaluation carries `metadata: { input }` from 2.3.0
(`metadata: {}` on 2.0.17). Every capture had empty arguments, so it is not
shown that this is the call's input. Decoding it would add a normalized field;
[ADR-0047](../../docs/decisions/0047-opencode-v2-permission-mcp-input.md)
proposes the capture and the field.

## `experimental.idle`: `turn.stop.prevent`

**Question.** Can the idle hook replace the continuation that
`session.synthetic` starts after an execution ends? Is it one execution or
two? Is it called after a failure or an interrupt? Does it loop without a
guard? What does `background` hold?

**Availability.** On 2.0.17, 2.0.28 and 2.0.29 the hook registered without an
error and was never called. It was called on 2.2.4 and 2.4.6.

The probe (`drive.mjs route-idle`) records every call and, when the scenario
says so, admits `hooknostic-idle-continue #n` with `session.synthetic`, up to
a budget per session:

| Scenario | 2.4.6 | 2.2.4 |
| --- | --- | --- |
| No admission | One call, `background: []`, then the execution ended | Same |
| Admit once (`resume: true`) | One execution, one `succeeded`. The third model request of that execution had the text as a user-role message, and the hook was called again before the end | Same |
| Admit once with `resume: false` | The same as `resume: true` | Same |
| Admit up to 5 | Five continuations in one execution: seven agent requests and one `succeeded` | Same |
| Model failure (HTTP 400) | Not called; `failed` | Same |
| User interrupt | Not called; `interrupted` (`user`) | Same |
| Background child, reply 4 s late | Called with `background: [{ kind: "subagent", sessionID, childSessionID, agent: "General", description }]`, then the execution ended. The child's `<background-result>` started a second execution, whose call had `background: []` | The child ran in the foreground: one execution, one call with `background: []` |
| The same, admitting once | The admission continued the parent while the child still ran, before its result; the result then started a second execution | Admission was on for every session, the child included. The parent had not finished after 20 s (one run, not investigated) |

**Outcome.** Not implemented. Dispatching `turn.stop` from this hook would
change when and how often it fires on v2, so
[ADR-0046](../../docs/decisions/0046-opencode-v2-idle-stop.md) proposes the
options. It recommends a smaller first step: use the hook only to see a
background child, and let a prevention wait for the child's result.
