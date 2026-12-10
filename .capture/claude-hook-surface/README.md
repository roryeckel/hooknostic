# Claude Code hook surface: PermissionRequest, Monitor and MCP provenance

Evidence class: **live-probe** for behaviour (what a hook's answer changed,
observed by effect) and **captured** for the hook payloads promoted to
`fixtures/claude/2.1`. Run on **2026-12-08** on Windows against Claude Code
**2.1.337** (the build the scheduled lane last validated) and **2.1.238** (the
reference build), each installed from npm into an isolated directory with
`--ignore-scripts` and its own `install.cjs` run explicitly. No model credits:
every probe runs against the repository's loopback playback model
(`packages/cli/test/harness-playback.ts`), so model responses and tool-call
argument *values* are scripted; hook payloads and the harness's behaviour are
not.

## Questions

1. Does `hookSpecificOutput.additionalContext` from a **PermissionRequest**
   hook reach the model? The adapter rated `permission.request.context.add`
   `exact` on the strength of `docs/baseline-2026-08-20.md`; the current hooks
   reference lists no such field on this event.
2. Does PermissionRequest fire in **headless `-p`**, and under which permission
   modes? The CHANGELOG for 2.1.268 says "Fixed PermissionRequest hooks not
   firing in `--print` mode"; the adapter said interactive-only, and the
   PermissionRequest fixture was doc-derived.
3. What does a hook see for a shell command Claude starts with the **Monitor**
   tool (CHANGELOG 2.1.314, hooks reference "Match Monitor commands"), and which
   of its answers take effect? The generated matcher for `match: { kind:
   "shell" }` was `Bash|PowerShell`, and Monitor was not in the toolmap.
4. What does the `mcp_server` object on MCP tool events (documented from
   2.1.274) look like?

## Method

Every probe gives each run a fresh git-initialized project and an isolated
`CLAUDE_CONFIG_DIR`, seeded with the playback pty lane's constructed
onboarding state. Hooks are user-settings command hooks: `hook.mjs`, written
per run by `common.mjs`, tees each dispatch's stdin and answers from
`answers.json` by a per-entry label, so every record says what the hook
received and what it emitted. Each string a hook emits carries a per-run
nonce, so a match in a recorded model request names the channel that
delivered it. The environment follows the pty lane's rule: no model
credentials, no `CLAUDECODE`/`CLAUDE_*` (except `CLAUDE_CODE_GIT_BASH_PATH`),
`AI_AGENT` or `TRACEPARENT`; the playback lane's traffic settings
(`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and the rest) apply.

```powershell
pnpm run bundle
$env:HOOKNOSTIC_CLAUDE_BIN = "<scratch>\claude-2.1.337\node_modules\@anthropic-ai\claude-code\bin\claude.exe"
$env:HKN_PROBE_OUT = "<scratch>\out"        # default: .capture/claude-hook-surface/captured (git-ignored)
$env:HKN_PROBE_SCRATCH = "<scratch>\runs"   # default: the OS temp directory
node --experimental-strip-types .capture/claude-hook-surface/permission-context-pty.mjs
node --experimental-strip-types .capture/claude-hook-surface/permission-headless.mjs
node --experimental-strip-types .capture/claude-hook-surface/monitor.mjs
node --experimental-strip-types .capture/claude-hook-surface/mcp.mjs
node --experimental-strip-types .capture/claude-hook-surface/promote.mjs [--into <dir>] [--fixtures]
```

`permission-context-pty.mjs`, `permission-headless.mjs` and `monitor.mjs` take
`[--scratch <dir>] [case ...]` (`args.mjs`). `--scratch` names the runs folder
and wins over `HKN_PROBE_SCRATCH`; it and its operand are read before the case
names, so a folder named like a case is never run as one. A runner refuses an
argument that is neither, before it starts Claude
(`scripts/claude-hook-surface-args.test.mjs`).

- **`permission-context-pty.mjs`** starts the interactive TUI under node-pty
  with `--permission-mode manual` (as the playback pty lane does), walks the
  first-run dialogs, and sends a prompt whose scripted Bash call trips a
  permission prompt. The PermissionRequest hook answers per variant:
  `allow-context` (`decision.behavior: "allow"` plus `additionalContext`),
  `deny-context` (`"deny"` with a nonce `message`, plus `additionalContext`),
  and `context-only` (only `additionalContext`, which is what the adapter
  emitted for a portable `addContext`; the drive then approves the native
  prompt). Two controls ride along: UserPromptSubmit and PreToolUse each
  return their own `additionalContext`. After the turn a second prompt is
  sent, so a context queued for a later turn would show too.
- **`permission-headless.mjs`** runs `-p` once per mode (no flag, `manual`,
  `default`, `acceptEdits`, `dontAsk`, `auto`, `--dangerously-skip-permissions`)
  with observe-only hooks; then, in every mode where PermissionRequest fired,
  once with a hook that allows and once with one that denies with a nonce.
- **`monitor.mjs`** first records Monitor's live schema (2.1.337 lists it as
  a deferred tool, loaded through `ToolSearch`, as the playback driver loads
  deferred MCP tools). Each case scripts one Monitor call whose command writes
  `hooknostic-original` to a marker file; a rewrite replaces that word with
  `hooknostic-rewritten`, so the marker names the command that ran. Hooks use
  the matcher hooknostic generated for `kind: "shell"` (`Bash|PowerShell`), no
  matcher, or the matcher it generates once Monitor is classified as shell
  (`Bash|Monitor|PowerShell`), and, for an author's exact selection, `Bash`
  alone and `Bash|Monitor`. Rewrites are a bare `updatedInput`, as the adapter
  emits them, and once with `permissionDecision: "allow"`. A `ws-observe` case
  runs a minimal WebSocket server on loopback (RFC 6455 handshake, one text
  frame, close) and scripts a watch against it.
- **`mcp.mjs`** calls the playback lane's stdio MCP fixture server
  (`--strict-mcp-config --mcp-config`), under `--dangerously-skip-permissions`
  and under `manual`.
- **`promote.mjs`** reads `HKN_PROBE_OUT` as the probes left it and writes
  `observations-<version>.json` (here, or in `--into <dir>`; compact facts, the
  account name redacted through `scripts/redact-capture.mjs`) and, with
  `--fixtures`, the fixtures named below with canonicals from today's decoder.
  Each probe, by contrast, claims its own case folder under `HKN_PROBE_OUT`,
  `<probe>/<version>/<case>`, new or empty, and refuses one an earlier run
  filled rather than overwrite it.

## Observations

The full per-run facts are in `observations-2.1.337.json` and
`observations-2.1.238.json`. Request indices there count every request the
loopback served; the ones without tools are auxiliary (session titling).

### 1. PermissionRequest `additionalContext` never reaches the model

| Build | Variant | Prompt outcome | PermissionRequest context in a request | Deny message in a request | Controls (UserPromptSubmit, PreToolUse) |
| --- | --- | --- | --- | --- | --- |
| 2.1.238, 2.1.337 | `allow-context` | allowed, command ran | never | n/a | both delivered |
| 2.1.238, 2.1.337 | `deny-context` | denied, command did not run | never | yes, as the tool result | both delivered |
| 2.1.238, 2.1.337 | `context-only` | native prompt rendered; approved by the drive, command ran | never | n/a | both delivered |

- The extra key did not invalidate the answer: `allow` and `deny` beside
  `additionalContext` took effect, and no hook error rendered.
- The context string reached neither the request after the tool result nor
  the next turn's request, on either build. The controls show the search
  finds a delivered context in those same requests.
- `docs/baseline-2026-08-20.md` listed PermissionRequest among the events
  whose `additionalContext` is model-visible. That was wrong for both builds.

### 2. PermissionRequest fires in `-p` from 2.1.268, in the prompting modes only

| Build | Mode (flag) | Hook `permission_mode` | PermissionRequest | Unanswered outcome |
| --- | --- | --- | --- | --- |
| 2.1.238 | none, `manual` | `default` | **never** | denied: "This command requires approval" |
| 2.1.337 | none, `manual`, `default` | `default` | fired | denied: "This command requires approval" |
| 2.1.337 | `acceptEdits` | `acceptEdits` | fired | denied, as above |
| 2.1.337 | `dontAsk` | `dontAsk` | never | denied by the mode's own message |
| 2.1.337 | `auto` | `auto` | never | denied: "Auto mode is unavailable: its safety check does not run for this session" (`auto_mode_no_check_in_session`: the server-side check cannot pass through the loopback) |
| 2.1.337 | `--dangerously-skip-permissions` | `bypassPermissions` | never | ran |

On 2.1.337, in each mode where it fired, an `allow` let the command run and a
`deny` stopped it with the hook's message as the model-visible tool result.
The `auto` row shows only that the loopback cannot carry auto mode's
server-side check: the call was refused before any permission decision, so the
run says nothing about what auto mode does with a call that would prompt when
the check is available.
The CHANGELOG puts the change at 2.1.268; the probe saw the two ends, not the
boundary.

The payload, interactive on 2.1.238 and headless on 2.1.337, carries
`session_id`, `transcript_path`, `cwd`, `prompt_id`, `permission_mode`,
`effort`, `hook_event_name`, `tool_name`, `tool_input` and
`permission_suggestions`, and **no `tool_use_id`**. The doc-derived fixture had
one, and the profile claimed `permission.request.correlation.toolCallId` from
it.

### 3. Monitor commands

Monitor's 2.1.337 schema: `description` and `timeout_ms` required; `command`
("Shell command or script. Each stdout line is an event; exit ends the
watch.") or `ws` (a WebSocket, "Cannot be combined with command").

| Hook | Dispatch it receives for one Monitor call | Answer | Marker |
| --- | --- | --- | --- |
| PreToolUse, `Bash\|PowerShell` | one, `tool_name: "Bash"`, `tool_input: {command, description}`, the Monitor call's `tool_use_id` | none | original ran |
| | | `deny` | did not run |
| | | bare `updatedInput` | **original ran** |
| | | `updatedInput` + `allow` | **original ran** |
| PreToolUse, no matcher | one, `tool_name: "Monitor"`, Monitor's own input | bare `updatedInput` | rewritten ran |
| | | `deny` | did not run |
| PreToolUse, `Bash\|Monitor\|PowerShell` | one, `tool_name: "Monitor"`, Monitor's own input | none | original ran |
| | | bare `updatedInput` | rewritten ran |
| | | `deny` | did not run |
| PostToolUse, `Bash\|PowerShell` | **none** | | |
| PostToolUse, no matcher or `Bash\|Monitor\|PowerShell` | one, `tool_name: "Monitor"`, `tool_response: {taskId, timeoutMs, persistent}` | | |
| PermissionRequest (`manual`), `Bash\|PowerShell` | one, `tool_name: "Bash"` | `allow` | did not run (allow ignored) |
| | | `deny` | did not run; the hook's message is the tool result |
| PermissionRequest (`manual`), no matcher or `Bash\|Monitor\|PowerShell` | one, `tool_name: "Monitor"` | `deny` | did not run; the hook's message is the tool result |
| PreToolUse, `Bash` alone | one, `tool_name: "Bash"`, as under `Bash\|PowerShell` | `deny` | did not run |
| | | bare `updatedInput` | **original ran** |
| PreToolUse, `Bash\|Monitor` | one, `tool_name: "Monitor"`, Monitor's own input | none | original ran |

A plain Bash call under `Bash|Monitor|PowerShell` was rewritten as before.

A **WebSocket watch** (`ws: {url}` against a WebSocket server the probe ran on
loopback, which the watch reached) reached PreToolUse hooks with no matcher or
`Bash|Monitor|PowerShell` as Monitor's own input, `{description, timeout_ms,
ws: {url}}` with no `command`, and PostToolUse under the latter. A hook matched
`Bash|PowerShell` did not run for it, as the hooks reference says of a `Bash`
matcher.

The `Bash`-named dispatch carries the same keys as a real Bash call's, so
nothing in the payload tells a hook it stands for a Monitor command: a shell
rewrite is reported to the hook as applied and silently does not happen. A
hook with no matcher sees `Monitor` instead, which the adapter classified as
`other`, so a plugin mixing a matcherless hook with a `kind: "shell"` guard
dropped its native matcher and the guard never saw Monitor commands. On 2.1.238
with the lane's traffic settings Monitor was not advertised (the CHANGELOG
adds it there in 2.1.310), so the Monitor table is 2.1.337 only.

### 4. `mcp_server`

On 2.1.337 PreToolUse, PostToolUse and PermissionRequest (`manual`, `-p`) for
`mcp__hooknostic_fixture__hooknostic_echo` carry
`"mcp_server": {"name": "hooknostic_fixture", "source": "dynamic"}`; a server
from `--mcp-config` reports `source: "dynamic"`, which the hooks reference does
not list. 2.1.238 sends no `mcp_server`, and, as above, no PermissionRequest in
`-p`.

### 5. A bare `updatedInput` in auto mode (doc-derived only)

**Superseded in part 2026-12-09.** Two paid live probes
(`.capture/claude-auto-mode-rewrite`) qualify the exemption below. Both ran
in interactive terminal sessions on a direct connection (2.1.337, Haiku 5.5,
project settings only). With `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` set, a
project-settings command hook's bare `updatedInput` on Bash was refused with
the documented text and never ran. With it unset, the same Bash rewrite ran,
and the hook's rewrite of an MCP tool call was refused. So the exemption did
not hold in every session the reference names. The probes confirmed the denial
itself and that a refused call does not run. The text below is kept as read
from the reference on 2026-12-08.

The loopback cannot observe this: auto mode's server-side review needs a
direct Anthropic API connection, and over the loopback 2.1.337 refused every
call that needed the check (table 2). What follows is read from the vendor
documentation, fetched 2026-12-08:
[hooks, "PreToolUse `updatedInput` in auto mode"](https://code.claude.com/docs/en/hooks#pretooluse-updatedinput-in-auto-mode),
[permission modes, "Server-side classifier review"](https://code.claude.com/docs/en/permission-modes#server-side-classifier-review)
and [errors, `a hook changed this call's input after auto mode reviewed it`](https://code.claude.com/docs/en/errors#hook-changed-input-after-review).

- When a PreToolUse hook returns `updatedInput` with no `permissionDecision` in
  auto mode, Claude Code can deny the changed call, because the server
  reviewed the input Claude wrote. The adapter emits exactly that: a rewrite
  carries no `permissionDecision`.
- The denial is not a judgment that the call is unsafe. Claude can issue the
  changed call again for review; if it repeats the changed input exactly, the
  hook still runs and can deny or ask, but any `updatedInput` it returns is
  dropped, "so what runs is what the server reviewed". Nothing unreviewed runs.
- **The exemption**: "In the sessions that show this text" (interactive
  terminal and VS Code sessions on a direct connection to the Anthropic API),
  "a `command` hook in settings or a plugin's hooks file can change Bash,
  PowerShell, Monitor, Edit, Write, and NotebookEdit calls without this
  denial". Hooknostic generates command hooks in exactly those places.
- **Where the exemption ends**: "The denial can still appear, such as when any
  hook changed an earlier call in the same Claude response or a Bash command
  asks to run outside the sandbox." A later call in the same response can be
  denied with "another call in this response was changed after auto mode
  reviewed it, or could not be confirmed unchanged". The reference states no
  exemption for any other tool (MCP tools, Read, WebFetch, Agent, …), nor for
  any other kind of session the server reviews: `-p`, Agent SDK and desktop
  sessions on a direct connection, and from 2.1.278 gateway and cloud-provider
  sessions, which ask for review by default.
- Auto mode is the interactive default from 2.1.284 (2.1.283 on third-party
  providers or with telemetry off; CHANGELOG). The probes above force the
  prompting mode, so none of them exercised it.

## Consequences

- **`permission.request.context.add` is unsupported** (absent from the
  matrix, with the reason in a comment), and the permission-request scenario
  no longer lists it: no drive ever asserted it, and no adapter rates it now.
- **`permission.request.observe`'s rationale** names the headless modes it
  fires in and the 2.1.268 boundary. The pty drive stays, because the
  reference build 2.1.238 fires PermissionRequest only interactively; a
  headless drive could replace it once `referenceVersion` reaches 2.1.268.
- **`fixtures/claude/2.1/permission-request`** is now the captured 2.1.238
  interactive payload, and `permission.request.correlation.toolCallId` is no
  longer claimed.
- **Monitor is a shell tool**: `CLAUDE_TOOL_KINDS` and `CLAUDE_SHELL_SHAPES`
  gain `Monitor` (`commandKey: "command"`, no dialect: no probe established the
  interpreter a Monitor command runs in). The generated `kind: "shell"`
  matcher becomes `Bash|Monitor|PowerShell`, which makes Claude send Monitor's
  own input, where a rewrite applies and a deny holds. A WebSocket watch runs
  no command: the classifier makes it `other`, not shell, by its `ws`-only
  input (fixture `pre-tool-monitor-ws`), so a shell guard that refuses what it
  cannot read never meets it. Fixture: `pre-tool-monitor`. The Claude playback
  lane drives a deny and a rewrite of a Monitor command through the generated
  matcher on builds at or above this capture.
- **A hook that selects `Bash` by `nativeName`** keeps the matcher `Bash` (or
  the author's own name list), so it still sees a Monitor command as Claude's
  Bash-named copy: its deny holds, its rewrite is ignored. Naming Monitor
  beside it would hand that hook Monitor's own input, which its exact name no
  longer matches, so its deny would stop applying. Closing the rewrite gap
  without that loss needs a `Bash` selection to cover Monitor calls, a change
  to what a name match means; that is proposed, not made.
- **`tool.before.input.replace` stays `exact`, with the auto-mode caveat in
  its rationale.** The rewrite is never silently dropped while the original
  runs: outside the exemption the call is denied or re-reviewed. Whether to
  emit a `permissionDecision` beside `updatedInput` is an open owner decision.
  *Superseded 2026-12-08:* by owner decision the capability is `approximate`,
  still a bare `updatedInput`; from 2026-12-09 its rationale also carries the
  live probes: a refused MCP rewrite, and a Bash rewrite refused with
  `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` set and run with it unset.
- **`mcp_server` stays raw**: fixtures `pre-tool-mcp` and
  `permission-request-mcp` carry it; the decoder is unchanged and `tool.mcp`
  is still read from the name.

## Not established

- The exact build where `-p` started firing PermissionRequest (CHANGELOG:
  2.1.268), and where Bash-matcher hooks started running for Monitor
  (CHANGELOG: 2.1.314).
- Which shell a Monitor command runs in, on any platform.
- Auto mode's behaviour with a real server-side check. The loopback cannot
  carry it, so a bare `updatedInput` in auto mode is documented from the hooks
  reference only (see the `tool.before.input.replace` rationale).
  *Superseded in part 2026-12-09:* `.capture/claude-auto-mode-rewrite` observed
  it on the real API, once with `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` set and once
  with it unset.
- What a WebSocket watch does with a hook's answer; macOS and Linux.

## Runner changes after these observations (2026-12)

The runner's source changed after the observations committed here were
recorded, and they were not captured again. `monitor.mjs`, `permission-headless.mjs` and `permission-context-pty.mjs`
now read `--scratch <dir>` and refuse an unknown argument before they start
Claude (`args.mjs`). What a case does is unchanged.
