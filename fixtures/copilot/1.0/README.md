# GitHub Copilot CLI 1.0 fixtures

Captured from a real **GitHub Copilot CLI 1.0.101** session on 2026-10-20 via
stdin-teeing command hooks, on Windows except `tool-before-bash`, which is from a
Debian container. Rows naming another build were captured from that build on
the date given. See [`.capture/copilot/README.md`](../../../.capture/copilot/README.md)
for the procedure and the effect probes.

- `*.input.json` — native hook stdin payload, verbatim as captured.
- `*.enrichment.json` — what the harness did that the payload does not say:
  `nativeEvent`, the event the hook entry was registered for (camelCase Copilot
  payloads do not name their own event, so the generated entry passes it to
  the shim), and `harnessVersion`, the build a fixture was captured on when it
  is not the reference build 1.0.101. Canonical generation and the decode test
  decode each input as its build, so a 1.0.123 fixture's canonical carries
  `harness.version` 1.0.123; the decode test requires that build to have a
  captured validation record. A stop fixture may also carry `transcript`: the
  text of the session event log its payload names (`transcriptPath`, or
  `transcript_path`), as the capture's stop hook read it, but for the one
  elision below. The shim reads that file beside the payload, and the decoder
  takes `turn.stop.lastMessage` from it; canonical generation and the decode
  test hand it to the decoder the same way, and it never enters `raw`.
- `*.canonical.json` — expected canonical event from `decode()` **minus `raw`**:
  tests assert `decode(input, hint) === { ...canonical, raw: input }`.
- `declined.json` — captured inputs the adapter declines, with the expected
  error.

Root `turn-stop` canonicals take `continuationActive` directly from
`stop_hook_active`, even without a settled transcript. The field is absent
on the child stops (`turn-stop-pascal`, `turn-stop-subagent` and
`turn-stop-subagent-transcript`): a [continued child](../../../.capture/copilot/README.md#root-and-child-continuation-flags)
can still send `false` there.

**One redaction.** The capturing machine's Windows account name is replaced with
`user` throughout. Drive letters, backslash escaping, the container's `/work`
path, and every other path shape stay as captured, because the shape is evidence.

**One elision, in the stop transcripts only.** In the `transcript` of the five
`turn-stop*-transcript` fixtures, the text of Copilot's system message is
replaced by a marker that says how long it was after the account-name
redaction, which shortens each path in it:
`<elided: Copilot's system message, 23400 characters>`. That is the
`data.content` string of each `system.message` event, and in the one event
that repeats the text in blocks (the subagent's, on 1.0.129) each
`data.contentBlocks[].content` string as well. The text is Copilot's own, and
nothing here reads it: the decoder passes over `system.message` events, and no
claim about Copilot rests on what the message said. Only those string values
were replaced, in place. The rest of each `system.message` line, every other
event and every payload are as captured, byte for byte, the account name
apart.

## Provenance

| Fixture | Source |
| --- | --- |
| session-start, session-end, prompt-before, tool-before, tool-after, permission-request, turn-stop | **captured** 1.0.101 (2026-10-20), Windows |
| prompt-before-delegated | **captured** 1.0.128 (2026-12-20), Windows x64, [mixed local marketplace probe](../../../.capture/agent-plugins-copilot/README.md#can-a-guard-identify-a-delegated-prompt), `Own`. Scripted `explore` task. Native `userPromptSubmitted` for the same prompt as [the portable command](../agent-plugins-1.1/prompt-delegated.input.json). Only the native input carries the child and parent IDs. |
| session-start-pascal, tool-before-pascal, tool-before-pascal-bash, tool-before-pascal-read, tool-before-pascal-edit, tool-after-pascal, turn-stop-pascal | **captured** 1.0.101 (2026-10-20), Windows, VS Code compatible PascalCase entries beside the camelCase ones. `tool-before-pascal-bash` pins that the PascalCase `Bash` alias carries `command` and no dialect. |
| tool-before-bash | **captured** 1.0.101 (2026-10-20), Debian `node:24-bookworm` container; pins the `bash`/`posix` shape and dialect by effect (`/usr/bin/bash`) |
| tool-after-bash | **captured** 1.0.101 (2026-10-20), Debian `node:24-bookworm` container; the Linux `postToolUse` counterpart of the `bash` call, so the drift lane's Linux exchange has a fixture. |
| tool-before-create, tool-before-edit | **captured** 1.0.101 (2026-10-20) over the model provider; the tool calls were prompted, the payloads are native |
| tool-before-subagent, turn-stop-subagent | **captured** 1.0.101 (2026-10-20) during a subagent run; pin that a tool event and a turn stop fired inside a subagent carry `agentId`/`agentType`/`parentAgentId` |
| tool-before-mcp | **captured** 1.0.101 (2026-10-20) in `.capture/copilot/captured/mcp-stdio`; pins the `<server>-<tool>` name (`probe-probe_echo`) classified as `mcp` with no `tool.mcp` split |
| permission-request-mcp | **captured** 1.0.101 (2026-10-21) in a Debian container (`probe.mjs mcp-permission`); the same MCP call as `probe/probe_echo` on `permissionRequest` (its `preToolUse` was `probe-probe_echo`), classified as `mcp` with no `tool.mcp` split. Linux paths carry no account name |
| tool-error | **captured** 1.0.101 (2026-10-20): `view` on a missing path produces `postToolUseFailure` with `error: "Path does not exist"` |
| agent-start, agent-stop | **captured** 1.0.101 (2026-10-20): `task` with `agent_type: "explore"` |
| agent-start-pascal | **captured** 1.0.101 (2026-10-20) with a PascalCase `SubagentStart` entry: the payload is hybrid camel base + snake agent fields and omits `hook_event_name` |
| pre-compact | **captured** 1.0.101 (2026-10-21) in an interactive session using `/compact`; the payload carries `trigger: "manual"` and `transcriptPath` |
| user-prompt-transformed, error-occurred | **captured** 1.0.101 (2026-10-20) and **declined**: no portable event names a pre-model prompt transformation or a generic error |
| notification-shell-completed, notification-agent-idle | **captured** 1.0.101 (2026-10-21) in a Debian container and **declined**: `notification_type` `shell_completed` (a background shell finished while the agent was busy) and `agent_idle` (a background subagent). Linux paths carry no account name |
| tool-before-apply-patch, tool-before-pascal-apply-patch, permission-request-apply-patch | **captured** 1.0.123 (2026-12-08), Windows, `surface-probe.mjs tools` case `patch-multi`: model id `gpt-5.4` on the Responses wire against a loopback model, which scripted the call, so the patch text is ours while the payloads are native. They pin `apply_patch` as `file.edit` with the bare patch string as input and no file view, its PascalCase name `Edit` carrying the same string, and `permissionRequest` reporting the first file as `edit` with `{file_path, diff}` |
| permission-request-create | **captured** 1.0.123 (2026-12-08), Windows, case `create-claude` (`claude-sonnet-4.5`, completions, scripted `create`): `permissionRequest` names a create `edit` with `{file_path, diff}`, so it classifies as `file.edit` with no file view |
| tool-after-rg, tool-after-pascal-rg | **captured** 1.0.123 (2026-12-08), Windows, case `rg`, the same session as tool-before-rg: `postToolUse` carries `toolCallId` and `PostToolUse` `tool_use_id`, the same id as that call's `preToolUse`, beside `toolResult` / `tool_result` |
| tool-before-view, tool-after-view | **captured** 1.0.110 (2026-12-09), Windows, `surface-probe.mjs tools` case `call-ids`: the first of two `view` calls in one turn, its `preToolUse` and `postToolUse` both carrying `toolCallId: "call_hkn_first"`, the id the model gave it |
| tool-before-rg, tool-before-pascal-rg | **captured** 1.0.123 (2026-12-08), Windows, case `rg` (`gpt-5.4`, completions, scripted call): `rg` replaces `grep` under GPT-5 ids with the same `{pattern, paths, output_mode}` input; PascalCase name `Grep`; `file.read`, no file view |
| tool-before-watch-linux, tool-after-watch-linux, tool-before-pascal-watch-linux, tool-after-pascal-watch-linux | **captured** 1.0.123 (2026-12-09), Debian `node:24.23.0-bookworm` container as the drift job runs it, the session under `--network none`: the drift lane's own session (`drift-session-probe.mjs`, the driver's `rewrite` playback) with PascalCase entries beside its camelCase ones. The `bash` call's `preToolUse` and `postToolUse` carry `toolCallId`, and `PreToolUse` and `PostToolUse` `tool_use_id`, all `call_playback`, the playback model's id; `cwd` is the container's scratch. The camelCase pair is the Linux exchange the drift lane compares, beside its 1.0.101 shapes `tool-before-bash` and `tool-after-bash` |
| turn-stop-transcript, turn-stop-transcript-early | **captured** 1.0.101 (2026-12-18), Windows, `stop-transcript-probe.mjs` case `preamble-tool-text` (`claude-sonnet-4.5`, completions, headless `-p`) over the loopback model, `COPILOT_OFFLINE=true`: one `agentStop` after a step that said a preamble and called `view`, then a step that said the final reply. The model's texts were scripted markers (`HKN-ST-<nonce>-<case>-<step>`); the payload and both transcripts are captured. `turn-stop-transcript` carries the first read that held the stop's own `hook.start`, and its canonical the final reply, not the preamble. `turn-stop-transcript-early` is the same payload with the read made as the hook started, 2,643 bytes shorter after the account-name redaction: it ends at the final step's `assistant.turn_start`, so its canonical carries no `lastMessage` |
| turn-stop-transcript-empty | **captured** 1.0.101 (2026-12-18), Windows, the same probe, case `empty-final`: an `agentStop` whose last model step's `content` is `""`, after a step that said a marker and called `view`. The transcript is the first read that held the stop's `hook.start`; the canonical carries no `lastMessage`, though the turn's earlier step had text |
| turn-stop-pascal-transcript | **captured** 1.0.129 (2026-12-18), Windows, the same probe, case `pascal-preamble-tool-text` (a `Stop` entry beside `agentStop`): the PascalCase `Stop` payload, its path under `transcript_path` and its `timestamp` an ISO string of the instant the stop's `hook.start` states in milliseconds. The `Stop` entry ran after the `agentStop` entry had finished, so its first read held that `hook.start`. Markers scripted, payload and transcript captured |
| turn-stop-subagent-transcript | **captured** 1.0.129 (2026-12-18), Windows, the same probe, case `subagent`: the `agentStop` of an `explore` subagent, with `agentId`, `agentType` and `parentAgentId`. Its `transcriptPath` names the parent session's file, where the subagent's events carry its `agentId` at the top level, and its own `hook.start` carries it there and in `data.input`. The canonical's `lastMessage` is the subagent's reply, not the parent's preamble before it. Markers scripted, payload and transcript captured |

**The stop transcripts.** Each `transcript` above is Copilot's own session
event log, `events.jsonl`, as one read of it found it: a JSONL file whose
format no document states. Besides the events the decoder reads, it holds the
session's other events. Among them is the `system.message` Copilot sent the
model, once per agent. After the account-name redaction it is 23,373 to
23,705 characters for the top-level agent, and 9,158 for the subagent, whose
event also carries the same text as two blocks of 8,578 and 578; the markers
state those lengths. Its text is elided, as said above; the event, its
other fields and its place in the file are as captured. The account name is
redacted in every path, as in the payloads, and nothing else is changed. Every
Copilot process of these runs logged offline mode and showed no sign-in and no
account or policy fetch (`.capture/copilot/README.md`, "Stop transcript").

**The Windows loopback captures and a stored login.** The 1.0.110 and 1.0.123
Windows fixtures above were captured over the loopback model from scratch
homes. Later loopback runs on the same machine (2026-12-11) showed that such
a run still finds the account's stored GitHub login
(`.capture/copilot/README.md`, "Account isolation"). In those runs Copilot was
signed in to the account through a stored login, and fetched its
managed-settings policy (empty). Every model request went to the local
playback model; no Copilot model credit was spent. Whether the 2026-12-08 and
2026-12-09 runs signed in too is not known, since their Copilot logs were not
kept; their model requests also went only to the loopback model. The payloads
carry no account data beyond the redacted paths.

`tool.shell.dialect` is not in any payload. The decoder derives it from the
runtime tool name (ADR-0029): `powershell` ran Windows PowerShell 5.1, `bash`
ran `/usr/bin/bash`. A PascalCase `Bash` name is the Claude alias for both
runtime tools, so its shape entry carries no dialect.

The `permissionRequest` payload is the one camelCase shape with `toolInput`
instead of `toolArgs`, and it omits the shell `description` sibling.

The harness-watch drift lane compares a capture with every `*.input.json` in
this directory (the adapter's `fixtureDir`) of the same variant, the event and
tool name, whatever build it came from. A captured payload is clean when its
shape matches any of them, so a newer build's shape joins the older one
rather than replacing it.

From 1.0.106 the `preToolUse` and `postToolUse` payloads carry `toolCallId`
(camelCase) or `tool_use_id` (PascalCase); 1.0.101's do not
(`.capture/copilot/README.md`, "Tool call ids"). The only permission requests
captured from those builds, 1.0.123's `permission-request-apply-patch` and
`permission-request-create`, carry no id; no other build's permission request
was captured, so nothing here says whether one carries an id. The decoder reads either into `correlation.toolCallId` on
tool.before and tool.after where the target's range rates the field, which
the profiles from 1.0.106 do. Canonical generation decodes without a target
range, so these canonicals carry no `correlation.toolCallId`; `decode.test.ts`
pins it for ranges from 1.0.106 and its absence before.
