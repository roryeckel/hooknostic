# Codex: which hook replies does the parser accept?

Question: Hooknostic's Codex encoder (`packages/adapter-codex/src/apply.ts`)
turns every effect a Codex-rated capability admits into a hook reply. Does
Codex accept each of those replies, and what happens to the action when it
does not? Two of them are known to be fragile from the source: a deny or
`decision: "block"` with an empty reason, and `updatedInput: null`.

Source read first: codex-rs `hooks/src/engine/output_parser.rs`, the
`*CommandOutputWire` structs in `hooks/src/schema.rs`, and
`hooks/src/events/{pre_tool_use,post_tool_use,user_prompt_submit,stop,permission_request}.rs`,
at `rust-v0.148.0` (the range floor) and `rust-v0.175.0`. The parser's
acceptance rules are identical in both; 0.175.0 only adds the Interrupt
parser. Every output struct is `deny_unknown_fields`.

- PreToolUse: `permissionDecision: "deny"` needs a reason that is not empty
  after trimming; `"allow"` needs `updatedInput`, and serde reads
  `updatedInput: null` as absent; `"ask"` is unsupported. A rejected reply
  also loses its `additionalContext` (`pre_tool_use.rs`, the
  `invalid_reason.is_none()` guard).
- UserPromptSubmit, PostToolUse, Stop, SubagentStop: `decision: "block"`
  needs a reason that is not empty after trimming.
- PermissionRequest: an empty deny `message` is accepted; Codex substitutes
  "PermissionRequest hook denied approval".
- "Empty after trimming" is Rust's `str::trim`, which strips the Unicode
  White_Space property (`char::is_whitespace`). That is not JavaScript's
  `trim()`: Rust strips U+0085 NEXT LINE, which JavaScript keeps, and keeps
  U+FEFF, which JavaScript strips.
- Every reply is parsed with `serde_json` (`parse_json` in `output_parser.rs`),
  which refuses an unpaired surrogate escape such as `\ud83d` with no low half.
  `JSON.parse` accepts one, and `JSON.stringify` writes one for a lone
  surrogate.

**Live-probed on Windows, 2026-12-09, over the loopback playback model**, on
codex-cli 0.148.0 and 0.175.0, scratch `npm install --prefix` installs run from
their native binaries, with an isolated `CODEX_HOME` and no model credentials.
No model credits. The recorded runs' driver removed model credentials, then
every inherited name starting `CLAUDE` or `CODEX_`, and `AI_AGENT`, each only
as spelled in upper case. That removed Claude Code's Git Bash locator
(`CLAUDE_CODE_GIT_BASH_PATH`) too. It did not remove `HKN_CAPTURE_DIR` or
`TRACEPARENT`, so either would have reached Codex had the shell set it; the
records do not say whether one was set. Its `--version` read ran with the
shell's whole environment. The observations below come from those runs,
unchanged; nothing was recaptured.

The driver now removes an enclosing Claude Code session's variables through
the shared filter (`withoutClaudeSession`: `CLAUDECODE`, `AI_AGENT`,
`TRACEPARENT` and every `CLAUDE_*` name, keeping the locator), and inherited
`CODEX_*` and `HKN_CAPTURE_DIR` variables (`environment.mjs`), on Windows in
every spelling (`scripts/environment-names.mjs`). Its `--version` read runs
without them and without model credentials. The
U+0085, U+FEFF and surrogate cases were added the same day, after review, and
the deny, rewrite and U+FFFD surrogate cases after a second review.

## Method

```bash
node .capture/codex-reply-acceptance/drive.mjs --bin <codex.exe> [--only <case-prefix>] [--scratch <dir>]
node .capture/codex-reply-acceptance/compile.mjs
```

`--scratch <dir>` names the folder each case's own subfolder is made in, as
`.capture/README.md` describes; the harness runs in that subfolder's
`project/`. A relative path resolves against the current folder. Without it,
the subfolders go in the system temp folder, as in the recorded runs.

Each case registers the same probe hook on PreToolUse, PostToolUse,
UserPromptSubmit, Stop and PermissionRequest in project `.codex/hooks.json`.
Only the case's event replies, with an exact JSON reply. The scripted model
makes one `exec_command` call that writes a marker file. The drive records
whether that call ran, whether a rewritten command ran instead, how many agent
requests the model got, and Codex's own `hook: <Event> <Status>` lines. A Stop
reply is sent once, so a prevented stop ends on the next. PermissionRequest
cases use `approval_policy = "on-request"` with an escalated call.

`observations.json` holds every case, without scratch paths. The
reply-acceptance test in `packages/adapter-codex` holds its transcribed parser
rules to it.

## Observed (identical on 0.148.0 and 0.175.0 unless noted)

| Reply | Codex status | Effect |
| --- | --- | --- |
| PreToolUse deny, reason `HKN-DENY` | Blocked | call blocked; the model got "Command blocked by PreToolUse hook: HKN-DENY" |
| PreToolUse deny, reason `""` or `"   "` | **Failed** | **the call ran** |
| PreToolUse deny `""` with `additionalContext` | **Failed** | the call ran; **the context did not reach the model** |
| PreToolUse deny, reason `hooknostic: blocked by a hook` | Blocked | call blocked |
| PreToolUse deny, reason U+0085 | **Failed** | **the call ran** |
| PreToolUse deny, reason U+FEFF | Blocked | call blocked |
| PreToolUse `additionalContext` with a lone high surrogate (`\ud83d`) | **Failed** | the call ran; **the context did not reach the model** |
| PreToolUse `additionalContext` with a whole surrogate pair (control) | Completed | the context reached the model |
| PreToolUse deny, reason `HKN-DENY` and a lone high surrogate | **Failed** | **the call ran** |
| PreToolUse allow, `updatedInput.command` ending in a lone high surrogate | **Failed** | **the original call ran**; the rewrite did not |
| PreToolUse deny, reason `HKN-DENY` and U+FFFD | Blocked | call blocked; the model got the reason with U+FFFD |
| PreToolUse `additionalContext` `HKN-CONTEXT` and U+FFFD | Completed | the context reached the model with U+FFFD |
| PreToolUse allow, `updatedInput: {command}` | Completed | the rewritten command ran instead |
| PreToolUse allow, `updatedInput: null` | **Failed** | **the original call ran** |
| PreToolUse allow, `updatedInput` an array, a string, or `{cmd}` | Completed | the call did not run; the model got "hook returned updatedInput without string field `command`" |
| PreToolUse `additionalContext` only | Completed | call ran; context reached the model |
| UserPromptSubmit block, reason `HKN-BLOCK` or the default | Blocked | no model request |
| UserPromptSubmit block, reason `""` or U+0085 | **Failed** | **the prompt reached the model** |
| PostToolUse block, reason `HKN-POST-BLOCK` or the default | Blocked | the model got the reason in place of the output |
| PostToolUse block, reason `""` | **Failed** | the model got the output and no reason |
| Stop block, reason `HKN-CONTINUE` | Blocked | one more turn, the reason as a hook prompt |
| Stop block, reason `""` or `"  "` | **Failed** | **the stop went ahead** |
| PermissionRequest deny, message `""` | Blocked (0.175.0) | call rejected with Codex's default message. 0.148.0: PermissionRequest did not fire in `exec` |

## What this establishes

- A portable `block("")`, `blockContinuation("")` or `preventStop("")` on
  Codex failed open, under the default `onHookError: "continue"`: the call,
  prompt or stop went ahead, and a deny's context was lost. Under
  `onFailure: "block"` (0.173.0 and later) the same rejection turns into a hard
  block with a hook-failure message instead.
- `replaceInput(null)` silently ran the original call. Any other non-object
  rewrite reached the tool router, which refused the call.
- A reason of U+0085 alone is as empty to Codex as `""`.
- A reply carrying an unpaired surrogate is refused whole, wherever it sits:
  context, a deny's reason, or a rewrite. Hooknostic's runtime produced one
  whenever a context budget cut between the halves of a pair (an emoji at the
  cut), so an ordinary clipped `addContext` lost its context, and under
  `onFailure: "block"` denied the call. A hook can also write one itself
  (`"👋".slice(0, 1)`), and the shim sent it as written: an explicit deny
  then failed open under the default policy.
- U+FFFD in place of the half is accepted.

## Consequences recorded in the adapter

- The encoder sends `hooknostic: blocked by a hook` (`block`,
  `blockContinuation`) or `hooknostic: continue working` (`preventStop`) when
  the portable reason is empty or only Unicode White_Space, Rust's rule. The
  block-family replies above with those defaults were accepted, and they
  blocked.
- The runtime clips context and notifications at a character boundary, never
  between the halves of a surrogate pair, on every harness.
- The encoder replaces an unpaired surrogate in context, every reason, and a
  notification with U+FFFD (`well-formed.ts`). Claude Code and GitHub Copilot
  CLI make the same replacement themselves (`.capture/reply-surrogates`), so
  this repair is Codex's alone.
- `validateCodexEffect` refuses at dispatch (HN401) a rewrite that is not a
  plain object, or that holds an unpaired surrogate in any key or string,
  nested ones included, so `runtime.onHookError` decides, as for any effect a
  target cannot apply. A rewrite is never altered: a command with U+FFFD in it
  is not the command the hook wrote. Both rules judge the frozen copy
  dispatch reads once, when it accepts the rewrite (ADR-0003, 2026-12-09
  amendment), not the hook's object, which a Proxy can answer differently each
  time. An Array subclass, which can override its own methods, never gets that
  far: the SDK's JSON-value rules refuse it. Later hooks see that copy, cannot
  edit it in place, and the encoder sends it unchanged.
- `packages/adapter-codex/src/reply-acceptance.test.ts` feeds the built shim
  every effect a Codex-rated capability admits, under both policies, and
  requires each reply to pass the transcribed parser rules (unpaired
  surrogates and Rust's whitespace included) or be a clean HN401 refusal.

## Not established

- SubagentStop and SessionStart replies were not driven; their parser rules
  are the Stop and plain-struct rules above, by source.
- PermissionRequest on 0.148.0 (it did not fire in `exec`).
- macOS and Linux.
