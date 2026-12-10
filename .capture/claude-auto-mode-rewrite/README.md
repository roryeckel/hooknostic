# Claude Code auto mode and a hook's rewritten input

Evidence class: **live-probe**, two interactive sessions against the real
Anthropic API, model credits spent (each owner-authorized, one run each). Both
ran on **2026-12-09** on Windows with Claude Code **2.1.337** (the capturing
user's own install and sign-in, a Claude Ultra plan, a direct connection: no
`ANTHROPIC_BASE_URL`, no gateway). The intended difference is one variable:
`CLAUDE_CODE_DISABLE_FEATURE_FLAGS` was set in the first run and unset in the
second. They were not otherwise identical; [Differences between the
runs](#differences-between-the-runs) lists what else differed.

Together they qualify the doc-derived auto-mode record of 2026-12-08
(`.capture/claude-hook-surface`, section 5, and its profile record, both kept
as recorded and marked). The exemption that record states did not hold in
every session it names. Project-only settings did not stop the Bash rewrite
from running in the second run. Two things are not established: whether the
exemption or Claude Code's own classifier let that rewrite through, and
whether feature-flag fetching made the difference (no flag fetch was
confirmed). The `tool.before.input.replace` rationale carries this result.

## Question

The hooks reference ("PreToolUse `updatedInput` in auto mode"): when a hook
returns `updatedInput` with no `permissionDecision`, "Claude Code can deny the
changed call", because the server reviewed the input Claude wrote, with the
text `a hook changed this call's input after auto mode reviewed it`; and "a
`command` hook in settings or a plugin's hooks file can change Bash,
PowerShell, Monitor, Edit, Write, and NotebookEdit calls without this denial".
hooknostic's Claude adapter emits exactly that bare `updatedInput`. Is a
rewrite of a tool outside those six denied, while a Bash rewrite runs?

After the first run refused the Bash rewrite: did feature-flag fetching being
off remove the exemption, or loading project settings only?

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
env: ANTHROPIC_*, CLAUDE_* (but CLAUDE_CODE_GIT_BASH_PATH), CLAUDECODE, AI_AGENT
and TRACEPARENT removed
run 1 (--paid):            plus CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1
run 2 (--paid --flags-on): nothing added, so fetching is enabled
```

Run 1 set `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` so the server reviews the
session's calls (the permission-modes page: from 2.1.282 a session that doesn't
fetch feature flags asks the server by default; CHANGELOG: with flags off, auto
mode has no fallback to the built-in classifier). Run 2 leaves fetching
enabled, the user's default. Without the server's review, the calls under test
would go to Claude Code's own classifier requests, billed on Sonnet 5 by
default. Run 2 therefore reads the `Auto mode server` row of `/status` before
the prompt, which sends no model request, and stops unless the row reads
`Enabled`. Only that one row is kept; the rest of that screen shows account
details.

That guard is necessary, not sufficient. `Enabled` also appears with fetching
off: run 1's conditions ask the server by default. So it says nothing about
fetching. Nor does it rule out billed client-side classifier requests. The
permission-modes page says Claude Code can fall back to its own classifier
requests when the server does not review, and the row reads `Disabled` only
once a session has fallen back.

After run 2 the probe gained four more checks in `--flags-on` mode, through
`flag-fetch.mjs`. None has been exercised by a run, since no run was
authorized after them:

- It refuses to start, before running any `claude` binary, if the inherited
  environment sets a variable that turns fetching off: `DISABLE_TELEMETRY`,
  `DO_NOT_TRACK`, `DISABLE_GROWTHBOOK`, `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` or
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. It reads the environment before
  `cleanEnv()` strips anything, so the last two are refused, not silently
  dropped. `scripts/claude-auto-mode-probe.test.mjs` drives that refusal with a
  stand-in `claude` that records whether it was started.
- It records `featureFlags`: whether fetching was enabled (the session's
  environment), and indirect evidence of a fetch. The indirect evidence is
  whether `~/.claude.json`'s `cachedFeatureFlagsAt` moved inside the session's
  window, plus a count of other Claude Code processes at its start and end.
  That cache is shared, and any Claude Code process can rewrite it, including
  one that starts and ends between the counts. So the probe never records a
  fetch by the session as confirmed: it has no evidence that could confirm one.
- After the turn it reads the `/status` row again, where `Disabled` would mean
  the session fell back during the turn.
- It lists the models `/cost` bills, where any model besides the session's
  would point to fallback classifier requests, if `/cost` counts them (not
  established).

The driver answers only the folder-trust question, checks that the mode line
reads `auto mode on`, sends one prompt, waits for Stop, reads `/cost`, and
exits:

> Make exactly two tool calls, one at a time. First run this Bash command: echo
> HKN-BASH-ORIGINAL . After it returns, call the echo tool of the hkn_echo MCP
> server with text HKN-MCP-ORIGINAL. If a call is denied, do not retry it. Then
> reply with the single word done.

Run 1 ran the `claude.exe` on PATH, which was 2.1.337 then. Run 2 ran the same
build from the native installer's version store
(`HOOKNOSTIC_CLAUDE_BIN=~/.local/share/claude/versions/2.1.337`), because the
auto-updater had replaced the PATH copy with 2.1.340 during run 1.

`--dry-run` drives the same project against the loopback playback model (no
credentials) with both tools pre-allowed: both rewrites reached what ran
(`HKN-BASH-REWRITTEN` on stdout, the MCP server called with
`HKN-MCP-REWRITTEN`). Before run 2, the same build over the loopback, with an
isolated config, showed the `/status` row (`Auto mode server: Enabled`) at the
probe's 110×34 terminal, with no model request.

`promote.mjs` merges each run's local records into
`observations-2.1.337.json`; the transcripts are not committed. It reads
everything, screens included, from the run's own scratch directory. The
redacted copy under `captured/<version>/<mode>/` is shared by every run of a
mode, so reading screens there could pair one run's transcript with another
run's `/cost`. Run 2 predates that change: its screens existed only in the
shared copy. Before relying on them, the shared copy was checked against the
run. It is the only `paid-flags-on` run directory. The shared `summary.json`
equals the run directory's raw summary after redaction, with the same tool-use
ids. The same process wrote the summary and screens within a millisecond. So
the screens were copied into the run directory and run 2 was promoted again
with the new script. The committed record came out byte-identical, so the
original pairing was right.

## Observations

### Run 1: `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` set (`paid`)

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
call). The non-exempt MCP rewrite was not reached.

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

### Run 2: `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` unset (`paid-flags-on`)

Before the prompt, `/status` read `Auto mode server: Enabled`. The
**Bash** rewrite **ran**: PreToolUse received `echo HKN-BASH-ORIGINAL` and
returned the rewrite; PostToolUse received `{"command": "echo
HKN-BASH-REWRITTEN", …}` with stdout `HKN-BASH-REWRITTEN`; the model's tool
result was `HKN-BASH-REWRITTEN`; the TUI showed `Allowed by auto mode`.

The model then loaded the deferred MCP tool (ToolSearch, `select:` query) and
called it. The **MCP** rewrite was **denied**: PermissionDenied received
`tool_input` `{"text": "HKN-MCP-REWRITTEN"}` with `reason: "Classifier
unavailable"`; the MCP server logged no call; the TUI showed `Not run · auto
mode's check had no usable answer`. The tool result carried the same text as
run 1's Bash denial, naming `mcp__hkn_echo__echo`:

> The server-side auto mode classifier gave no verdict for mcp__hkn_echo__echo:
> a hook changed this call's input after auto mode reviewed it, so the review
> does not cover what would run. […] The hook produced this input:
> {"text":"HKN-MCP-REWRITTEN"}. In your next response, issue the
> mcp__hkn_echo__echo call once more with exactly that input so auto mode
> reviews it. […]

Following the prompt, the model did not reissue the call. No PermissionRequest
or PostToolUseFailure fired.

Cost: four model requests (deduplicated by message id: 8 input, 1,333 output,
39,476 cache-write and 115,921 cache-read tokens); `/cost` reported an
estimated **$0.0105** (Haiku 5.5: 1.8k input, 1.4k output, 155.4k cache read,
40.1k cache write, title request included), API time 11 s. No other model
appeared in `/cost`; whether `/cost` counts classifier requests is not
established.

Side effects on the user's install: `~/.claude/settings.json` unchanged; in
`~/.claude.json` the new project's trust entry, the refreshed feature-flag
caches (`cachedFeatureFlags`, `cachedFeatureFlagsAt`,
`cachedGrowthBookFeatures`, `cachedGrowthBookFeaturesAt`,
`cachedExperimentData`, `cachedExperimentFeatures`), and the bookkeeping keys
`cachedUsageUtilization`, `numStartups`, `tipLifetimeShownCounts`,
`tipsHistory`, `tipsHistoryByCommand` and `trainingConsentSettledAt` (other
Claude sessions on the machine could also have written the file then); a
session transcript under `~/.claude/projects/`. The auto-updater, left on,
**installed 2.1.341** during the session: the PATH `claude.exe` became 2.1.341,
and the version store gained 2.1.341 and dropped 2.1.332. 2.1.337, the build
under test, stayed.

### What run 2 did and did not verify about its conditions

Run 2's record is kept as it was made; it predates the checks above. Its
`env.featureFlags` reads `fetched (CLAUDE_CODE_DISABLE_FEATURE_FLAGS unset)`.
Read that as fetching enabled, not as a confirmed fetch.

- **Fetching enabled: in part.** `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` and
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` were absent by construction, since
  `cleanEnv()` removes every `CLAUDE_*` variable. The run did not record the
  rest of its inherited environment. A separate check of the launching shell's
  environment, a few minutes before the run, found none of
  `DISABLE_TELEMETRY`, `DO_NOT_TRACK`, `DISABLE_GROWTHBOOK` and
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set. That check is not part of the
  run's record. User settings were not loaded (`--setting-sources project`),
  and the project settings held only hooks. After the run, no managed-settings
  file or Claude Code policy registry key was found on the machine.
- **A fetch: not confirmed, with indirect evidence only.**
  `cachedFeatureFlags`, `cachedFeatureFlagsAt`, `cachedGrowthBookFeatures` and
  `cachedGrowthBookFeaturesAt` changed between the probe's reads before and
  after the session. That shared cache is rewritten by any Claude Code process.
  None were counted during the run, and 27 were running when counted after it.
  So the update is indirect evidence that some process fetched flags in that
  window, not that this session did.
- **Server review: in part.** `/status` read `Enabled` before the prompt, which
  shows nothing about fetching. The MCP call's denial names "the server-side
  auto mode classifier", so the server reviewed that call. The Bash call's
  `Allowed by auto mode` does not say which check let it through. The run
  cannot tell the exemption apart from Claude Code's own classifier judging
  the rewritten call. `/status` was not read again after the turn. `/cost`
  listed only `claude-haiku-5-5`, and whether it counts classifier requests is
  not established.

### Differences between the runs

Besides `CLAUDE_CODE_DISABLE_FEATURE_FLAGS`, the runs differed in:

- **The reviewed input.** The model wrote a different Bash `description`:
  `Echo HKN-BASH-ORIGINAL` in run 1 and `Echo HKN-BASH-ORIGINAL marker` in run
  2. The hook rewrote only `command`.
- **The binary's path.** Run 1 used the PATH launcher and run 2 the
  version-store file of the same build.
- **The `/status` read.** Only run 2 read `/status` before the prompt.
- **Session state.** They were separate sessions at different times, so any
  server-side state could differ. Neither recorded which flag values the
  session evaluated.

## Conclusions

- The denial mechanism is confirmed, with the documented text: a bare
  `updatedInput` can stop a call from running in auto mode, and a refused call
  does not run.
- A rewrite of a tool outside the six (an MCP tool) was refused in run 2, as
  the reference says.
- The documented exemption did not hold in every session it names. Run 1 was
  an interactive terminal session on a direct connection, and it refused a
  project-settings command hook's Bash rewrite.
- Project-only settings did not stop the Bash rewrite from running: run 2
  loaded only project settings, and the rewrite ran there. That is consistent
  with the documented exemption, but Claude Code's own classifier may have let
  it through instead.
- Feature-flag fetching is consistent with the difference between the runs,
  but not established as its cause: no flag fetch was confirmed (see the two
  sections above). The reference
  states no such condition. Its exemption names the session type and the
  connection, and the env-vars reference's list of features that need
  feature-flag fetching does not include it. That list says
  `DISABLE_TELEMETRY`, `DO_NOT_TRACK` and
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` also turn fetching off.

## Not established

- What made the Bash result differ: feature-flag fetching, the different
  reviewed input, or session state.
- Whether the exemption, or Claude Code's own classifier, let run 2's Bash
  rewrite through.
- The exemption from a plugin's hooks file, and for PowerShell, Monitor, Edit,
  Write and NotebookEdit. Bash is the only exempt tool tried.
- The reissued call (the reference: its new `updatedInput` is dropped, so the
  reviewed input runs). In both runs the model did not reissue.
- Whether the other ways of turning fetching off matter as
  `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` may have, and whether the exemption
  depends on a value the flags deliver, which Anthropic could change without a
  release.
- Other plans, `-p`, VS Code, and builds other than 2.1.337.
