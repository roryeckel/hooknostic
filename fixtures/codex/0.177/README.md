# Codex CLI fixtures for 0.177.4's `tool.cwd`

Hook payloads captured on 0.177.4 for the standing rule of ADR-0045's
2026-12-14 amendment. The rule requires three things: a full route re-read at
the build's tag, a loopback capture matching 0.175.0's, and the build's own
captured fixtures. These are those fixtures.

**0.177.4 is not rated.** The re-read found that a dynamic tool a client
registers under the name `Bash` fires the same unmarked `Bash` events with the
hook host's directory, and the decoder cannot tell them apart from
`exec_command`'s. So the rating is withheld, pending the owner's decision, and a
target on 0.177.4 gets no `tool.cwd`. The canonicals show what a rated build's
decode gives for these payloads. `decode.test.ts` checks both the canonicals and
the withholding.

The fixtures live apart from `fixtures/codex/0.148`, which the adapter contract
reads against the reference build.

- `*.input.json`: native hook stdin payload.
- `*.canonical.json`: the canonical event from `decode()` with `tool.cwd`
  enabled, as for a rated build, **minus `raw`** and `harness.version`, which the
  test supplies. `tool.cwd` is stdin's `cwd`.

**One redaction.** The capturing machine's Windows account name is replaced with
`user` in `cwd`, `workspace_cwd` and `transcript_path`, as in
`fixtures/codex/0.148`. Nothing else is changed: key order, values and the
scratch folder names are as Codex sent them.

All seven come from the four runs recorded in `.capture/codex-tool-cwd` (README,
2026-12-14 sections): codex-cli 0.177.4 on Windows, 2026-12-14, over the loopback
playback model, with no model credits spent. Each run was a
`.capture/codex-hook-ask/drive.mjs --surface exec ... none` launch from a scratch
install, and its call arguments were scripted. Each pair below is one session's
PreToolUse and PostToolUse, so this build needs no projected fixture, unlike
0.175.0's `post-tool-bash-projected`.

Provenance:

| Fixture | Source |
| --- | --- |
| pre-tool-bash-workdir, post-tool-bash-workdir | **captured** 0.177.4 on Windows (2026-12-14), the `exec-none` run (`workdir` = `sub\`): an unmarked local `Bash` call whose `cwd` is `...\project\sub`, where the call's marker landed (`workdir-sub-0.177.4.json`). |
| pre-tool-bash, post-tool-bash | **captured** 0.177.4 on Windows (2026-12-14), the `exec-none-workdir-omit` run (no `workdir`): `cwd` is the project, the selected environment's directory, where the marker landed (`workdir-omit-0.177.4.json`). |
| post-tool-bash-background | **captured** 0.177.4 on Windows (2026-12-14), the `exec-none-background` run: the one `Bash` PostToolUse for a background `exec_command` (`workdir` = `sub\`, `tool_use_id` `call_exec`), fired on the completion a `write_stdin` poll observed; `cwd` is `...\project\sub`, where the marker landed (`background-0.177.4.json`). |
| pre-tool-apply-patch-intercepted, post-tool-apply-patch-intercepted | **captured** 0.177.4 on Windows (2026-12-14), the `exec-none-patch` run: an `apply_patch` heredoc in an `exec_command` with `workdir` = `sub\`, which Codex intercepts. Both carry `parent_tool_use_id` (`call_playback`, the outer call), `workspace_cwd` (the project) and `tool_target_is_remote: false`, and no `review_only`, so `tool.cwd` is their `cwd`, `...\project\sub`, under which the patch's relative path landed (`intercepted-patch-0.177.4.json`). |
