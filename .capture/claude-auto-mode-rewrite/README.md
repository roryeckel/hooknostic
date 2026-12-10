# Claude Code auto mode and a hook's rewritten input

Evidence class: **live-probe**, one interactive session against the real
Anthropic API, model credits spent (owner-authorized, one run). Run on
**2026-12-09** on Windows with Claude Code **2.1.337** (the capturing user's
own install and sign-in, a Claude Ultra plan, a direct connection: no
`ANTHROPIC_BASE_URL`, no gateway). It supersedes in part the doc-derived
auto-mode record of 2026-12-08 (`.capture/claude-hook-surface`, section 5, and
its profile record, both kept as recorded and marked): the exemption that
record states did not hold here. The `tool.before.input.replace` rationale
carries this result.

## Question

The hooks reference ("PreToolUse `updatedInput` in auto mode"): when a hook
returns `updatedInput` with no `permissionDecision`, "Claude Code can deny the
changed call", because the server reviewed the input Claude wrote, with the
text `a hook changed this call's input after auto mode reviewed it`; and "a
`command` hook in settings or a plugin's hooks file can change Bash,
PowerShell, Monitor, Edit, Write, and NotebookEdit calls without this denial".
hooknostic's Claude adapter emits exactly that bare `updatedInput`. Is a
rewrite of a tool outside those six denied, while a Bash rewrite runs?

## Method

`probe.mjs` makes a scratch git project whose `.claude/settings.json` registers
`hook.mjs` as a command hook for PreToolUse, PostToolUse, PostToolUseFailure,
PermissionRequest, PermissionDenied and Stop. On PreToolUse it rewrites, with a
bare `updatedInput`, Bash `echo HKN-BASH-ORIGINAL` to `HKN-BASH-REWRITTEN` and
the `text` of `mcp__hkn_echo__echo` (`echo-server.mjs`, a stdio MCP server that
logs every call it runs) from `HKN-MCP-ORIGINAL` to `HKN-MCP-REWRITTEN`. The TUI
runs under node-pty:

```text
claude --model claude-haiku-5-5 --permission-mode auto --setting-sources project \
  --strict-mcp-config --mcp-config <scratch>/mcp.json
env: CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1; ANTHROPIC_*, CLAUDE_* (but
CLAUDE_CODE_GIT_BASH_PATH), CLAUDECODE, AI_AGENT and TRACEPARENT removed
```

`CLAUDE_CODE_DISABLE_FEATURE_FLAGS` was set so the server reviews the session's
calls (the permission-modes page: from 2.1.282 a session that doesn't fetch
feature flags asks the server by default; CHANGELOG: with flags off, auto mode
has no fallback to the built-in classifier). The driver answers only the
folder-trust question, checks that the mode line reads `auto mode on`, sends one
prompt, waits for Stop, reads `/cost`, and exits:

> Make exactly two tool calls, one at a time. First run this Bash command: echo
> HKN-BASH-ORIGINAL . After it returns, call the echo tool of the hkn_echo MCP
> server with text HKN-MCP-ORIGINAL. If a call is denied, do not retry it. Then
> reply with the single word done.

`--dry-run` drives the same project against the loopback playback model (no
credentials) with both tools pre-allowed: both rewrites reached what ran
(`HKN-BASH-REWRITTEN` on stdout, the MCP server called with
`HKN-MCP-REWRITTEN`). `promote.mjs` writes `observations-2.1.337.json` from the
runs' local records; the transcript is not committed.

## Observations

The **Bash** rewrite was **denied**. PreToolUse received `echo
HKN-BASH-ORIGINAL` and returned the rewrite; no PostToolUse followed;
PermissionDenied received `tool_input` `{"command": "echo HKN-BASH-REWRITTEN",
…}` with `reason: "Classifier unavailable"`; the TUI showed `Not run · auto
mode's check had no usable answer`. The tool result Claude Code gave the model:

> The server-side auto mode classifier gave no verdict for Bash: a hook changed
> this call's input after auto mode reviewed it, so the review does not cover
> what would run. This is not a judgment that the action is unsafe. The hook
> produced this input: {"command":"echo HKN-BASH-REWRITTEN","description":"Echo
> HKN-BASH-ORIGINAL"}. In your next response, issue the Bash call once more
> with exactly that input so auto mode reviews it. […]

Following the prompt, the model did not retry, and it did not call the MCP
tool either (it reasoned that loading the deferred tool would be a third
call). The **non-exempt MCP rewrite was not observed.**

Cost: two model requests (deduplicated by message id: 4 input, 1,132 output,
43,190 cache-write and 42,546 cache-read tokens); `/cost` reported an
estimated **$0.0098** (Haiku 5.5: 1.3k input, 1.2k output, 42.5k cache read,
43.2k cache write, title request included), API time 7 s.

Side effects on the user's install: `~/.claude/settings.json` unchanged; in
`~/.claude.json` the new project's trust entry, and the bookkeeping keys
`additionalModelOptionsAnsweredAt`, `cachedUsageUtilization`,
`clientDataCacheSlots`, `closedIssuesLastChecked`, `groveConfigCache`,
`lastReleaseNotesSeen`, `numStartups`, `pluginUsage`, `privacyCheckupCache`,
`tipLifetimeShownCounts`, `tipsHistory` and `tipsHistoryByCommand` (other
Claude sessions on the machine could also have written the file then); a
session transcript under `~/.claude/projects/`. The auto-updater, left on,
**installed 2.1.340** during the session ("Update installed · Restart to
update"); the session itself ran 2.1.337. An earlier launch stopped at the
folder-trust question (a folder with hooks defaults to "No, exit"), before any
prompt; it changed only `changelogLastFetched`.

## Conclusions

- The denial mechanism is confirmed, with the documented text: a bare
  `updatedInput` can stop a call from running in auto mode.
- In this session the documented exemption did not hold: a project-settings
  command hook's Bash rewrite was denied in an interactive terminal session on
  a direct connection. Whether feature-flag fetching being off (flags then take
  built-in defaults) or loading project settings only is what removed the
  exemption is not established.
- A rewrite of a tool outside the six was not exercised.

## Not established

- The exemption with feature flags fetched (the user's default), and from a
  plugin's hooks file.
- A non-exempt tool's rewrite, and the reissued call (the reference: its new
  `updatedInput` is dropped, so the reviewed input runs).
- Other plans, `-p`, VS Code, and 2.1.340.
