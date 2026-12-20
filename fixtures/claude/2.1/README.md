# Claude Code 2.1 fixtures

Captured from a real **Claude Code 2.1.238** session on Windows (2026-08-20) via
stdin-teeing command hooks (`.capture/claude`), except where noted.

- `*.input.json` — native hook stdin payload, verbatim as captured.
- `*.canonical.json` — expected canonical event from `decode()`, **minus `raw`**:
  tests assert `decode(input) === { ...canonical, raw: input }`.
- `*.output.json` — expected native result from `apply()` for a given canonical
  HookResult (the driving HookResult lives in the adapter's apply tests).

**One redaction.** The capturing machine's Windows account name is replaced with
`user` throughout — in `cwd`, in `transcript_path`, and in the mangled
`C--Users-user-…` project directory derived from it. Nothing else was altered:
these stay Windows paths with their real drive letter, backslash escaping, and
structure, because that shape is itself evidence about what the harness sends.

Provenance notes:

| Fixture | Source |
| --- | --- |
| session-start, session-end, prompt-submit, pre-tool-bash, pre-tool-read, post-tool-bash, post-tool-failure, subagent-start, subagent-stop, stop | **captured** 2.1.238 |
| session-start-resume, session-start-fork | **captured** 2.1.353 (2026-12-19), Windows, `claude -p` against the loopback model. Native `SessionStart` stdin from a user-scope local marketplace plugin in the [session controls](../../../.capture/agent-plugins-boundaries/README.md#translated-claude-sessionstart). Same original `--resume` id in both launches; only `--fork-session` changed the id and transcript. The native decoder retains both calls. Only the new root qualifies for portable `SessionStart`. |
| stop-empty, stop-continued | **captured** 2.1.353 (2026-12-20), Windows, `claude -p` with two user-scope marketplace plugins in the [Stop controls](../../../.capture/agent-plugins-boundaries/README.md#translated-claude-stop). The loopback model returned two empty text answers, then `done`. Both native `Stop` hooks saw the same session and prompt ids, first with `stop_hook_active: false` and no `last_assistant_message`, then `true` with the continued text. The bridge uses the flag directly from stdin. |
| pre-tool-powershell | **captured** 2.1.250 (2026-08-30) -- pins that `PowerShell` shares `Bash`'s `command` key, which until then rested on inference |
| pre-tool-write, pre-tool-edit, pre-tool-notebookedit | **captured** 2.1.283 (2026-09-27) over the loopback playback model (`.capture/file-tools`): the hook payloads are native, the argument *values* are scripted. Pins the path keys (`file_path`; `notebook_path` for NotebookEdit). The harness itself adds `replace_all: false` to Edit input. MultiEdit was not advertised on 2.1.283 and stays uncaptured. |
| pre-tool-monitor | **captured** 2.1.337 (2026-12-08) over the loopback playback model (`.capture/claude-hook-surface`), under the `Bash\|Monitor\|PowerShell` matcher hooknostic now generates for `kind: "shell"`: Monitor's own input (`description`, `timeout_ms`, `command`), with the argument values scripted. Pins Monitor's `command` key. Its canonical shell view has no `dialect`: no capture has established which interpreter runs a Monitor command. Under a `Bash\|PowerShell` matcher the same call reached the hook as a Bash-named payload instead (README there). |
| pre-tool-monitor-ws | **captured** 2.1.337 (2026-12-08) under the same matcher: a Monitor WebSocket watch against a loopback WebSocket server the probe ran (it connected). Its input names a `ws` source and no `command`, so the canonical kind is `other` with no shell view. A hook matched `Bash\|PowerShell` did not run for it. |
| pre-tool-mcp, permission-request-mcp | **captured** 2.1.337 (2026-12-08) in headless `-p` over the loopback playback model (`.capture/claude-hook-surface`), calling the playback lane's stdio MCP fixture server configured through `--mcp-config`; pre-tool-mcp under `--dangerously-skip-permissions`, permission-request-mcp under `--permission-mode manual`. Both carry `mcp_server: {name, source}` (`source: "dynamic"` for a `--mcp-config` server), which the decoder leaves in `raw`: `tool.mcp` is still read from the tool name. 2.1.238 sends no `mcp_server`. |
| post-tool-mcp, post-tool-read | **captured** 2.1.337 (2026-12-08) in headless `-p` over the loopback playback model (`.capture/claude-hook-outputs`): the MCP fixture tool's PostToolUse (its `tool_response` is the server's content-block array, and the payload carries `mcp_server`) and Read's on a seeded text file. Argument values scripted. The output shapes a replacement must keep. |
| post-tool-replace-bash.output.json, post-tool-replace-read.output.json, post-tool-replace-mcp.output.json | constructed expected outputs for a string (Bash, Read) and an object (MCP) `replaceOutput`; each follows a shape that reached the model on 2.1.238 and 2.1.337 in `.capture/claude-hook-outputs` |
| `tool.shell.dialect` in pre-tool-bash, post-tool-bash, permission-request and pre-tool-powershell canonicals | Not in any payload: the decoder derives it from `tool_name` (ADR-0029). The claim that each name pins a grammar family is **live-probe** evidence in `.capture/shell-dialects`: `Bash` ran bash or zsh on Windows, macOS and Linux (2.1.286, 2.1.295, and the reference build on Windows), and `PowerShell` ran Windows PowerShell or PowerShell 7 on Windows (2.1.295). |
| pre-tool-approval.output.json | constructed expected output; `ask` schema-derived from the 2.1.263 binary and verified in the Windows PTY live probe (2026-09-07), see `.capture/harness-playback/README.md` |
| permission-request | **captured** 2.1.238 (2026-12-08) in an interactive pty session over the loopback playback model (`.capture/claude-hook-surface`): the payload is native, the Bash command is scripted. It has no `tool_use_id`, unlike the doc-derived fixture it replaces (R2, fetched 2026-08-20). The reference build does not fire PermissionRequest in headless `-p`; 2.1.337 does, with the same keys. |
| pre-compact, post-compact | doc-derived (R2) — compaction is impractical to trigger in a short headless session |
| pre-tool-bash-model, post-tool-bash-model, stop-model | **captured** 2.1.347 (2026-12-14), Linux, harness-watch run 49413878041, artifact `drift-verdict-claude`: the drift lane's own headless `-p` session over the loopback playback model in the Debian `node:24.23.0-bookworm` container (`PreToolUse.jsonl` SHA-256 `c40b8054e7f2ed90b2609df2a70659709c62c85862dd0addcb89c52b3416270f`, `PostToolUse.jsonl` `ac3dcb1112c25863e9d7bb7162ac41ab1ffc92f9daff2796f8a81e8d27f0e9db`, `Stop.jsonl` `160b674b38b9ee50d8c25c1d92dbca728b757e492e3b517fe240ffe773aee058`), verbatim. `cwd` and `transcript_path` are the container's scratch, and the Bash command is the playback model's scripted call. Beside the 2.1.238 keys, each carries `model` (the `--model` name the drive passed, `hooknostic-drift`) and `context_window: {context_window_size}` (1000000 for that unrecognized name, with `CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1` set; no capture has recorded the value for a model Claude knows). The CHANGELOG adds both to "tool, permission and Stop hooks" in 2.1.345. `BaseHookInput` in `sdk.d.ts` of `@anthropic-ai/claude-agent-sdk@0.3.347` (the SDK release naming `claudeCodeVersion` 2.1.347) declares both optional (type-derived, as the committed surface snapshot classifies that source): `model` is "Present on events such as PreToolUse, PostToolUse, PermissionRequest, Stop and SubagentStop, and on SessionStart when known", and `context_window` is on the same events except SessionStart. In the same session, SessionStart, UserPromptSubmit and SessionEnd carried neither and matched session-start, prompt-submit and session-end. The decoder leaves both in `raw` |

Field-name ground truth established by capture (differs from some doc phrasing):
`UserPromptSubmit.prompt` (not `user_prompt`), `SessionStart.source`,
`SessionEnd.reason`, `PostToolUseFailure.error` / `is_interrupt`, `Stop`
carries additive `background_tasks` / `session_crons` arrays.
