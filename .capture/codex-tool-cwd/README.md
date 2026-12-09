# Codex tool-event `cwd`: the session's directory, or the call's?

Question: what directory does the `cwd` field of a Codex `PreToolUse` and
`PostToolUse` payload name when the model gives the shell call a `workdir`
different from the session's directory? The adapter decodes every payload's
`cwd` as `session.cwd` (`packages/adapter-codex/src/decode.ts`), and the
0.151.0 record says the hook boundary *drops* `workdir`. Upstream added a
per-call cwd to hook input between 0.165.0 and 0.166.0
(`pre_tool_use_cwd`/`post_tool_use_cwd` in `codex-rs/core/src/tools/registry.rs`;
`common::command_input_cwd` in `codex-rs/hooks/src/events/`).

**Captured against codex-cli 0.148.0, 0.165.0, 0.166.0 and 0.174.0 on Windows,
2026-12-08, over the loopback playback model.** No model credits were spent.

## Method

The probe is `.capture/codex-hook-ask/drive.mjs`, whose scripted call sets
`workdir` for this question: the discovery turn reads `exec_command {cmd,
workdir, ...}` from each build's live schema, and the scripted call runs `node
-e` writing `process.cwd()` to a marker with `workdir` set to the project's
`sub/` directory. Its `none` variant (the hook answers nothing) is the clean
run; every hook event tees its stdin.

```bash
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs \
  --bin <path to codex.exe> --surface exec none
```

The `native` TUI variant of the same drive fired a `PermissionRequest` with the
same `workdir`, which is the row for that event below.

## Observed

`observations.json` lists each event's `cwd` relative to the project (and the
payload's keys). Summarized:

| Build | SessionStart, UserPromptSubmit, Stop | PreToolUse | PostToolUse | PermissionRequest |
| --- | --- | --- | --- | --- |
| 0.148.0 | project | project | project | project |
| 0.165.0 | project | project | project | not driven |
| 0.166.0 | project | **project\sub** | **project\sub** | not driven |
| 0.174.0 | project | **project\sub** | **project\sub** | **project\sub** |

- The marker landed in `sub/` and held `project\sub` on every build, so the
  call ran in its `workdir` throughout; only what the hook is told changed.
- No build adds a key: `tool_input` is still `{command}` with no `workdir`, and
  there is no separate `tool_cwd` field in stdin. From 0.166.0 the one `cwd`
  field names the call's directory on tool events and the session's on the
  others, so a hook cannot recover the session directory from a tool event.
- Upstream's tests (`command_input_uses_tool_cwd_with_its_own_path_convention`,
  `command_input_uses_execution_cwd_path_convention`, 0.166.0 and 0.174.0) pin
  the same behaviour and add two cases not driven here: the value is rendered in
  the tool's own path convention, and a remote command keeps the host's cwd.
  Without a `workdir`, `exec_command` resolves to the turn's directory, so the
  field equals the session's (source-read, not driven).

Fixtures: `fixtures/codex/0.148/pre-tool-workdir` and `post-tool-workdir`
(0.174.0, captured; the call's arguments were scripted).

## What this establishes

- On Codex 0.166.0 and later, a tool event's `cwd` is the tool call's working
  directory, which can differ from the session's. `session.cwd` on those events
  therefore carries the call's directory, while on every other event it carries
  the session's.
- The 0.151.0 reading "workdir is dropped" holds for `tool_input`, and for the
  envelope only before 0.166.0.

## Consequences

The decoder is unchanged, and this is recorded rather than fixed, because each
fix changes the meaning of a normalized field or adds one:

- mapping the tool-event `cwd` to `tool.shell.cwd` would derive a shell view
  field from the envelope rather than the tool input, and dispatch's re-derive
  after a rewrite would drop it;
- keeping `session.cwd` the session's directory on tool events would need a
  value the payload does not carry.

That decision is open (it needs an ADR). The options on the table: document
`session.cwd` as "the directory the harness reports for this event" and leave
Codex as is; or add an optional, rated tool-scoped field for the call's working
directory (ADR-0027 style) and stop presenting it as the session's. Meanwhile
the fixtures pin what hooks receive today, and the profile records the change.

## Not established

- macOS and Linux; apply_patch and MCP calls (upstream gives them no per-call
  cwd); a remote executor.
