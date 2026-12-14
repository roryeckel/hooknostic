# Codex CLI fixtures for 0.175.0's `tool.cwd`

Hook payloads decoded for `CODEX_TOOL_CWD_RANGE` (`0.175.0`,
`packages/adapter-codex/src/profile.ts`), the one build whose tool events carry
`tool.cwd` (ADR-0045). They live apart from `fixtures/codex/0.148` because the
adapter contract reads that directory against the reference build, where the
field is never produced. `decode.test.ts` decodes these for this build, and
holds the profile's `tool.cwd` ratings to them.

- `*.input.json` – native hook stdin payload.
- `*.canonical.json` – expected canonical event from `decode()` **minus `raw`**
  and `harness.version`, which the test supplies. `tool.cwd` is stdin's `cwd`.

**One redaction.** The capturing machine's Windows account name is replaced with
`user` in `cwd`, `workspace_cwd` and `transcript_path`, as in
`fixtures/codex/0.148`.

Provenance:

| Fixture | Source |
| --- | --- |
| pre-tool-apply-patch-intercepted, post-tool-apply-patch-intercepted | **captured** 0.175.0 on Windows (2026-12-08), byte for byte the payloads of the same names in `fixtures/codex/0.148`, whose README describes the run (`.capture/codex-tool-cwd`, `--call patch`): an `apply_patch` heredoc in an `exec_command` with `workdir` = `sub\`, which Codex intercepts. Both carry `parent_tool_use_id` and `tool_target_is_remote: false`, and no `review_only`, so `tool.cwd` is their `cwd`, `...\project\sub`, under which the patch's relative path landed. |
| pre-tool-bash-workdir, post-tool-bash-workdir | **constructed** (2026-12-13): the captured 0.174.0 payloads `fixtures/codex/0.148/pre-tool-workdir` and `post-tool-workdir`, byte for byte, filed here for 0.175.0. What 0.175.0 sent for the same call was observed and kept only in part (`.capture/codex-tool-cwd/observations.json`, `0.175.0`, `exec-none`): the same keys, in the same order, with `cwd` the call's `workdir`, and no `tool_target_is_remote` or `review_only`. Its `session_id`, `turn_id` and `transcript_path` values were not kept, so these carry 0.174.0's. Replacing them with verbatim 0.175.0 payloads needs the same drive rerun on 0.175.0 with its tee's payloads kept. |

The call's arguments were scripted, over the loopback playback model; the hook
payloads are what Codex sent.
