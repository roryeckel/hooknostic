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
as recorded and marked). On 2.1.337, run 1 refused a project-settings command
hook's Bash rewrite. Run 2 ran the same Bash rewrite and refused the hook's
MCP rewrite. So the exemption that record states did not hold in every session
it names. The `tool.before.input.replace` rationale carries this result.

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

The two paid runs were made with the runner as it was on 2026-12-09, described
here. It has changed since (see [The runner now](#the-runner-now)), and
neither run was repeated with it: the committed observations came from the
runner as it was then.

`probe.mjs` makes a scratch git project whose `.claude/settings.json` registers
`hook.mjs` as a command hook for PreToolUse, PostToolUse, PostToolUseFailure,
PermissionRequest, PermissionDenied and Stop. On PreToolUse it rewrites, with a
bare `updatedInput`, Bash `echo HKN-BASH-ORIGINAL` to `HKN-BASH-REWRITTEN` and
the `text` of `mcp__hkn_echo__echo` (`echo-server.mjs`, a stdio MCP server that
logs every call it runs) from `HKN-MCP-ORIGINAL` to `HKN-MCP-REWRITTEN`. Then,
for both runs, the runner ran the TUI under node-pty in its own process:

```text
claude --model claude-haiku-5-5 --permission-mode auto --setting-sources project \
  --strict-mcp-config --mcp-config <scratch>/mcp.json
env: ANTHROPIC_*, CLAUDE_* (but CLAUDE_CODE_GIT_BASH_PATH), CLAUDECODE, AI_AGENT
and TRACEPARENT removed; everything else inherited
run 1 (--paid):            plus CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1
run 2 (--paid --flags-on): nothing added, so fetching is enabled
```

Both runs used the capturing user's own home and config: the stored login,
`~/.claude.json` with the flag cache earlier sessions had saved, and
`~/.claude/`. The auto-updater was left on. Run 1 ran the `claude.exe` on
PATH, which was 2.1.337 then. Run 2 ran the same build from the native
installer's version store
(`HOOKNOSTIC_CLAUDE_BIN=~/.local/share/claude/versions/2.1.337`), because the
auto-updater had replaced the PATH copy with 2.1.340 during run 1.
Each run's side effects on the real home are listed under its observations.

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

The driver answered only the folder-trust question, checked that the mode line
read `auto mode on`, sent one prompt, waited for Stop, read `/cost`, and
exited:

> Make exactly two tool calls, one at a time. First run this Bash command: echo
> HKN-BASH-ORIGINAL . After it returns, call the echo tool of the hkn_echo MCP
> server with text HKN-MCP-ORIGINAL. If a call is denied, do not retry it. Then
> reply with the single word done.

`--dry-run` drove the same project against the loopback playback model (no
credentials) with both tools pre-allowed: both rewrites reached what ran
(`HKN-BASH-REWRITTEN` on stdout, the MCP server called with
`HKN-MCP-REWRITTEN`). Before run 2, the same build over the loopback, with an
isolated config, showed the `/status` row (`Auto mode server: Enabled`) at the
probe's 110×34 terminal, with no model request.

`promote.mjs` merges each run's local records into
`observations-2.1.337.json`; the transcripts are not committed. It reads
everything, screens included, from the run's own scratch directory. The
redacted copy under `captured/<version>/<mode>/`, which the runner then kept,
was shared by every run of a mode, so reading screens there could pair one
run's transcript with another run's `/cost`. Run 2 predates that change: its
screens existed only in the shared copy. Before relying on them, the shared
copy was checked against the run. It is the only `paid-flags-on` run
directory. The shared `summary.json` equals the run directory's raw summary
after redaction, with the same tool-use ids. The same process wrote the
summary and screens within a millisecond. So the screens were copied into the
run directory and run 2 was promoted again with the new script. The committed
record came out byte-identical, so the original pairing was right.

## The runner now

After the two runs the runner was brought to the conventions every capture
runner follows (`.capture/README.md`). None of this has been exercised by a
paid run, and no run was made to test it. It is checked by
`scripts/claude-auto-mode-probe.test.mjs` and, for the shared pty host's
private environment, `scripts/pty-process.test.mjs`. Neither starts a harness.

**Starting it.** `preflight.mjs` decides everything before anything else
loads, a folder is created or a process starts:

```text
probe.mjs [--scratch <dir>] --dry-run --claude <absolute path> --claude-version <x.y.z>
HKN_CLAUDE_OAUTH_TOKEN=<token> probe.mjs [--scratch <dir>] --paid --spend-model-credits \
  [--flags-on] --claude <absolute path> --claude-version <x.y.z>
```

- `--scratch` and its operand are taken out first, so the operand is never
  read as an option. Any other unknown argument is refused.
- A paid run needs `--paid` and `--spend-model-credits` together.
- Either mode refuses under CI or a test runner, when any of these is present,
  even empty: `CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `TF_BUILD`,
  `VITEST`, `VITEST_WORKER_ID`, `VITEST_POOL_ID`, `JEST_WORKER_ID` or
  `NODE_TEST_CONTEXT`. An empty value is still a deliberate setting, and none
  of these has a documented reason to read an empty one as unset.
- Either mode refuses inside an agent session, when any of these markers is
  present, even empty:
  - `CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_SESSION_ID` and
    `CLAUDE_PID`: Claude Code's child-process environment builder sets them
    on every child (`.capture/claude-permission-mode/README.md`, "Read from the
    installed binaries", 2.1.238 and 2.1.283; and the "Claude PTY environment"
    case in `packages/cli/test/harness-playback.test.ts`). The env-vars
    reference also documents `CLAUDECODE` and `CLAUDE_CODE_CHILD_SESSION`.
  - `CLAUDE_CODE_SESSION_ATTENDED` and `AI_AGENT`: the same builder, on 2.1.283
    and under some conditions (same README).
  - `CLAUDE_CODE_ENTRYPOINT`: set by an enclosing session's launcher, and kept
    when inherited (same README and test).
  - `OPENCODE` and `OPENCODE_PID`: carried by an OpenCode-hosted session's
    children (`packages/cli/test/harness-playback.test.ts`, the OpenCode serve
    lane).
  - Codex, Copilot and pi are not covered: nothing in this repository records
    a variable they set for their children.
- Either mode refuses unless stdin and stdout are both a terminal.
- For a paid run, the token must be 16 or more characters from
  `A-Za-z0-9._~+/=-`, so the hook and MCP server can redact it by digest
  (below).
- `--flags-on` refuses an inherited variable that turns flag fetching off:
  `DISABLE_TELEMETRY`, `DO_NOT_TRACK`, `DISABLE_GROWTHBOOK`,
  `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` or
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. They are read before any
  variable is removed, so the last two are refused rather than dropped.
- The scratch folder may not be in the checkout, where Claude Code would read
  the repository's `CLAUDE.md` and settings; nor in the real `~/.claude`; nor
  hold the real home. It is compared where it is on disk (links and short
  names resolved), by whole path segments, so a folder named `..name` is
  inside its parent.
- The binary is pinned: `--claude` names it by absolute path, and its
  `--version` must report `--claude-version`. If it does not, the run stops
  before its project exists.
- A paid run launches only a file whose header matches a recognised
  signature for the runner's platform's native executable format, and
  preflight refuses any other file before any folder or child. A wrapper or
  script would hand the token to another program before Claude Code.
  On Windows the pty host runs a `.cmd` or `.bat` through `cmd.exe`. On POSIX
  the kernel runs a `#!` script's interpreter, and node-pty's `execvp` hands an
  executable file the kernel cannot run to `/bin/sh`. So the header is
  checked positively, against the platform's recognised signatures. A match
  says what the first bytes are, not that the file is a valid executable of
  that format:
  - Windows: a PE image, meaning `MZ`, then `PE\0\0` at the offset the header
    gives. A `.cmd` or `.bat` is also refused by its extension.
  - Linux: ELF (`\x7fELF`).
  - macOS: a Mach-O magic number, thin or universal, in either byte order.
    A Java class file also starts with `CAFEBABE`, as universal Mach-O
    does, so it passes this check; it is not rejected specially. What macOS
    would then do when node-pty starts such a file is not established here.
  - Any other platform: refused.

  The pinned `~/.local/share/claude/versions/<version>` has no extension and
  is checked like any other file. To find the native binary, use
  `where.exe claude` (a `claude.exe`) or `command -v claude` (resolved through
  its links), or the pinned file under `~/.local/share/claude/versions`.
  Nothing here needs a wrapper for a paid run: run 2 launched the pinned
  file. The dry run holds no credential and still accepts a wrapper.
- The header check is not authentication. A native launcher stub (an npm or
  shim `.exe`, a small ELF or Mach-O wrapper) passes the header check, and passes
  the version check too if it reports the pinned version. The stub then
  receives the token before whatever it starts. The runner establishes only
  four things:
  - the file is the path the operator named;
  - the file's header matches a recognised signature for the platform's
    native executable format;
  - its `--version` reports the pinned version;
  - whether its SHA-256 changed during the session. The runner computes the
    hash before and after and records only whether the two match, not the
    hash itself.

  That the file is Claude Code is the operator's to know.

**What it takes from the real account.** A paid run's only login is an OAuth
token from `claude setup-token`, read from `HKN_CLAUDE_OAUTH_TOKEN`. The
env-vars reference documents `CLAUDE_CODE_OAUTH_TOKEN` as an alternative to
`/login` that takes precedence over stored credentials. Nothing else comes from
the real account. The session's `HOME`, `USERPROFILE`, `APPDATA`,
`LOCALAPPDATA`, temp folder and `CLAUDE_CONFIG_DIR` are scratch folders, and
its project is a scratch folder too. Its config starts as
`{ "hasCompletedOnboarding": true }`, with no flag cache.

**Who can hold the token.** These, and no claim is made beyond them:

- **The runner process**, in memory: it reads `HKN_CLAUDE_OAUTH_TOKEN`. Before
  it starts any child, preflight refuses a run whose environment holds the
  token's value under any other name, or holds the token in a variable's
  name. Names are compared as a child reads them: any spelling of
  `HKN_CLAUDE_OAUTH_TOKEN` is that variable on Windows, and only that exact
  spelling is on POSIX. The refusal names the variables with the token
  redacted from them. So `--version`, `git init` and the pty host start from
  an environment without it.
- **The pty host process**, in memory, never in its environment or on its
  command line. The runner sends `CLAUDE_CODE_OAUTH_TOKEN` over the host's IPC
  channel once, when the host asks (`startPtyHost`'s `privateEnv`). The
  client in the runner then drops its copy, as it does when the host
  disconnects, exits or fails without asking; the runner itself keeps the token
  for the whole run, to redact by it. The IPC message is plaintext: a memory
  dump of the runner or the host can hold the token, and the host can hold
  it until it exits. The host outlives the runner on Windows too, where it is
  started detached (`docs/testing.md`, "The shared PTY host"): after killing
  the terminal it ends on a 6 s cleanup timer, which is not a deadline on how
  long the token stays in its memory, since a wedged host can live longer.
  A runner that dies before answering the host's request never sends the
  token, and the host then starts nothing and ends. A runner that sends the
  token and then dies can be outrun: the host may start Claude Code with it
  before it sees the runner go, and kills it when it does. A runner that
  stays connected but never answers is refused after 10 s, with nothing
  started.
- **node-pty's spawn path**, which differs by platform. These hold for a file
  the kernel runs directly, which is what a paid run's header check (above)
  is meant to admit but does not prove; "Claude Code" below means that file,
  whatever it is. In node-pty 1.1.0's
  source (`src/win/conpty.cc`, `src/unix/pty.cc`, `src/unix/spawn-helper.cc`):
  - Windows: the host builds the environment block and calls `CreateProcessW`
    for Claude Code itself; no helper process receives the block. This
    repository's tests run there and show the host's own environment, its
    threads, and node-pty's console-list agent never hold the value
    (`scripts/pty-process.test.mjs`). The console host that ConPTY starts was
    not examined.
  - Linux: the host calls `forkpty`, and the forked child, a copy of the host,
    sets the environment and execs Claude Code. Established from the source
    only; not run on Linux here.
  - macOS: the host starts node-pty's native `spawn-helper` with the whole
    environment, token included, and `spawn-helper` execs Claude Code. While
    it runs, `spawn-helper` holds the token in its environment. Established
    from the source only; not run on macOS here.
- **Claude Code**, in its environment. More exactly: the file `--claude`
  names. The runner checks that its header matches a recognised
  signature for the platform's native executable format and that it reports
  the pinned version, and records whether its hash changed, but cannot
  authenticate it. If that file is a native launcher
  stub, the stub holds the token, and so does whatever it starts.
- **Whatever Claude Code starts**, the hooks and the MCP server included: they
  get whatever environment Claude Code passes them, which may include the
  token.

`NODE_DEBUG=child_process` prints the environment of every spawn made through
Node's `child_process`. That covers the runner's children and the pty host,
none of which gets the token. node-pty's spawn of Claude Code does not go
through `child_process`.

**What is redacted, and what is not.** Every record the runner owns is
redacted at its first write:

- The runner's own files (`summary.raw.json`, `screen-*.txt`, its copy of the
  transcript) and console summary: it holds the token and replaces it exactly.
  A screen is read as logical lines, with the rows the terminal soft-wrapped
  joined, before it is redacted (`screen-capture.mjs`). So a token wider than
  the terminal is replaced whole, and the program's own newlines stay.
- The hook's records (`captured/<event>.jsonl`) and the MCP server's log
  (`echo-calls.jsonl`). Neither is handed the token. Each gets its SHA-256
  digest and length as arguments, written into the scratch project's
  `.claude/settings.json` and `mcp.json`, and replaces any run of token
  characters whose window of that length hashes to the digest
  (`redact-secret.mjs`). Neither reads a credential from its environment.
- The committed entry: the run records the token's digest and length in its
  summary (never the token), and promotion (`promote-run.mjs`) redacts the
  run's entry by them once more before it reaches
  `observations-<version>.json`.

Redaction finds the token's exact characters, in one run: whole, or split
only at a soft wrap the screen capture joined. A value that was encoded
(JSON-escaped, base64, URL-encoded), truncated, split by the program's own
newline, or otherwise transformed is outside this guarantee.

Claude Code's own files are not the runner's and are not redacted: its
transcript under `<run>/claude-config/projects/`, and its state in
`<run>/claude-config/.claude.json` and the rest of that folder. A tool's
output can put the token there, for instance a command that prints its
environment. Treat the scratch folder as holding a credential until it is
deleted.

**What it reads and writes in the real home.** Nothing, by design. As a check,
it lists the real `~/.claude` top level, `~/.claude.json`, the native
launcher in `~/.local/bin` and each installed version in
`~/.local/share/claude/versions` (path, size, modification time) before and
after the session, and records what changed, writer unknown (another Claude
Code session on the host may have written it). It also records whether the
pinned binary's hash changed.

**Children.** `--version`, `git init`, the pty host and the dry run's session
start through, or are checked by, the launcher of
`.capture/claude-hook-outputs` (`launch.mjs`). Each gets a scratch working
folder and an environment without credentials, credential selectors,
`CLAUDE*` session variables, `GIT_*`, `XDG_*`, Node preloads and paths, or
proxies, with `NODE_V8_COVERAGE=""`, `GIT_CONFIG_NOSYSTEM=1` and
`DISABLE_AUTOUPDATER=1`, checked before it starts.

**The terminal.** The shared pty host (`scripts/pty-host.mjs`, through
`scripts/pty-process.mjs`, with its macOS spawn-helper check) opens it, in the
scratch project. Screen reading and the first-run walk come from
`.capture/claude-hook-outputs/pty.mjs`. The probe's own copies of those helpers
were removed.

**What a run records**, all in its own scratch folder:

- whether fetching was enabled;
- indirect evidence of a fetch: whether the session's own config gained a flag
  cache during the session (that config is never shared, but this is still not
  a confirmed fetch);
- the `/status` row before the prompt and after the turn;
- the models `/cost` bills;
- the real-home changes;
- everything the earlier runner recorded.

**How a future run would differ from the two committed runs**: the login is the
token, not the stored one; the config dir is fresh, with no flag cache;
auto-update is off; and the first-run walk answers the dialogs a fresh config
shows, where the earlier runner answered only folder trust. The env-vars
reference says a session without saved flags can lack a flag-gated feature
until its flags are fetched and saved. So a `--flags-on` run with a fresh
config is not a repeat of run 2.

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

Run 2's record is kept as it was made; it predates the checks in [The runner now](#the-runner-now). Its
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
- Run 1 (2.1.337, `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` set) was an interactive
  terminal session on a direct connection. It refused a project-settings
  command hook's Bash rewrite. So the documented exemption did not hold in
  every session it names.
- Run 2 (2.1.337, `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` unset, project settings
  only) ran the same Bash rewrite. It refused the hook's rewrite of an MCP
  tool, a tool outside the six, as the reference says.

## Not established

- What made run 1 and run 2 differ in the Bash result.
- Whether the exemption, or Claude Code's own classifier, let run 2's Bash
  rewrite through.
- The exemption from a plugin's hooks file, and for PowerShell, Monitor, Edit,
  Write and NotebookEdit. Bash is the only exempt tool tried.
- The reissued call (the reference: its new `updatedInput` is dropped, so the
  reviewed input runs). In both runs the model did not reissue.
- A session with `DISABLE_TELEMETRY`, `DO_NOT_TRACK` or
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set. The env-vars reference says
  each turns flag fetching off, as `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` does.
  None was run.
- Other plans, `-p`, VS Code, and builds other than 2.1.337.
