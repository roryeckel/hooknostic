# Codex CLI 0.148 fixtures

Captured from a real **codex-cli 0.148.0** session on Windows (2026-08-20) via
stdin-teeing command hooks in a trusted project (`.capture/codex`), except
where noted. Payload shapes cross-validated against the JSON Schemas embedded
in the codex binary (`*.command.input` / `*.command.output`, draft-07,
`additionalProperties: false`).

- `*.input.json` — native hook stdin payload.
- `*.canonical.json` — expected canonical event from `decode()` **minus `raw`**
  (tests splice `raw: input` back in). Decoded for the recommended range, so a
  tool event carries stdin's `model` as `model`, which every profile rates
  there (ADR-0049); the other events' `model` canonicals are in `model-0.148`
  and `model-0.174`, decoded for the profiles that rate them.
- `*.output.json` — expected native result from `apply()`.

**One redaction.** The capturing machine's Windows account name is replaced with
`user` throughout — in `cwd` and in `transcript_path`. Nothing else was altered:
these stay Windows paths with their real drive letter, backslash escaping, and
structure, because that shape is itself evidence about what the harness sends.

Provenance:

| Fixture | Source |
| --- | --- |
| session-start, session-end, prompt-submit, pre-tool-bash, post-tool-bash, stop | **captured** 0.148.0 |
| plugin-session-start, plugin-session-resume | **captured** 0.179.0 on Windows (2026-12-19), [native marketplace drive](../../../.capture/agent-plugins-boundaries/README.md#can-a-native-codex-plugin-host-sessionstart), `--sessions hooks`, plugin A. `new` and `resume` give the same session id and different `source` values. The extended path prefix on resume is as received. |
| plugin-post-parent, plugin-pre-child, plugin-post-child | **captured** 0.179.0 on Windows (2026-12-19), [native tool drive](../../../.capture/agent-plugins-boundaries/README.md#can-codex-translate-tool-events), `--sessions tools`, plugin A, `shared`. The loopback model scripted the same call id for the parent's `spawn_agent` and the child's `exec_command`. All three inputs carry it in the same session; only the child has `agent_id`. The parent's result is a JSON **string**. |
| plugin-post-image | **captured** in the same drive, `present`. The loopback model asked `view_image` to read the drive's one-pixel PNG. The hook's output is an array; its data URL says `application/octet-stream` even though the model received `image/png`. |
| plugin-subagent-start, plugin-subagent-stop | **captured** in the same drive, `updated` after reinstalling A. The loopback model scripted a `spawn_agent`, a child reply and a `wait_agent`. Both hooks report the new root session id and the same child `agent_id`. The earlier schema-derived pair below remains the reference-build example. |
| plugin-stop-empty, plugin-stop-continued | **captured** 0.179.0 on Windows (2026-12-19), [native marketplace Stop drive](../../../.capture/agent-plugins-boundaries/README.md#can-codex-combine-stop-requests), `--sessions stop`, plugin A, `empty`. The loopback model completed an empty response, then answered `done` after both plugins requested continuation. The session and turn ids stayed the same. The first `last_assistant_message` was null. `stop_hook_active` changed from false to true; the decoder copies the boolean to `continuationActive` and keeps the original in `raw`. |
| subagent-start, subagent-stop | schema-derived from the binary's embedded wire schemas (events did not fire in headless `codex exec` capture) |
| permission-request, permission-request-workdir | **captured** 0.148.0 and 0.174.0 respectively, on Windows (2026-12-08), in the interactive TUI over the loopback playback model (`.capture/codex-hook-ask`, the `native` control): `approval_policy = "on-request"`, `sandbox_mode = "workspace-write"`, and a scripted `exec_command` asking for `sandbox_permissions: "require_escalated"` with a `justification` and `workdir` = `sub\` (arguments scripted, payloads verbatim). Codex drew its own approval prompt and fired PermissionRequest. `tool_input` carries the justification as `description` beside `command`, and there is no `tool_use_id`. On 0.148.0 `cwd` is the session's directory; on 0.174.0 it is the call's `workdir` (`.capture/codex-tool-cwd`). 0.175.0 sent the same keys and the same `cwd`. Replaced a schema-derived fixture that had no `description`. |
| pre-compact, post-compact | schema-derived (compaction impractical to trigger headless) |
| pre-compact-auto, post-compact-auto | **captured** 0.148.0 on Windows (2026-12-09), `.capture/codex-model-request` scenario `compact`: headless auto-compaction over the loopback playback model, induced by a scripted response reporting more input tokens than `model_auto_compact_token_limit` (`trigger: "auto"`). They upgrade the schema-derived pair above to captured evidence for the same shape. |
| pre-tool-exec-command | **constructed** (2026-08-30): tool args from the 0.151.0 router debug log (`.capture/codex-tools/README.md`), envelope schema-derived. Filed here because the adapter's capability profile for 0.151.0 (`>=0.140 <0.171`) covers it. **No hook has ever been observed receiving this shape** -- on 0.151.0 the hook boundary translates `exec_command` calls into `Bash`/`command` payloads and drops `workdir`; the fixture pins the defensive `cmd`/`workdir` mapping for a version or surface that passes the router shape through. |
| pre-tool-apply-patch-add, -update-move, -delete, -multi, post-tool-apply-patch-add, pre-tool-view-image | **captured** 0.156.1 (2026-09-27) over the loopback playback model (`.capture/file-tools`): hook payloads native, patch text and paths scripted. `apply_patch` is a freeform tool and reaches hooks as `tool_name: "apply_patch"`, `tool_input: { command: <patch text> }` for every operation; `view_image` as `tool_input: { path }`. Filed here because the adapter's capability profile for 0.156.1 (`>=0.140 <0.171`) covers it. |
| no `tool.shell.dialect` in any canonical | An observed absence, recorded as **live-probe** evidence in `.capture/shell-dialects` (0.156.1, Windows, macOS and Linux) rather than in these fixtures: byte-identical `Bash`/`command` payloads ran PowerShell and cmd on Windows, and bash, zsh, dash and PowerShell on Linux, by a per-call selector no hook input carries (ADR-0029). |
| pre-tool-exec-command-rewrite.output | derived from the above: the `updateShell` lowering under `cmd`, per the same PreToolUse output wire schema as pre-tool-rewrite.output. |
| pre-tool-workdir, post-tool-workdir | **captured** 0.174.0 on Windows (2026-12-08) over the loopback playback model (`.capture/codex-tool-cwd`, driven by `.capture/codex-hook-ask/drive.mjs`): the scripted `exec_command` call set `workdir` to the project's `sub\` directory (arguments scripted, payloads verbatim). From 0.166.0 a tool event's `cwd` names the call's working directory, so here `cwd` -- and the canonical `session.cwd` -- is `...\project\sub` while the same session's SessionStart and Stop reported `...\project`. `tool_input` still carries no `workdir` and stdin has no second cwd field. The canonicals pin today's decoding; whether a tool event's directory belongs in `session.cwd` is an open decision (see the capture README). Filed here because the adapter's capability profile for 0.174.0 (`>=0.171 <1`) covers it. |
| pre-tool-apply-patch-intercepted, post-tool-apply-patch-intercepted | **captured** 0.175.0 on Windows (2026-12-08), same procedure with `--call patch`: the scripted `exec_command` carried an `apply_patch <<'EOF'` heredoc with `workdir` = `sub\`, which Codex intercepts and applies itself. Besides the outer `Bash` PreToolUse, Codex dispatched PreToolUse and PostToolUse as `apply_patch` carrying three fields new in 0.175.0: `parent_tool_use_id` (the outer call's id), `workspace_cwd` (`...\project`, the session's directory) and `tool_target_is_remote: false`; `cwd` is the patch's directory (`...\project\sub`), against which its relative paths resolve, and `tool_use_id` is a fresh UUID. The canonicals pin today's decoding: `session.cwd` from `cwd`, the new fields in `raw` only. 0.174.0 dispatched only the outer `Bash` PreToolUse for the same call, and no PostToolUse. Filed here because the adapter's capability profile for 0.175.0 (`>=0.171 <1`) covers it. |
| pre-tool-ask.output | **constructed** from the PreToolUse output wire schema, which lists `ask`. It is wire-valid and **not honoured**: live-probed on 0.148.0 and 0.174.0 (`.capture/codex-hook-ask`), the hook engine rejects it ("PreToolUse hook returned unsupported permissionDecision:ask"), shows no prompt, and runs the call. `tool.before.requestApproval` is unsupported; the fixture pins the defensive encoding and is the body the playback inverted watch sends. |
| pre-tool-code-mode, post-tool-code-mode | **captured** 0.156.1 on Windows (2026-09-27), `.capture/codex-code-mode`: the hook payloads for a nested `tools.exec_command` call inside a Code Mode `exec` (`tool_mode: "code_mode_only"`, loopback model). Filed here because the adapter's profile covers 0.156.1. The model's `custom_tool_call` was scripted, so it is constructed, but the hook payloads are verbatim. They have the direct `Bash` shape. `tool_use_id` is Codex's nested id (`exec-<uuid>`), not the model's `call_id`. The paths are a scratch temp project. That the outer `exec` dispatches no hook at all is an observed absence, so it is recorded as live-probe evidence, not in these fixtures. |

Version-0.148.0 ground truth worth noting:

- Repo-level `.codex/hooks.json` uses **PascalCase** event keys and a
  Claude-compatible `{hooks: {Event: [{matcher?, hooks: [{type, command,
  timeout}]}]}}` shape; it is only loaded for **trusted projects**, and each
  hook additionally requires persisted hook trust (`[hooks.state]` hashes in
  `~/.codex/config.toml`) or `--dangerously-bypass-hook-trust`.
- The `plugin_hooks` feature is **removed** in 0.148.0 (`codex features`):
  plugin-bundled `hooks/hooks.json` does not load, contrary to R3 docs.
- `tool_response` is a plain string for shell tools; `turn_id` is present on
  turn-scoped events; `transcript_path` is nullable.
- PreToolUse output wire: `permissionDecision ∈ allow|deny|ask` (not
  "escalate"), `updatedInput`, `additionalContext`; top-level
  `decision ∈ approve|block`. The engine rejects `ask` at runtime and fails
  open (live-probed, `.capture/codex-hook-ask`), and its output parser rejects
  `decision: approve` the same way (source-read only): the schema admitting a
  value is not support.
  `updatedInput` verified honoured live on 0.151.0 (rewritten command reached
  the spawn -- see `.capture/codex-tools/README.md`, write-path verification).
- PermissionRequest output: `hookSpecificOutput.decision.behavior ∈
  allow|deny` (+ `message`); `updatedInput`/`updatedPermissions`/`interrupt`
  are reserved and currently **fail closed**; no context channel.
- PostToolUse output: `decision: "block"` + reason; `updatedMCPToolOutput`
  (MCP tools only); `additionalContext`.
- PreCompact/PostCompact outputs expose no decision — compaction cannot be
  blocked via JSON.
