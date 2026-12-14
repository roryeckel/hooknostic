# Interrupted turns: what does each harness's hook surface see?

Question, for ADR-0044: when a turn is interrupted (Esc, Ctrl+C, a declined
permission, an interrupt request), does a hook see it, when, with which
fields, can it do anything, and does the harness's ordinary stop event fire
too? Today `turn.stop` does not fire on an interrupt on Claude Code, while the
OpenCode v2 and pi adapters dispatch it for interrupted runs.

**Live-probed on Windows, 2026-12-09, over the loopback playback model**, in
the real TUIs under node-pty, with scratch installs and isolated homes
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME`), inherited `CLAUDE*` and
`CODEX_*` variables removed (by exact case in those runs, so a differently
cased spelling would have survived; see Method), and no model credits: Claude Code 2.1.337, codex-cli
0.175.0 and GitHub Copilot CLI 1.0.123. OpenCode and pi were not re-driven;
their evidence is listed below with its class.

The Copilot runner changed after these runs, which were not repeated.
`copilot-pty.mjs` now builds each process's environment, and its `--version`
call's, through `.capture/copilot/isolation.mjs`. Each process gets a scratch
account home in its own folder, with `HOME`, `USERPROFILE`, and on Windows
`APPDATA` and `LOCALAPPDATA`, and no inherited XDG directory. The runner
checks every home and state location before Copilot starts. The recorded
Copilot runs had a private `COPILOT_HOME`, but they inherited the account's
`HOME`, `USERPROFILE`, application data and any XDG directory, and their
`--version` ran with the shell's whole environment. Its terminal is now owned
by a host process of its own (the shared `scripts/pty-host.mjs`, through
`startPtyHost` in `scripts/pty-process.mjs`), started with that
environment in the process's folder, so node-pty's Windows teardown helper
inherits those rather than the runner's. The recorded runs created the
terminal in the runner.

**Copilot launch (2026-12-13).** `copilot-pty.mjs` now starts each process,
its `git init` and its `--version` read in a Copilot launch of the process's
run folder (`copilot-env.mjs` `interruptLaunch`, over
`.capture/copilot/isolation.mjs`). The launch's own home, application data,
temp, git configuration and XDG folders are in `<run>/tmp`. The probe's record
folder `HKN_CAPTURE_DIR` is one of the launch's checked locations. None of the
probe's own families (`CODEX_*`, `COPILOT_*`, `GH_*`, `GITHUB_*`) reaches
Copilot. A `--scratch` project, outside the run folder, is checked as the
start's work root. The temporary folder was inherited before. Nothing was
re-run.

**Session markers (2026-12-11).** What each runner's recorded runs removed of
an enclosing agent session's `AI_AGENT` and `TRACEPARENT`, and what changed:

- **Claude Code** (`claude-pty.mjs`): its sessions already removed both
  (`withoutClaudeSession`), so nothing changes for them. Its `--version` read
  had the shell's whole environment and now gets the session's filter.
- **Codex** (`codex-pty.mjs`): its sessions removed `AI_AGENT` but not
  `TRACEPARENT`, and its `--version` and `--help` reads had the shell's whole
  environment. `deleteClaudeNames` (`scripts/environment-names.mjs`) now
  removes both, and the reads get the session's environment.
- **Copilot** (`copilot-pty.mjs`): its sessions removed `AI_AGENT` but not
  `TRACEPARENT`, and its `--version` read removed neither. Copilot's builder
  (`copilotAccountEnv`, under `isolation.mjs`) and `deleteClaudeNames` now
  remove both.

So in the recorded Codex and Copilot runs an inherited `TRACEPARENT`, and in
their version and help reads an inherited `AI_AGENT`, would have reached the
harness had the shell set it; the records do not say whether either was set.
The observations are unchanged; nothing was recaptured.

## Method

```bash
HOOKNOSTIC_CLAUDE_BIN=<claude.exe> node .capture/interrupt/claude-pty.mjs [--scratch <dir>]
node .capture/interrupt/codex-pty.mjs --bin <codex.exe> [--scratch <dir>]
node .capture/interrupt/copilot-pty.mjs --bin <copilot.exe> [--scratch <dir>]
node .capture/interrupt/compile.mjs [--account <name> ...]
node .capture/interrupt/check-redaction.mjs
```

The three runners follow the shared conventions (`.capture/README.md`).
`--scratch` names the folder the harness runs in; the Claude and Copilot
runners run their two processes there one after the other, and without it each
process gets a new folder of its own. Each runner sets `HKN_CAPTURE_DIR` for
the probe hook to a records folder it built in its own temporary folder,
beside the isolated config folder, and removes credentials and an enclosing
agent session's variables with `scripts/environment-names.mjs`, in every
spelling a Windows child reads.

**The recorded runs came from the earlier version of the runners**, before
that change. Each process then ran in its own new temporary folder, the probe
read its folder from `HKN_PROBE_DIR` and wrote into `captured/` there, and the
environment filters matched names case-sensitively. The runners were not run
again after the change, because they isolate each harness's config folder but
not the account's home folder, so a run could not be shown to leave the real
home untouched. The committed observations are those of the earlier runs.

`lib.mjs` puts a proxy in front of the playback model. An agent-turn request
whose last user message carries `HKN-HOLD-<case>` is held, never answered,
and the proxy records when the harness gives up on it: that is a turn caught
with its model request pending. A prompt carrying `HKN-TOOL-<case>` gets one
shell call that waits 45 s, from the request's own tool schema. Every event
under test runs one probe hook that logs its payload, and the interrupt hook
answers with a `systemMessage` nonce to see where its output goes. Each case
types a prompt, waits for the moment, presses the key, then waits 6 s.

`compile.mjs` writes `observations-<harness>-<version>.json`: per case, the
hooks that ran and their full payloads (paths, session ids and transcript paths
kept, with the account name redacted to `user`, as in `fixtures/`), the held
request's timings, whether the notice was seen, the interrupt lines
on screen, and, for the turn after the interrupts, what the model was told.
The timings are `holdMs`, from the proxy holding the request to the harness
closing it (it includes the drive's own 2 s wait before the key), and
`keyToCloseMs`, from the key to the close, where the drive recorded when it
sent the key. The Codex drive did; the Claude and Copilot drives did not in
the runs recorded here, and record it from now on.

Redaction does not depend on the machine running `compile.mjs`. The account
names come from the capture itself, plus any `--account` given: every string
that begins with a Windows home path (`X:\Users\<name>\...`, such as a
payload's cwd) names one, and the name runs to the next separator, so it may
hold spaces, dots or apostrophes. Only two shapes are rewritten: that path
segment wherever it appears, and the project slug Claude Code derives from a
path (`X--Users-<name>-...`, every character but letters and digits made `-`).
A home path whose segment a separator closes is redacted even if its name was
not derived. Text elsewhere that contains the same letters is left as it is.

`check-redaction.mjs` holds the reducer to that. It reduces temporary copies
of the raw captures with the account renamed to `Jane.Doe`, `Two Words` and
`Ann O'Brien`, each with and without `--account`, and requires observations
byte-identical to the committed ones, with a plain mention of the name kept
and the path and slug beside it redacted. It passes; the previous reducer,
which stopped a name at a space or an apostrophe, failed 16 of its checks.

## Observed

| Case | Claude Code 2.1.337 | Codex 0.175.0 | Copilot 1.0.123 |
| --- | --- | --- | --- |
| Completed turn (control) | UserPromptSubmit, **Stop** | SessionStart, UserPromptSubmit, **Stop** | sessionStart, userPromptSubmitted, **agentStop** (`stopReason: "end_turn"`) |
| Key while the model request is pending | Esc and Ctrl+C: **Interrupt** `{source: "user", reason: "stop", via: "terminal"}`; no Stop; the held request was closed (key-to-close not recorded) | Esc and Ctrl+C: **Interrupt** `{turn_id, model, permission_mode}`; no Stop; the held request was closed 56 ms (Esc) and 2 ms (Ctrl+C) after the key | Ctrl+C: "Operation cancelled by user"; **no hook**. Esc did nothing while working ("ctrl+c interrupt") |
| Key while a shell call runs | Esc: **Interrupt** `{source: "user", reason: "stop"}` (no `via`); no PostToolUse, no Stop | Esc: **Interrupt**; no PostToolUse, no Stop | Ctrl+C: cancelled; **no hook** (no postToolUse, postToolUseFailure, errorOccurred or agentStop) |
| Esc on the permission prompt | (`--permission-mode manual`) PreToolUse, PermissionRequest, **Interrupt** `{source: "user", reason: "permission_denied", via: "terminal"}`; no Stop | not driven | preToolUse, permissionRequest, notification (`permission_prompt`); "Operation cancelled by user"; **no hook** after |
| A hook stops the turn | PermissionRequest `deny` with `interrupt: true`: **Interrupt** `{source: "system", reason: "permission_denied"}` | UserPromptSubmit `continue: false`: **no Interrupt** | not driven |
| The interrupt hook's `systemMessage` | **ignored**: on no screen and in no request | **rendered** as `↳ Hook · <message>` above "■ Conversation interrupted"; in no request | (no hook) |
| What the next turn told the model | the rejected tool result and `[Request interrupted by user for tool use]`; a prompt interrupted before any reply was put back in the input instead | the aborted call's output ended "aborted by user", then a `<turn_aborted>` user message: "The user interrupted the previous turn on purpose…" | not read |

Every Claude payload also carried `prompt_id` and `permission_mode`, and Codex's
the session, transcript path and cwd. Claude's interactive default here was
`permission_mode: "auto"`. Process A's `--allowedTools Bash` let its Bash call
run without a prompt, so those cases show nothing about how auto mode prompts.
The permission cases ran under `--permission-mode manual`, the prompting mode,
where the prompt they need rendered. In the loopback runs captured so far, auto
mode showed no permission prompt and PermissionRequest did not fire (2.1.283
interactive, `.capture/claude-permission-mode`), but the loopback cannot carry
auto mode's server-side check, so what auto mode prompts with that check
available is not established (`.capture/claude-hook-surface`).

## The other harnesses (not re-driven)

| Harness | Surface | Evidence |
| --- | --- | --- |
| Claude Code | `Interrupt` added in 2.1.335 ("fires when a turn is interrupted and says whether a person, another session or the system stopped it") | CHANGELOG; `InterruptHookInput` in `@anthropic-ai/claude-agent-sdk` 0.3.337 `sdk.d.ts` ("Fires once when an interrupt ends the main conversation's turn, except where the work goes on by itself or Claude Code is exiting. Its output is ignored."); the same schema in the 2.1.337 binary. The hooks reference has no section for it |
| Codex | `Interrupt`, first in rust-v0.150.0 (openai/codex#40511; `hooks/src/events/interrupt.rs` is absent at rust-v0.149.0) | Source at rust-v0.175.0: runs for a turn aborted with `TurnAbortReason::Interrupted`, before `TurnAborted` is emitted; returns early for a subagent session; output `systemMessage` only (anything else fails the run); command and MCP handlers, async allowed, 1 s default and 3 s maximum timeout. Its own test (`core/tests/suite/interrupt_hooks.rs`) runs it for a manual compaction task (`Op::Compact`, no prompt) that a PreCompact hook stopped with `continue: false`, so standalone maintenance reaches it too |
| OpenCode v2 | `session.execution.interrupted` `{sessionID, reason}` | Captured: `reason: "user"` for an interrupted pending request on 2.0.17 (`fixtures/opencode/2.0/execution-interrupted-user`). PR #337's capture (`.capture/opencode-v2`, decline audit): a user's permission decline ends the execution as interrupted, with `reason: "shutdown"` on 2.0.17 and 2.4.4 and `"user"` from 2.4.5. The adapter dispatches `turn.stop` for it and posts nothing after it |
| OpenCode v1 | no interrupt event | Captured on 1.18.25 (`.capture/opencode-client`): an abort fires `session.idle` twice. Source-read at v1.19.6: the processor's interrupt path sets the assistant message's error to `MessageAbortedError` and publishes `session.error` before going idle (`session/processor.ts`, `halt`; `packages/schema/src/v1/session.ts`) |
| pi | `agent_settled { aborted }`, and `agent_before_settle { outcome: "completed" \| "aborted" \| "error" }`, which may append entries and ask for one more request | Captured on 1.3.0: an RPC abort mid-request settled with `aborted: true` and the assistant message's `stopReason: "aborted"`, while an RPC `abort_retry` during the backoff after a 503 settled with `aborted: false` and `stopReason: "error"` (`.capture/pi/feature-evidence/1.3.0/completion-win32.json`, cases `aborted` and `retry-aborted`). 0.84.4 has no `aborted` field (`.capture/pi`). Types at 1.3.0 through 1.8.0: `aborted` is "whether the run ended because it was aborted, for example with Escape". The adapter dispatches `turn.stop` for every settle; by source, a `preventStop` there sends its continuation even after an aborted run |
| Copilot | none | Hooks reference (fetched 2026-12-09): no interrupt event; `agentStop.stopReason` is only `"end_turn"`; `sessionEnd.reason` includes `"abort"` at session level; `errorOccurred` has `error` and `errorContext`. Confirmed by the capture above: nothing fires for an interrupted turn |

## What this establishes

- Claude Code and Codex each have a native hook for "the main turn ended
  because it was interrupted", and neither sends its Stop event then. Copilot's
  `agentStop` does not fire either, and no Copilot hook sees the interrupt.
- No hook can undo the interrupt. Claude ignores the hook's output; Codex shows
  a `systemMessage` to the user only.
- Who interrupted is stated only by Claude. Codex's hook also runs for a
  manual compaction a hook aborted (by its own test), and OpenCode v2's reason
  changed between builds for the same user action.
- Each native interrupt payload names the turn it ended: Claude's `prompt_id`
  and Codex's `turn_id` equal the interrupted turn's UserPromptSubmit values in
  every captured case.
- Both harnesses tell the model about the interrupt on the next turn, in their
  own words; no hook adds to that.

## Not established

- macOS and Linux.
- Codex before 0.175.0 live (0.150.0 by source), and Esc on a Codex approval
  prompt.
- Claude Code's permission cases in auto mode with its server-side check
  available; they were driven only under `--permission-mode manual`.
- Claude `reason: "rewind"` and `"other"`, `source: "session"`, and `via:
  "client"` (an SDK `interrupt()`).
- OpenCode v1's `session.error` on abort, live; pi's `agent_before_settle` on
  an aborted run, and pi under its TUI's Escape rather than an RPC abort.
- Subagent interrupts on any harness.
- An interrupted standalone compaction (`/compact`) on Claude Code, live.
- Claude Code 2.1.335 and 2.1.336 (the CHANGELOG's first build), live.
