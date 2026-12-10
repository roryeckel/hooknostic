# Codex tool-event `cwd`: the session's directory, or the call's?

Question: what directory does the `cwd` field of a Codex `PreToolUse` and
`PostToolUse` payload name when the model gives the shell call a `workdir`
different from the session's directory? The adapter decodes every payload's
`cwd` as `session.cwd` (`packages/adapter-codex/src/decode.ts`), and the
0.151.0 record says the hook boundary *drops* `workdir`. Upstream added a
per-call cwd to hook input between 0.165.0 and 0.166.0
(`pre_tool_use_cwd`/`post_tool_use_cwd` in `codex-rs/core/src/tools/registry.rs`;
`common::command_input_cwd` in `codex-rs/hooks/src/events/`), and a schema
snapshot of 0.175.0 lists four new input fields: `workspace_cwd`,
`parent_tool_use_id`, `tool_target_is_remote` and `review_only`.

**Captured against codex-cli 0.148.0, 0.165.0, 0.166.0, 0.174.0 and 0.175.0 on
Windows, 2026-12-08, over the loopback playback model.** No model credits were
spent.

## Method

The probe is `.capture/codex-hook-ask/drive.mjs`, whose scripted call sets
`workdir` for this question: the discovery turn reads `exec_command {cmd,
workdir, ...}` from each build's live schema, and the scripted call has
`workdir` set to the project's `sub/` directory. Its `none` variant (the hook
answers nothing) is the clean run; every hook event tees its stdin.

```bash
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs \
  --bin <path to codex.exe> --surface exec [--call shell|patch] none
```

- `--call shell` (the default) runs `node -e` writing `process.cwd()` to a
  marker.
- `--call patch` sends an `apply_patch <<'EOF' … EOF` heredoc that adds the
  marker. Codex recognizes the heredoc in the command (its parser accepts that
  form under a PowerShell wrapper too, `codex-rs/apply-patch/src/invocation.rs`)
  and applies the patch itself instead of running the shell. Run on 0.174.0 and
  0.175.0.

The `native` TUI variant of the same drive fired a `PermissionRequest` with the
same `workdir`, which is the row for that event below.

## Observed

`observations.json` lists each event's `cwd` (and `workspace_cwd`) relative to
the project, and the payload's keys. Summarized for the shell call:

| Build | SessionStart, UserPromptSubmit, Stop | PreToolUse | PostToolUse | PermissionRequest |
| --- | --- | --- | --- | --- |
| 0.148.0 | project | project | project | project |
| 0.165.0 | project | project | project | not driven |
| 0.166.0 | project | **project\sub** | **project\sub** | not driven |
| 0.174.0 | project | **project\sub** | **project\sub** | **project\sub** |
| 0.175.0 | project | **project\sub** | **project\sub** | **project\sub** |

- The marker landed in `sub/` and held `project\sub` on every build, so the
  call ran in its `workdir` throughout; only what the hook is told changed.
- No build adds a key for the shell call, 0.175.0 included: `tool_input` is
  still `{command}` with no `workdir`, and none of the four new 0.175.0 fields
  appears. From 0.166.0 the one `cwd` field names the call's directory on tool
  events and the session's on the others, so a hook cannot recover the session
  directory from a shell tool event.
- Upstream's tests (`command_input_uses_tool_cwd_with_its_own_path_convention`,
  `command_input_uses_execution_cwd_path_convention`, 0.166.0 and 0.174.0) pin
  the same behaviour and add two cases not driven here: the value is rendered in
  the tool's own path convention, and a remote command keeps the host's cwd.
  Without a `workdir`, `exec_command` resolves to the turn's directory, so the
  field equals the session's (source-read; driven on 0.175.0 on 2026-12-10,
  below).

The intercepted patch (`--call patch`, `workdir` = `sub/`):

| Build | Hook events for the one call | `cwd` | New fields |
| --- | --- | --- | --- |
| 0.174.0 | `Bash` PreToolUse only (the heredoc in `tool_input.command`); **no PostToolUse** | project\sub | none |
| 0.175.0 | `Bash` PreToolUse, then `apply_patch` PreToolUse and `apply_patch` PostToolUse; no `Bash` PostToolUse | project\sub on all three | on the two `apply_patch` events only: `parent_tool_use_id` = the outer call's id, `workspace_cwd` = **project**, `tool_target_is_remote: false` |

The patch was applied in `sub/` on both builds. On 0.175.0 the nested
`apply_patch` events carry `tool_input: {command: <patch>}` (the heredoc body,
without its final newline) and a fresh UUID as `tool_use_id`. `review_only` did
not appear: the 0.175.0 binary's schema describes it as marking "a recorded
review" in which nothing executes, which this probe did not produce. The same
schema describes `workspace_cwd` as "the hook owner's workspace directory before
workdir or cd for an intercepted patch", and 0.175.0's
`hooks/src/events/pre_tool_use.rs` sets it only when `parent_tool_use_id` is set.

Fixtures (captured; the call's arguments were scripted):
`fixtures/codex/0.148/pre-tool-workdir` and `post-tool-workdir` (0.174.0), and
`pre-tool-apply-patch-intercepted` and `post-tool-apply-patch-intercepted`
(0.175.0).

## What this establishes

- On Codex 0.166.0 and later, a tool event's `cwd` is the tool call's working
  directory, which can differ from the session's. `session.cwd` on those events
  therefore carries the call's directory, while on every other event it carries
  the session's.
- 0.175.0's `workspace_cwd` is **not** a general session-directory field: it
  appears only on an intercepted `apply_patch`, and there the patch's relative
  paths resolve against `cwd` (`sub/`), not against `workspace_cwd`.
- The 0.151.0 reading "workdir is dropped" holds for `tool_input`, and for the
  envelope only before 0.166.0.
- On 0.174.0 an intercepted patch is visible to hooks only as the shell command
  that carries it, and no PostToolUse follows it. A `file.edit` matcher misses
  it there; a shell guard sees the heredoc.

## Consequences

The decoder is unchanged, and this is recorded rather than fixed, because each
fix changes the meaning of a normalized field or adds one:

- mapping the tool-event `cwd` to `tool.shell.cwd` would derive a shell view
  field from the envelope rather than the tool input, and dispatch's re-derive
  after a rewrite would drop it;
- keeping `session.cwd` the session's directory on tool events would need a
  value the payload does not carry, except on 0.175.0's intercepted patch;
- taking `session.cwd` from `workspace_cwd` where present would make it the
  session's directory on exactly those events, and so change the base that
  ADR-0026 gives for a Codex patch's relative paths ("relative to the session's
  working directory"): those paths resolve against `cwd`;
- `parent_tool_use_id` has no normalized counterpart (`correlation` has no
  parent tool call id).

That decision is open (it needs an ADR). The options on the table: document
`session.cwd` as "the directory the harness reports for this event" and leave
Codex as is; or add an optional, rated tool-scoped field for the call's working
directory (ADR-0027 style), keep `session.cwd` for the session's directory
where the payload states it (`workspace_cwd`), and amend ADR-0026's base for
patch paths. Meanwhile the fixtures pin what hooks receive today, the new
fields stay in `raw`, and the profile records the change.

## Not established

- macOS and Linux; MCP calls and direct `apply_patch` tool calls with a
  `workdir` (the freeform tool has none); a remote executor; a `review_only`
  review; builds between 0.148.0 and 0.174.0 for the intercepted patch.

## 2026-12-10: no `workdir`, and a background command's completion (0.175.0)

ADR-0045 lets `tool.cwd` land on 0.175.0's `Bash` PreToolUse and PostToolUse
only after two captures: an unmarked call without a `workdir` (or with an
empty one), and a background command whose completion a `write_stdin` poll
observes. Both were run on Windows, codex-cli 0.175.0 (a scratch
`npm install --prefix <dir> @openai/codex@0.175.0`, run from its `codex.exe`),
over the loopback playback model. No model credits were spent.

### Method

The same drive gained two options:

- `--workdir sub|omit|empty` (default `sub`, the runs above): `omit` sends no
  `workdir` key, `empty` sends `workdir: ""`. The command is the same `node -e`
  writing `process.cwd()` to the marker.
- `--call background` (exec surface only): the command waits 15 s before
  writing the marker, with `yield_time_ms: 1000` and `workdir` = `sub/`.
  0.175.0 floors an exec call's first yield at 10 s on Windows
  (`WINDOWS_INITIAL_EXEC_YIELD_TIME_FLOOR_MS` in `core/src/unified_exec/mod.rs`),
  so the call returns a running session. The scripted model then sends empty
  `write_stdin` polls (`chars: ""`, `yield_time_ms: 30000`) until the output
  reports the process exited. The poll's `session_id` is read from the
  previous call's output, because 0.175.0 draws it at random
  (`allocate_process_id`). Each call has its own `call_id` (`call_exec`,
  `call_poll_1`, ...), so the payload's `tool_use_id` names the call it
  reports. The keys of both tools were read from the build's discovery turn:
  `exec_command {cmd, workdir, yield_time_ms, ...}`,
  `write_stdin {session_id, chars, yield_time_ms, ...}`.

The playback model gained the two things the poll needs, `TurnAction.callId`
and `TurnAction.resolve` (a step built from the request it answers), in
`packages/cli/test/harness-playback.ts`.

```bash
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs \
  --bin <path to codex.exe> --out <dir> --surface exec --workdir omit none
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs \
  --bin <path to codex.exe> --out <dir> --surface exec --workdir empty none
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs \
  --bin <path to codex.exe> --out <dir> --surface exec --call background none
```

### Observed

`observations.json` holds the three runs under `0.175.0`
(`exec-none-workdir-omit`, `exec-none-workdir-empty`, `exec-none-background`),
with each tool event's `tool_use_id` added.

| Run | Calls the model made | `Bash` PreToolUse `cwd` | `Bash` PostToolUse `cwd` | Marker |
| --- | --- | --- | --- | --- |
| no `workdir` | `exec_command {cmd}` | project | project | project, holding project |
| `workdir: ""` | `exec_command {cmd, workdir: ""}` | project | project | project, holding project |
| background | `exec_command {cmd, yield_time_ms, workdir: sub/}` (output: "Process running with session ID …" after 10.0 s), then one `write_stdin` poll (output: "Process exited with code 0" after 5.0 s) | project\sub, `tool_use_id` `call_exec` | project\sub, `tool_use_id` **`call_exec`**, fired once, about 15.8 s after the first hook | sub, holding project\sub |

- In all three, the tool events carry the same keys as the foreground runs
  above: no `tool_target_is_remote`, no `review_only`, no `workspace_cwd`, no
  `parent_tool_use_id`. `tool_input` is `{command}` in each; it does not say
  whether a `workdir` was given, or that the command ran in the background.
  `tool_response` was `""` (the commands print nothing).
- No `workdir` and an empty one are indistinguishable at the hook boundary:
  both report the project, the selected environment's directory (here also
  the turn's), and the call ran there.
- The background command's `exec_command` call fired no PostToolUse when it
  returned a running session. The one `Bash` PostToolUse fired after the
  `write_stdin` poll that saw the process exit. It carries the original
  call's `tool_use_id` and `tool_input`, and the `cwd` the process ran in
  (`sub/`), not the turn's. The poll itself fired no PreToolUse, and no event
  named `write_stdin` reached a hook.

### What this settles

Both captures ADR-0045 names for the 0.175.0 `Bash` rating now exist, and both
agree with its source read (`resolve_cwd`, and `write_stdin.rs`
`post_tool_use_payload` reading the stored `tool_cwd`). Still not
established: macOS and Linux, a background command without a `workdir`, a
poll that sends input (`chars` not empty), and a command that is still
running when the session ends.
