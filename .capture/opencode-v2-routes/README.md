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
hook. Any rejection is rethrown as it came. On a build without `assert`, the
call is blocked rather than run unapproved. The rating is approximate rather
than exact because:

- the reason is not shown;
- a deny rule denies without asking;
- rules that already ask for the tool produce two prompts;
- `--auto` approves the request unasked.

The generated shim is checked end to end by `../opencode-v2/drive.mjs
approval` (README, "Approval from a tool.before hook") and its fixtures in
`fixtures/opencode/2.0/approval/`. The profile splits at 2.0.29.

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
