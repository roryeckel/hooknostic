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
`packages/cli/test/harness-playback.ts`. The call builders are in
`.capture/codex-hook-ask/calls.mjs`, pinned by
`scripts/codex-hook-ask-drive.test.mjs`. In the default `sub` mode, a build
whose shell tool declares no `workdir` key gets the call without one, as
before. `omit` needs no key, and `empty` refuses on such a build.

The drive runs only a build from a scratch install the caller names with
`--prefix`, the folder given to `npm install --prefix`. Before it starts the
binary for the first time, `assertScratchInstall` (`scripts/isolated-launch.mjs`)
requires two things. The binary's canonical location (links, junctions and
short names followed) must lie inside `<prefix>/node_modules`. Its first
bytes must also be a native executable's (PE, ELF or Mach-O). A link from the
prefix into another install resolves outside it and is refused. A launcher
shim such as an npm `.cmd`, which could start any install, is refused as not
native. PATH plays no part, so a scratch install beneath a folder that holds
a launcher passes. `<prefix>/node_modules` must also resolve inside the
prefix, so a junction to another tree is refused. And it must not be, sit
inside or contain the account's global modules folder (`npm root -g`, run as
`node npm-cli.js root -g` with no shell), so the global prefix passed as
`--prefix` is refused.

```bash
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs --prefix <install prefix> \
  --bin <prefix>/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe \
  --out <dir> --surface exec --workdir omit none
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs --prefix <install prefix> \
  --bin <same codex.exe> --out <dir> --surface exec --workdir empty none
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs --prefix <install prefix> \
  --bin <same codex.exe> --out <dir> --surface exec --call background none
```

The first runs predate `--prefix` and passed `--bin` alone; the binary was
the same scratch install.

### Observed

`observations.json` holds the three runs under `0.175.0`
(`exec-none-workdir-omit`, `exec-none-workdir-empty`, `exec-none-background`),
with each tool event's `tool_use_id` added.

| Run | Calls the model made | `Bash` PreToolUse `cwd` | `Bash` PostToolUse `cwd` | Marker |
| --- | --- | --- | --- | --- |
| no `workdir` | `exec_command {cmd}` | project | project | project, holding project |
| `workdir: ""` | `exec_command {cmd, workdir: ""}` | project | project | project, holding project |
| background | `exec_command {cmd, yield_time_ms, workdir: sub/}` (output: "Process running with session ID …" after 10.0 s), then one `write_stdin` poll (output: "Process exited with code 0" after 5.0 s) | project\sub, `tool_use_id` `call_exec` | project\sub, `tool_use_id` **`call_exec`**, one event | sub, holding project\sub |

- In all three, the tool events carry the same keys as the foreground runs
  above: no `tool_target_is_remote`, no `review_only`, no `workspace_cwd`, no
  `parent_tool_use_id`. `tool_input` is `{command}` in each; it does not say
  whether a `workdir` was given, or that the command ran in the background.
  `tool_response` was `""` (the commands print nothing).
- No `workdir` and an empty one are indistinguishable at the hook boundary:
  both report the project, the selected environment's directory (here also
  the turn's), and the call ran there.

### Excerpts of the no-`workdir` and empty-`workdir` runs (rerun, 2026-12-10)

The first two runs kept only the payloads and summaries, with no request,
output or marker times, so `excerpt.mjs` cannot build from them. Both were run
again with the command lines above, under the isolated launch. They gave the
same events, keys, `tool_use_id`s (`call_playback`) and directories.
`workdir-omit-0.175.0.json` and `workdir-empty-0.175.0.json` are their
excerpts, in the same format as the background one:

| Run | Router arguments | `Bash` PreToolUse | Marker | `Bash` PostToolUse | Tool output |
| --- | --- | --- | --- | --- | --- |
| no `workdir` | `exec_command {cmd}` | 764 ms, `cwd` `<project>`, `tool_input` `{command: <cmd>}` | 980 ms, in the project, holding `<project>` | 1187 ms, `cwd` `<project>`, the same `tool_input`, `tool_response` `""` | "Process exited with code 0" (1223 ms) |
| `workdir: ""` | `exec_command {cmd, workdir: ""}` | 448 ms, `cwd` `<project>`, `tool_input` `{command: <cmd>}` | 647 ms, in the project, holding `<project>` | 859 ms, `cwd` `<project>`, the same `tool_input`, `tool_response` `""` | "Process exited with code 0" (896 ms) |

`<cmd>` is `node -e "require('node:fs').writeFileSync('hkn-ask-marker.txt', process.cwd())"`.

### The background run's order (rerun, 2026-12-10)

The first background run kept no model-request times, so it shows that one
PostToolUse came, not when. The drive now records when each model request
arrived (`ModelPlayback.requestTimes`), when each chunk of Codex's output
arrived, and when the marker file was written, on the same `Date.now()` clock
the hook tee stamps. The background capture was then run again, with the same
command line. This time the drive also launched every child, `--version` and
`--help` included, under `scripts/isolated-launch.mjs` (a home, temp, git and
XDG folders inside the run folder). The rerun gave the same events, call ids,
directories and keys as the first run (session ID 13276 this time).

`background-0.175.0.json` is that run's excerpt, made by
`node .capture/codex-tool-cwd/excerpt.mjs <out>/0.175.0/exec-none-background background-0.175.0.json`.
The script writes the file as UTF-8 itself.
It holds the router arguments (the calls the model made, echoed in the last
request), each request's new tool output, every hook event the tee recorded
with its `tool_input` and `tool_response`, Codex's `exec` and `hook:` lines,
and the marker's contents and write time. The run folder is redacted to
`<run>`, its project to `<project>`. Times are in ms after the first hook
event:

| t (ms) | Source | What |
| --- | --- | --- |
| 446 | hook tee | `Bash` PreToolUse, `call_exec`, `cwd` `<project>\sub` |
| 632 | Codex stderr | `exec … in <project>\sub` |
| 10665 | model request 2 | carries `call_exec`'s output, "Process running with session ID 13276"; the scripted reply is `write_stdin {session_id: 13276, chars: "", yield_time_ms: 30000}` as `call_poll_1` |
| 15647 | marker file | written in `sub/`, holding `<project>\sub` |
| 15674 | Codex stderr | `succeeded in 15035ms:`, `hook: PostToolUse` |
| 15869 | hook tee | `Bash` PostToolUse, `tool_use_id` `call_exec`, `cwd` `<project>\sub`, `tool_response` `""` |
| 15920 | model request 3 | carries `call_poll_1`'s output, "Process exited with code 0" |

What the trace shows, and no more:

- `exec_command` returned a running session at request 2 with no PostToolUse:
  the tee recorded none between the PreToolUse (446 ms) and 15869 ms.
- The one `Bash` PostToolUse came **on completion observed by the poll**: after
  the model sent the `write_stdin` call (its reply to request 2) and before
  the request that carried that poll's "exited" output (request 3). It names
  the original call (`call_exec`) and its `tool_input`, and carries the `cwd`
  the process ran in (`sub/`), not the turn's. The trace cannot place it
  before or after the poll's handler returned inside Codex; only that the
  model had not yet received the poll's output.
- Hooks were configured on SessionStart, UserPromptSubmit, PreToolUse,
  PermissionRequest, PostToolUse and Stop, each with no matcher. For those
  events the tee recorded nothing naming `call_poll_1` or `write_stdin`: no
  PreToolUse for the poll, and no second PostToolUse. Whether Codex runs other
  hook events for a poll was not observed.

### What this settles

Both captures ADR-0045 names for the 0.175.0 `Bash` rating now exist, and both
agree with its source read (`resolve_cwd`, and `write_stdin.rs`
`post_tool_use_payload` reading the stored `tool_cwd`). Still not
established: macOS and Linux, a background command without a `workdir`, a
poll that sends input (`chars` not empty), and a command that is still
running when the session ends.

## 2026-12-14: the same four runs on 0.177.4

The harness-watch surface lane reported Codex's hook surface changed between
the committed snapshot (0.174.0) and 0.177.4: `parent_tool_use_id`,
`tool_target_is_remote` and `workspace_cwd` added to PreToolUse and
PostToolUse input, and `review_only` to PreToolUse. These are the four fields
0.175.0 introduced, analysed above and in ADR-0045. The published surface is
identical on 0.175.0, 0.176.0 and 0.177.4 (`scripts/harness-surface.mjs`
output for each, compared with the snapshot's version and sources set
aside). A surface is what the schemas declare, so the runs above were
repeated on 0.177.4 to see what the build sends.

### Method

Windows, codex-cli 0.177.4, over the loopback playback model, no model
credits. The build is a scratch `npm install --prefix <dir>
@openai/codex@0.177.4`, reused from the `.capture/codex-skill-descriptions`
session, and the drive checked it with `assertScratchInstall` before the
first launch. Four runs of the same drive, each the `none` variant on the
exec surface:

```bash
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs --prefix <install prefix> \
  --bin <codex.exe> --out <dir> --surface exec none
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs --prefix <install prefix> \
  --bin <codex.exe> --out <dir> --surface exec --workdir omit none
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs --prefix <install prefix> \
  --bin <codex.exe> --out <dir> --surface exec --call patch none
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs --prefix <install prefix> \
  --bin <codex.exe> --out <dir> --surface exec --call background none
```

Each exited 0. `observations.json` holds them under `0.177.4`, and this time
it also records the values of `tool_use_id`, `parent_tool_use_id` and
`tool_target_is_remote`. `excerpt.mjs` made one excerpt per run:
`workdir-sub-0.177.4.json`, `workdir-omit-0.177.4.json`,
`intercepted-patch-0.177.4.json` and `background-0.177.4.json`.

### Observed

| Run | `Bash` PreToolUse `cwd` | `Bash` PostToolUse `cwd` | `apply_patch` events | Marker |
| --- | --- | --- | --- | --- |
| `workdir` = `sub/` | project\sub | project\sub | none | sub, holding project\sub |
| no `workdir` | project | project | none | project, holding project |
| intercepted patch, `workdir` = `sub/` | project\sub | none | PreToolUse and PostToolUse, `cwd` project\sub, `workspace_cwd` project, `parent_tool_use_id` = the outer call's id (`call_playback`), `tool_target_is_remote: false`, a fresh UUIDv7 as `tool_use_id` | sub, holding the patch's line |
| background, `workdir` = `sub/` | project\sub, `call_exec` | project\sub, `call_exec`, one event, after the `write_stdin` poll was sent and before the request that carried its "exited" output | none | sub, holding project\sub |

- Every key set and every directory matches the 0.175.0 runs above. No `Bash`
  event carried `tool_target_is_remote`, `review_only`, `workspace_cwd` or
  `parent_tool_use_id`. `review_only` appeared nowhere, since no recorded
  review was driven. SessionStart, UserPromptSubmit and Stop named the
  project.
- The background run's exec call returned "Process running with session ID
  …" after 10.0 s and fired no PostToolUse. No hook event named the poll
  (`call_poll_1`).

### Upstream between rust-v0.175.0 and rust-v0.177.4 (source-read, 2026-12-14)

This compares source; it does not re-read every route as ADR-0045 did. The
tarballs of both tags were compared under `codex-rs/core/src` and
`codex-rs/hooks/src`.

- **Unchanged byte for byte:** `hooks/src/schema.rs`,
  `hooks/src/events/pre_tool_use.rs`, `post_tool_use.rs` (each sets
  `workspace_cwd` to the hook host's directory only when `parent_tool_use_id`
  is set) and `common.rs` (`command_input_cwd`), as well as
  `core/src/tools/context.rs` and `tools/handlers/unified_exec/write_stdin.rs`.
- **The same callers:** `run_pre_tool_use_hooks`,
  `run_post_tool_use_hooks` and `run_permission_request_hooks` are called
  from the same places (`tools/registry.rs`, the intercepted patch in
  `tools/handlers/apply_patch.rs`, and `tools/approvals.rs`). So are the
  registry's `apply_pre_tool_use` and `apply_post_tool_use` (the registry
  itself and `guardian/recorded_tool_call.rs`).
- **`hook_runtime.rs`:** `tool_target_is_remote` and the dropping of a remote
  call's directory are unchanged. The one edit is a deny message:
  - at `rust-v0.175.0`, a blocked `Bash` or `apply_patch` call told the model
    `Command blocked by PreToolUse hook: <reason>. Command: <command>`;
  - at `rust-v0.177.4` it says `Command blocked by PreToolUse hook: <reason>`.

  No adapter code or test asserts that text. The records in
  `.capture/codex-reply-acceptance` and `.capture/hook-on-failure` hold the
  older form, as observed on their builds.
- **The intercepted patch's directory:** at `rust-v0.175.0` it was a plain
  join of the call's directory and the heredoc's `workdir`; at
  `rust-v0.177.4` it is computed by `codex_apply_patch::checked_patch_cwd`,
  which checks the directory against the environment's filesystem and
  sandbox. The captured value is the same on both builds.
- **The default function-tool PostToolUse** (`function_post_tool_use_payload`
  in `tools/registry.rs`): at `rust-v0.175.0` the default helper had neither
  check (there, `tools/handlers/dynamic.rs` applied both for dynamic tools); at
  `rust-v0.177.4` it builds a payload only for a successful result
  (`success_for_logging()`), and only when a PostToolUse hook matches
  (`has_post_tool_use_match()`). Only these two tags were compared, so the
  build that introduced the change is not stated here. It concerns function
  tools that keep the default, not `exec_command` or `apply_patch`, which
  build their own payloads. Not driven here.
- **`exec_command` shell selection** (`tools/handlers/unified_exec.rs`
  `get_command`): at `rust-v0.177.4`, a model-provided `shell` whose type
  matches the session's shell runs the session's shell; at `rust-v0.175.0`
  any model-provided `shell` was resolved from its path. Shell dialects are
  outside this record.

### What this establishes

- On 0.177.4, Windows: what stdin's `cwd` names on `Bash` PreToolUse and
  PostToolUse is the same as on 0.175.0, with a `workdir`, without one, and on
  a background command's completion. The same holds for an intercepted
  patch's `apply_patch` pair. So do the marker fields: absent on a local
  `Bash` call, and `parent_tool_use_id` plus `tool_target_is_remote: false`
  on the intercepted pair. Each call's marker landed in the `cwd` its events
  reported (live-probe).
- `workspace_cwd` again named the project, the hook host's directory, on the
  intercepted pair only. The patch's relative path resolved against `cwd`
  (`sub/`), not against it.
- `tool.cwd` is still not rated on 0.177.4: ADR-0045's exception names
  0.175.0 alone, and its remote-marker guarantee rests on a source read at
  `rust-v0.175.0`. The comparison above finds no change to that marker or to
  the hook callers. It is not a re-read of every route, and the decoder is
  unchanged. Extending the range is the owner's decision.

Not established: macOS and Linux, a remote executor, a `review_only` review,
an MCP call or direct `apply_patch` on 0.177.4, and the default
function-tool PostToolUse checks at `rust-v0.177.4`.

## 2026-12-14: the full route re-read at rust-v0.177.4

The owner decided that a Codex build after 0.175.0 qualifies for the
`tool.cwd` rating when two things hold: a full route re-read of its source at
its release tag, and a loopback capture matching 0.175.0's (ADR-0045,
2026-12-14 amendment, which lists the routes R1 to R8). The capture is the
2026-12-14 section above. This section is the re-read for 0.177.4. It
replaces the partial comparison above as the source evidence; that section
stays as written.

**Method.** I read the source tarball of tag `rust-v0.177.4`
(`gh api repos/openai/codex/tarball/rust-v0.177.4`, commit
`14cc20e95e9a22439fdd9a5ae1a52a6b3269263e`) under `codex-rs/core/src` and
`codex-rs/hooks/src`. Callers were listed by searching the tag's non-test
sources for each entry point. This is source-read evidence, not captured or
live-probed, and no remote executor was driven. Paths are relative to
`codex-rs/core/src` unless they start with `hooks/`. Line numbers are at the
tag.

| Route | What the tag does | Holds as on 0.175.0 |
| --- | --- | --- |
| R1, the entry points | `run_pre_tool_use_hooks` (`hook_runtime.rs:222`) is called from `tools/registry.rs:1232` (`apply_pre_tool_use`) and `tools/handlers/apply_patch.rs:537` (`prepare_intercepted_patch`). `run_post_tool_use_hooks` (`hook_runtime.rs:378`) is called from `tools/registry.rs:1275` (`apply_post_tool_use`). `apply_pre_tool_use` is called from the registry's dispatch (`registry.rs:916`) and the guardian's recorded call (`guardian/recorded_tool_call.rs:172`). `apply_post_tool_use` is called from the registry's dispatch alone (`registry.rs:1103`). `prepare_intercepted_patch` is called from `intercept_apply_patch` (`apply_patch.rs:455`, which `exec_command`'s handler calls at `handlers/unified_exec/exec_command.rs:229`) and from the recorded call (`recorded_tool_call.rs:215`). | yes: the same callers |
| R2, how stdin is built | `hooks/src/events/pre_tool_use.rs` `command_input` (190-212) and `post_tool_use.rs` set `cwd` through `hooks/src/events/common.rs` `command_input_cwd`: the tool's directory where one is given, else the host's. They set `tool_target_is_remote` and `parent_tool_use_id` as handed in, `workspace_cwd` to the host's directory only when `parent_tool_use_id` is set (207-210), and `review_only` on PreToolUse alone (211). | yes: these four files are byte for byte the 0.175.0 ones |
| R3, the host's directory | `tool_hook_cwd` (`hook_runtime.rs:307-312`) is the turn's local environment directory, else the turn's directory. | yes |
| R4, the remote marker | `tool_target_is_remote` (`hook_runtime.rs:314-327`) is `None` unless the call names exactly one environment. For one environment it is `Some(remote)` when the environment is remote or the tool is `apply_patch`. Both hook functions drop the tool's directory when it is `Some(true)` (`hook_runtime.rs:252`, `400-402`). The environments come from `ToolEnvironments::hook_ids` (`tools/context.rs:107-118`), and `single_id` (`92-105`) returns one id for a single-executor selection and for a terminal session. | yes: the function and both filters are unchanged |
| R5, the environment resolved before each hook | Registry dispatch sets `invocation.environments` from the tool's `live_environment_resolver`, else `environments_for_input` (`registry.rs:908-915`), before `apply_pre_tool_use` (`916`). The recorded call does the same through `environments_for_input` (`recorded_tool_call.rs:168-171`). `exec_command` selects one executor (`exec_command.rs:395-400`, through `function_tool_environment`, `tools/handlers/mod.rs:192-207`). `write_stdin` takes its terminal session's environment (`handlers/unified_exec/write_stdin.rs:137-139`, `terminal_session_for_input` at `handlers/unified_exec.rs:31`). The intercepted patch names the shell call's environment (`apply_patch.rs:535`). The registry's default stays `ToolEnvironments::All` (`registry.rs:114-119`), which names no environment, so a tool keeping it carries no marker. | yes for `exec_command`, `write_stdin` and the intercepted patch; **not** for a dynamic tool named `Bash`, which keeps the default (see "Every producer of the `Bash` hook name" below) |
| R6, the routes into the registry | Code Mode's nested calls go `submit_nested_tool` (`tools/code_mode/mod.rs:356`) to `handle_tool_call_with_source` (`436`; `tools/parallel.rs:191`) to `dispatch_tool_call_with_state` (`parallel.rs:400`; `tools/router.rs:418`) to `dispatch_any_with_state` (`router.rs:502`; `registry.rs:782`). Direct calls enter `handle_tool_call_with_source` from `parallel.rs:156`. No route reaches a hook entry point other than through R1. | yes |
| R7, `cwd` on each route | **`Bash` PreToolUse:** `exec_command`'s `pre_tool_use_cwd` (`exec_command.rs:419-435`) takes the selected executor and `resolve_cwd` (`handlers/unified_exec.rs:102-111`: `workdir` joined to the environment's directory, else that directory when it is absent or empty), and returns none for a remote environment. **`Bash` PostToolUse,** foreground and through `write_stdin`: `post_unified_exec_tool_use_payload` (`handlers/unified_exec.rs:132-156`) takes `ExecCommandToolOutput.tool_cwd` (`tools/context.rs:535-537`). That is set to the call's directory only for a local environment (`exec_command.rs:285-286`; `unified_exec/process_manager.rs:988-989`), and for a stored session only for the local environment id (`process_manager.rs:1345-1346`). `write_stdin` fires no PreToolUse (`write_stdin.rs:145-150`) and reports the original command's PostToolUse (`152-160`). **Intercepted `apply_patch`:** PreToolUse gets `patch_cwd` (`apply_patch.rs:529-534`, now from `checked_patch_cwd`) with `parent_tool_use_id` set to the shell call (`541`). PostToolUse gets the same directory (`exec_command.rs:264`, `101-103`), the name `apply_patch` (`93-95`) and that parent (`handlers/unified_exec.rs:152`). **Other tools:** the default `pre_tool_use_cwd` is none (`registry.rs:172-177`). A direct `apply_patch` sets no per-call directory before the hook. `ApplyPatchToolOutput` defines no `post_tool_use_cwd` of its own, so it takes the trait's default, which returns `None` (`codex-rs/tools/src/tool_output.rs:72-74`, the same at `rust-v0.175.0`). Its events therefore report the host's directory. Registry dispatch hands a PostToolUse payload on only for a successful result (`registry.rs:1098-1102`), as it did at `rust-v0.175.0` (`registry.rs:1095-1100` there). | yes for `exec_command` and the intercepted patch. The default function-tool helper's payload construction changed (the comparison above); dispatch's success check did not. Neither touches `exec_command` or the intercepted patch |
| R8, rewrites (for the record) | `exec_command`'s `with_updated_hook_input` replaces only `cmd` (`exec_command.rs:437-455`). The intercepted patch keeps `patch_cwd` and refuses a rewrite naming another environment (`apply_patch.rs:563-581`). | yes. This does not lift "omitted after a rewrite", which needs a capture |

Two things the re-read found that sit outside the rated routes:

- **Environment hooks** (`hook_environment_executor.rs`,
  `hooks/src/engine/discovery.rs` `append_environment_hooks`) are hooks that
  an environment's own configuration requires. They load as managed
  requirements and run inside that environment
  (`hooks/src/engine/command_runner.rs:251`) with the same stdin. Hooknostic
  delivers project and plugin hooks, not environment requirements, so its hook
  runs on the host. These hooks exist at `rust-v0.175.0` too.
- **PermissionRequest** (`hook_runtime.rs:332`, called from
  `tools/approvals.rs:606`) still carries no locality marker, so `tool.cwd`
  stays unrated there.

**What this settles, and what it does not.** At `rust-v0.177.4`, `exec_command`
(with its `write_stdin` completion) resolves one environment before its `Bash`
hooks, and the intercepted patch does the same before its `apply_patch` pair. A
call whose target resolves to a remote environment carries
`tool_target_is_remote: true`, and its directory is dropped. These are the same
conclusions ADR-0045 drew at `rust-v0.175.0` for those routes. They are not
conclusions about every unmarked `Bash` event: the next section shows that
another producer of that hook name exists. So 0.177.4 does not qualify, and
neither did this read show the 0.175.0 conclusion to hold for every producer.

## 2026-12-14: every producer of the `Bash` hook name (rust-v0.175.0 and rust-v0.177.4)

Review of the re-read above asked whether every unmarked `Bash` event comes
from `exec_command`. The decoder trusts the hook name alone
(`packages/adapter-codex/src/decode.ts`, `statedToolCwd`). Source-read at both
tags, from the full `codex-rs` trees of their tarballs. Not captured.

**Who can produce the name `Bash`.**

- **`HookToolName::bash()`** (`tools/hook_names.rs:54-55`). Outside tests, its
  only built-in **PreToolUse and PostToolUse payload** producers are
  `exec_command`'s PreToolUse payload
  (`handlers/unified_exec/exec_command.rs:414`) and the unified-exec
  PostToolUse payload (`handlers/unified_exec.rs:149` at 0.177.4, `148` at
  0.175.0, for `exec_command` and its `write_stdin` completion). Two other
  uses build no PreToolUse or PostToolUse payload:
  - at both tags, the PermissionRequest payload for a shell approval
    (`tools/sandboxing.rs:155`);
  - at 0.177.4 only, a Code Mode check of whether a blocking PreToolUse hook
    matches `Bash` or `apply_patch` (`tools/executed_tool_calls.rs:837`).
- **Any registry tool whose flat name is `Bash`** and that keeps the default
  payload builders. Those builders are `pre_tool_use_payload` and
  `post_tool_use_payload` at `tools/registry.rs:150-167`, with the name from
  `function_hook_tool_name` (`registry.rs:1343-1363`, which ends in
  `flat_tool_name`). Such a tool gets:
  - no environment: `environments_for_input` defaults to
    `ToolEnvironments::All` (`registry.rs:114-119`), so `hook_ids` is empty
    and `tool_target_is_remote` is `None`;
  - no per-call directory: `pre_tool_use_cwd` defaults to none
    (`registry.rs:172-177`), and the trait's `post_tool_use_cwd` default is
    `None` (`codex-rs/tools/src/tool_output.rs:72-74`).

  So its stdin `cwd` is the hook host's directory, with no marker.
- **Which tools can be named `Bash`.** A search of both trees for the literal
  `"Bash"` outside tests finds no built-in or extension tool with that name;
  the only hits are the hook-name constant, hook matchers, schema examples and
  the deny-message check. **Dynamic tools** are registered by a client at
  thread start:
  - they go through `append_dynamic_tool_runtimes` (`tools/spec_plan.rs:1955`)
    and `register_external` (`registry.rs:610-633`), which refuses only
    `exec_command` and `shell_command`;
  - app-server validation (`app-server/src/request_processors/thread_processor.rs`
    `validate_dynamic_tools`, 411-556 at 0.177.4) reserves only `mcp` and
    `mcp__*` names;
  - `DynamicToolHandler` overrides neither the environment nor the directory
    (`handlers/dynamic.rs:284-292` at 0.177.4). At 0.175.0 its only hook
    override is `post_tool_use_payload`, which also builds the default
    payload (`dynamic.rs:288-308` there).

  A top-level dynamic tool named `Bash` is therefore accepted, and fires
  `Bash` PreToolUse and PostToolUse events that report the host's directory
  with no marker. A namespaced dynamic tool's flat name is its namespace and
  name joined with no separator (`tools/mod.rs:65-79`), so, for example,
  namespace `Ba` with tool `sh` also produces `Bash`. Both identifiers pass
  validation, and the default namespace, `functions`
  (`codex-rs/protocol/src/tool_name.rs:7`), is reserved for clients.
- **Who registers dynamic tools.** `codex exec` and the CLI do not
  (`codex-rs/exec/src` and `codex-rs/cli` never mention `dynamic_tools`). The
  TUI registers its own, under its namespace (`tui/src/dynamic_tools_mcp.rs`).
  A third-party `codex app-server` client, such as an IDE or SDK integration,
  can register any name that passes validation.

**Can the decoder tell them apart?** Not from anything the payload carries.
Both producers build the same `PreToolUseRequest` and `PostToolUseRequest`
(`hook_runtime.rs:247-263`, `395-413`), so the same stdin keys:

- `tool_use_id` is the model's call id in both cases;
- `tool_input` is `{"command": <cmd>}` for `exec_command`
  (`exec_command.rs:415`), and the parsed arguments for a dynamic tool
  (`registry.rs:1365-1371`). A dynamic tool's arguments may be exactly
  `{"command": "..."}`;
- `tool_response` is a string for `exec_command`, and either the tool's
  structured result or its model-facing body for a dynamic tool
  (`registry.rs:1324-1339`), which can also be a string.

Extra keys in `tool_input` would rule out `exec_command`. Their absence rules
out nothing. No capture of a dynamic tool named `Bash` was made: the repo's one
`codex app-server` drive (`.capture/codex-hook-failure/probe.test.ts`) launches
`codex` from `PATH`, not from a scratch install under the isolated launch, so it
was not used.

**Consequences.**

- **0.177.4:** the `tool.cwd` rating is withheld, and the range stays
  0.175.0 alone (ADR-0045, 2026-12-14 amendment).
- **0.175.0:** the same path exists at `rust-v0.175.0`, so the existing rating
  rests on the same gap. Whether to keep, narrow or withdraw it changes what
  Hooknostic promises, so it is the owner's decision; the rating is unchanged
  here.


## 2026-12-15: 0.177.4 qualifies under the documented assumption

On 2026-12-15 the owner decided to keep the `tool.cwd` rating, and to treat a
dynamic tool named `Bash` as out of scope (ADR-0045, 2026-12-15 amendment).

**The assumption.** The rating assumes that no `codex app-server` client
registers a dynamic tool whose flattened name is `Bash`. That covers a
top-level `Bash`, and a namespace and name that join to it, such as `Ba` and
`sh`.

**Why it is acceptable.** `codex exec`, the CLI and the TUI never register such
a tool (previous section). Hooknostic's own delivery, project and plugin hooks,
never triggers one.

**If it fails.** Such a tool's `Bash` events would get the hook host's
directory as `tool.cwd`, and nothing in the event would show it.

**The consequences for the two builds:**

- **0.177.4:** the dynamic-tool producer of `Bash` stays outside the qualifying
  routes, under that assumption. The built-in routes on which the decoder
  sets `tool.cwd` were re-read above and reach 0.175.0's conclusions:
  `exec_command`, its `write_stdin` completion and the intercepted patch.
  A direct `apply_patch` is a checked built-in route where the decoder does
  not set it. That route also builds PreToolUse and PostToolUse payloads
  (`tools/handlers/apply_patch.rs:373-377` and `404-419`, at both tags), but
  has no established per-call directory (R7, above), and the decoder leaves
  `tool.cwd` absent. Together with the capture, 0.177.4 now meets the standing
  rule. The rated range is again 0.175.0 and 0.177.4, as two singletons, and
  0.176.x stays unrated.
- **0.175.0:** the rating is unchanged, and its rationale now states the same
  assumption.

Both ratings' rationales, which `hooknostic inspect` prints, state the
assumption. So do `docs/concepts.md` and `docs/writing-hooks-safely.md`.
