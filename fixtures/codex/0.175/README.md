# Codex CLI fixtures for 0.175.0's `tool.cwd`

Hook payloads decoded for 0.175.0, one of the two builds of
`CODEX_TOOL_CWD_RANGE` (`packages/adapter-codex/src/profile.ts`) whose tool
events carry `tool.cwd` (ADR-0045). The other is 0.177.4, which qualified under
ADR-0045's 2026-12-15 amendment; its fixtures are in `fixtures/codex/0.177`.
They live apart from `fixtures/codex/0.148` because the
adapter contract reads that directory against the reference build, where the
field is never produced. `decode.test.ts` decodes these for this build, and
holds the profile's `tool.cwd` ratings to them.

- `*.input.json` – native hook stdin payload, or a projected one where the
  table says so.
- `*.canonical.json` – expected canonical event from `decode()` **minus `raw`**
  and `harness.version`, which the test supplies. `tool.cwd` is stdin's `cwd`.
  `model` is stdin's `model`, which this range also rates on tool events
  (ADR-0049); `packages/cli/test/model-canonicals.test.ts` writes it. The
  projected PostToolUse's `model` is another session's (below), so it backs no
  rating; the captured ones do. `model/` holds this range's other `model`
  canonicals.

**One redaction.** The capturing machine's Windows account name is replaced with
`user` in `cwd`, `workspace_cwd` and `transcript_path`, as in
`fixtures/codex/0.148`.

Provenance:

| Fixture | Source |
| --- | --- |
| pre-tool-apply-patch-intercepted, post-tool-apply-patch-intercepted | **captured** 0.175.0 on Windows (2026-12-08), byte for byte the payloads of the same names in `fixtures/codex/0.148`, whose README describes the run (`.capture/codex-tool-cwd`, `--call patch`): an `apply_patch` heredoc in an `exec_command` with `workdir` = `sub\`, which Codex intercepts. Both carry `parent_tool_use_id` and `tool_target_is_remote: false`, and no `review_only`, so `tool.cwd` is their `cwd`, `...\project\sub`, under which the patch's relative path landed. The call's arguments were scripted, over the loopback playback model. |
| pre-tool-bash | **captured** 0.175.0 on Windows (2026-12-09), byte for byte the `Bash` PreToolUse in `.capture/interrupt/observations-codex-0.175.0.json` (the `tool-esc` case, interactive TUI, loopback model): an unmarked local call with no `workdir`, so `cwd` is the project. That run interrupted the call, so it shows the payload, not where the call ran; that a call without a `workdir` runs in the reported directory is the 2026-12-10 capture in `.capture/codex-tool-cwd` (`workdir-omit-0.175.0.json`). |
| post-tool-bash-projected | **constructed** (2026-12-13): a projection, not a payload Codex sent. Its `tool_name`, `tool_use_id`, `tool_input`, `tool_response`, its key order, and its `cwd` relative to the project (`<project>\sub`) are the background command's `Bash` PostToolUse in `.capture/codex-tool-cwd/background-0.175.0.json`, captured on 0.175.0 (2026-12-10), whose marker landed in that directory. That trace redacted the project and kept no session metadata, so the project path, `session_id`, `turn_id`, `transcript_path`, `model` and `permission_mode` are those of `pre-tool-bash`'s run, a different session. |

A verbatim pair from one session would replace both `Bash` fixtures: an
isolated 0.175.0 loopback run of `.capture/codex-hook-ask/drive.mjs --surface
exec --call shell --workdir sub none`, keeping both stdin payloads and the
marker's result.
