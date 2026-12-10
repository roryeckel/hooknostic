# Claude Code hook outputs: tool output, PreCompact instructions, SessionEnd budget

Evidence class: **live-probe** for behaviour (which value reached the next
model request, or what the harness did, observed by effect) and **captured**
for the hook payloads promoted to `fixtures/claude/2.1`. Run on
**2026-12-08** on Windows against Claude Code **2.1.337** and the **2.1.238**
reference build, each installed from npm into an isolated directory with
`--ignore-scripts` and its own `install.cjs` run explicitly. No model credits:
every probe runs against the repository's loopback playback model
(`packages/cli/test/harness-playback.ts`), so model responses and tool-call
argument values are scripted; hook payloads and the harness's behaviour are
not.

## Method

`common.mjs` is the plumbing the `.capture/claude-hook-surface` probes use,
extended. Each run gets a fresh git-initialized project and an isolated
`CLAUDE_CONFIG_DIR` seeded with the playback lane's constructed onboarding
state. Hooks are user-settings command hooks: `hook.mjs`, written per run,
tees each dispatch's stdin and answers from `answers.json` by a per-entry
label. An answer can name the one tool it applies to (`$onlyTool`), derive
`updatedToolOutput` from the received `tool_response` with one field replaced
(`$fromResponse`, a shape-correct replacement), or print plain stdout
(`$stdout`). The environment (`environment.mjs`) drops model credentials, an
enclosing Claude session's variables (except `CLAUDE_CODE_GIT_BASH_PATH`) and
`HKN_CAPTURE_DIR` through `scripts/environment-names.mjs`, every spelling on
Windows (`.capture/README.md`), and keeps the playback lane's traffic
settings. Each tee takes its record folder as an argument, so no tee reads
`HKN_CAPTURE_DIR`.

`--scratch <dir>` names the folder the runs go in (default:
`HKN_PROBE_SCRATCH`, else the OS temp folder), resolved to an absolute path.
Each case or variant gets its own new subdirectory there, holding its
project, config dir and tee records. The runners read their command lines
with `runnerArgs` (`environment.mjs`): `--scratch` and its folder are taken
first, so a folder named like a case does not select it, and any other
argument must name a case; an unknown option or case stops the run. With no
case named, every case runs. `HKN_PROBE_OUT` is where a probe writes its
summaries, which `promote.mjs` reads.

```powershell
pnpm run bundle
$env:HOOKNOSTIC_CLAUDE_BIN = "<scratch>\claude-2.1.337\node_modules\@anthropic-ai\claude-code\bin\claude.exe"
$env:HKN_PROBE_OUT = "<scratch>\out"        # default: .capture/claude-hook-outputs/captured (git-ignored)
node --experimental-strip-types .capture/claude-hook-outputs/tool-output.mjs --scratch <scratch>\runs
node --experimental-strip-types .capture/claude-hook-outputs/precompact.mjs --scratch <scratch>\runs
node --experimental-strip-types .capture/claude-hook-outputs/precompact-pty.mjs --scratch <scratch>\runs
node --experimental-strip-types .capture/claude-hook-outputs/session-end.mjs --scratch <scratch>\runs
node --experimental-strip-types .capture/claude-hook-outputs/promote.mjs [--fixtures]
```

The committed observations were captured before `environment.mjs` existed
(2026-12-10), so with the probe source as it was then: a filter that matched
names in exact case only and left `HKN_CAPTURE_DIR` in place, the loopback
settings spread over whatever spelling was inherited, `session-end.mjs`'s
cold-start runs given the whole inherited environment, and the scratch folder
from `HKN_PROBE_SCRATCH` alone. They were not re-run after the change.

**Isolation.** No harness is pointed at the real account home; that directs
where it writes, and does not take away its access ("Who can write the real
home", below). Every runner
starts every child through one launcher (`launch.mjs`, built by
`runnerLauncher` in `common.mjs`): binary discovery, `--version`, each
project's `git init`, CLI builds and syncs, `session-end.mjs`'s cold-start
runs of the generated runtime, and Claude Code, headless or under a pty. The
launcher gives them a fresh home inside the scratch folder (`isolatedHome`):
`HOME`, `USERPROFILE`, on Windows `HOMEDRIVE` and `HOMEPATH`, `APPDATA`,
`LOCALAPPDATA`, `TEMP`, `TMP`, `TMPDIR` and `CLAUDE_CONFIG_DIR` (each Claude Code
run then gets its own config dir, seeded by `prepareRun`). Before each launch
it checks the environment that child would get (`assertIsolatedEnvironment`):
a path outside the scratch folder stops the launch, and nothing starts. Paths
are compared where they are on disk, so a junction or symlink inside the
scratch folder that leads out of it counts as outside (`realLocation`). A test
holds each runner to starting children only through its launcher
(`scripts/claude-hook-outputs-environment.test.mjs`).

**What a child never gets.** Before it sets anything, the launcher removes,
in any spelling on Windows:

- credentials, what selects or locates them, and what routes requests
  (`withoutSecrets`, `SECRET_NAMES`, local here until it folds into the
  `withoutSecrets` a sibling branch adds to `scripts/environment-names.mjs`),
  each pattern ignoring case on every platform: every `ANTHROPIC_*` (Bedrock,
  Vertex and Foundry settings included), `OPENAI_*`, `OPENROUTER_*`,
  `HARNESS_LLM_*`; the clouds' families `AWS_*` (`AWS_PROFILE`,
  `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_ROLE_ARN`,
  `AWS_WEB_IDENTITY_TOKEN_FILE`, ...), `GOOGLE_*`, `GCLOUD_*`, `CLOUDSDK_*`,
  `CLOUD_ML_*`, `VERTEX_*` and `AZURE_*`; Claude Code's provider switches
  (`CLAUDE_CODE_USE_BEDROCK`, `_VERTEX`, `_FOUNDRY`,
  `CLAUDE_CODE_SKIP_*_AUTH`); proxies (`HTTP_PROXY`, `HTTPS_PROXY`,
  `FTP_PROXY`, `ALL_PROXY`, `NO_PROXY`, and the lowercase `http_proxy`,
  `https_proxy`, `ftp_proxy`, `all_proxy` and `no_proxy` POSIX tools read);
  telemetry exporters (`OTEL_*`); npm's settings (`npm_config_*`, which npm
  reads in any case and which locate token-holding config files or hold tokens);
  and any name ending `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `API_KEY`,
  `APIKEY`, `ACCESS_KEY`, `PRIVATE_KEY` or `CREDENTIAL(S)`;
- an enclosing Claude Code session's variables (`withoutClaudeSession`);
- every Git variable (above) and the XDG base folders. Git reads
  `$XDG_CONFIG_HOME/git/config`, `git/ignore` and `git/attributes`; with the
  variable removed it reads them under the scratch home's `.config`. A test
  puts a real `git/ignore` under an inherited `XDG_CONFIG_HOME` that would hide
  a file from `git status`, and the file still shows; with the variable passed
  through, it was hidden;
- Node's preloads and paths (`NODE_RUNTIME_NAMES`): `NODE_OPTIONS`,
  `NODE_PATH`, `NODE_EXTRA_CA_CERTS`, `NODE_REPL_EXTERNAL_MODULE`,
  `NODE_REPL_HISTORY`, `NODE_V8_COVERAGE`, `NODE_COMPILE_CACHE`,
  `NODE_REDIRECT_WARNINGS` and `NODE_ICU_DATA`. Every Node child, the pty host,
  CLI builds and the generated runtime's cold starts included, then starts
  without a preload. None was set on the capturing host, so neither
  `session-end.mjs`'s cold-start times nor Claude Code's start-up measured one.
  Coverage is then set off explicitly, `NODE_V8_COVERAGE` empty under that
  exact key (`NODE_CHILD_ENV`): Node's spawn copies the parent's value into a
  child's environment that lacks the key (`lib/child_process.js`,
  `copyProcessEnvToEnv`, the same in 22.22.2, 24.15.0, 24.23.0 and 26.0.0), and
  an empty value is the one that turns coverage off. A test runs a real child,
  directly and through the pty host, under a parent collecting coverage: it
  writes none. No other removed name is written back by spawn on these
  platforms; it adds to `NODE_OPTIONS` only under `--permission`, which these
  runners never use.

**Which runs had secret-named variables.** Every run made with a runner from
before commit `9a989b26` (2026-12-10) removed only the provider families,
`AWS_*`, `GOOGLE_APPLICATION_*` and `AZURE_OPENAI_*`, so the other
secret-named variables set on the capturing host reached Claude Code and its
hooks. That covers every observation committed here and every re-run on
2026-12-10 before that commit: section 2a's capture and the fresh-home re-runs
of `tool-output`, `precompact-pty` and `session-end`. The commit message of
`9a989b26` dates this "before 2026-12-10", which is wrong; this paragraph
corrects it. What was checked, on 2026-12-10: the values of the secret-named
variables then set on the capturing host appear in neither committed
observation file, nor in any other capture output these runners left on disk,
committed or git-ignored (`captured*/` and the scratch folders of that day's
runs). That cannot rule out values that were set during an earlier run and
have since changed.

Its check then refuses any of these in a child's environment, except the
settings a run makes itself: `ANTHROPIC_API_KEY` set to the placeholder key, an
`ANTHROPIC_BASE_URL` on 127.0.0.1, localhost or ::1, `GIT_CONFIG_NOSYSTEM=1`,
and `NODE_V8_COVERAGE` empty.
Every child also gets a working folder inside the scratch folder: the
caller's, checked, or the launcher's own `work` folder beside the home. None
runs in the runner's folder, the checkout: no Git call or other child of these
runners operates on it. The only Git command a runner starts is `git init` in
its scratch project, a new repository whose config is its own; the CLI's
build and sync run no Git (they read a project's `.git` files, in scratch).

**The TUI's pty.** node-pty does work of its own in the process that owns a
terminal: on Windows, killing a ConPTY terminal (node-pty 1.1.0,
`windowsPtyAgent.js`, `kill` then `_getConsoleProcessList`) forks
`conpty_console_list_agent.js` with no options, so it gets the owner's
environment and working folder, and node-pty reads the terminal's output in a
worker thread of the owner. So no runner opens a pty itself. The launcher's
`spawnPty` checks the environment and a working folder inside the scratch
folder, then starts a host process in them (`scripts/pty-host.mjs`, through
`startPtyHost` in `scripts/pty-process.mjs`, neither specific to Claude Code),
and the host owns the pty. `scripts/pty-process.test.mjs` records every Node
process that inherits the host's environment: the host, the terminal's
program and the console-list agent all ran in the chosen environment and
folder. Opened in the runner's own process instead, the agent ran in the
runner's folder and environment (checked once by hand, 2026-12-10).

On macOS the host cannot open a terminal with the repository's install:
node-pty 1.1.0 ships its macOS `spawn-helper` without the execute bit, and
node-pty reports only `posix_spawnp failed.`. The host checks the helper first
(`scripts/pty-helper.mjs`, the same check as the pi runner's) and refuses with
the path, the mode and the `chmod +x` repair; a failure to spawn reports the
command, the working folder and, on macOS, the helper, whether each exists,
and their modes, never an environment value. The tests that open a real
terminal skip on macOS with that reason, and run on Windows and Linux. See
`docs/testing.md`, "node-pty on macOS".

The host ends with its terminal, however the session ends: after the
terminal's program exits by itself (it reports the exit, closes the channel
and exits, so a runner that never kills, as `session-end.mjs` after `/exit`,
is not held), after a kill (once node-pty's cleanup can have finished, at most
6 s), when its caller disconnects or dies first (it kills the terminal), and
when the program cannot start. The same test file covers each ending with a
real terminal and finds no host and no terminal program left. Before
2026-12-10's fix, a host whose program exited by itself stayed alive until its
caller ended.

**Git.** `git init` reads no config outside the scratch folder:

- Its global config is looked up in the scratch home (`<home>/.gitconfig`,
  `<home>/.config/git/config`), where none exists. The launcher removes the
  inherited XDG base folders (`REDIRECT_NAMES`) so that lookup cannot be sent
  elsewhere.
- The launcher removes every inherited Git variable (`GIT_DIR`,
  `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_GLOBAL`,
  `GIT_ASKPASS` and the rest of the `GIT_*` family, in any spelling on Windows)
  and sets only `GIT_CONFIG_NOSYSTEM=1`, so the installation's system-level
  config (on Windows, `etc/gitconfig` under the Git for Windows folder) is not
  read either. Its check refuses any other Git variable a child would get.
- A test runs a real `git init` this way, with an inherited `GIT_DIR` and
  `GIT_CONFIG_SYSTEM` pointing outside, and finds the repository in the scratch
  project and no config origin but its own `.git/config`.

Claude Code inherits the same, so the Git it runs in a scratch project (its
own status checks, or a Git command in Bash) reads no system config either:
from 2026-12-10, for example, Git for Windows' system `core.autocrlf` no
longer applies there. No case here depends on Git's behaviour.
`--initial-branch=master` only fixes the branch name. The projects
Claude Code saw keep that name: every run so far was on a host whose global
and system `init.defaultBranch` were both `master`.

**Which runs used which runner version.**

- Before 2026-12-10, every runner gave all its children the real home.
  `tool-output`, `precompact-pty`, `session-end` and the earlier `precompact`
  observations ran that way.
- `precompact.mjs`'s section 2a cases (2026-12-10) ran its `--version`, CLI
  build and Claude Code under a scratch home (`HOME`, `USERPROFILE`, `APPDATA`,
  `LOCALAPPDATA`, `TEMP`, `TMP`, and a per-run `CLAUDE_CONFIG_DIR`). Its `git
  init` (and discovery, which a pinned `HOOKNOSTIC_CLAUDE_BIN` skips) still ran
  in the inherited environment, and `TMPDIR`, `HOMEDRIVE` and `HOMEPATH` were
  the real ones.
- From 2026-12-10, all four runners run every child through the launcher as
  described above. Until the pty host, the two pty runners opened the pty in
  their own process, so node-pty's console-list agent and output thread ran
  with the runner's environment and folder. The first fresh-home re-runs of
  `precompact-pty` and `session-end` below used that version; `precompact-pty`
  `stdout-text` was then re-run with the pty host (below).
- **Re-run with fresh homes, 2026-12-10**, on 2.1.337 over the loopback model,
  one case per runner that had used the real home, under the launcher (before
  `REDIRECT_NAMES` was added; none of those variables was set on the host): the
  real `~/.claude` and `~/.claude.json` did not change at all during them,
  and Claude Code wrote its MCP log into the scratch home's `LOCALAPPDATA`. No
  case needed first-run state beyond the config dir `prepareRun` already
  seeds. Each matched its committed observation, which is kept:
  - `tool-output` `bash-shape`: the shaped replacement reached the model and
    the original did not, exit 0, as committed.
  - `precompact-pty` `stdout-text`: the same PreCompact payload keys, PostCompact
    fired once, and two compaction requests (15 tools, 8 messages) carried the
    hook's stdout under `Additional Instructions:` at `user#7`, as committed.
    Re-run again later on 2026-12-10 with the pty host, the Git, Node and
    credential filtering and the checked working folders: the same result, and
    no pty host left running. The only change in the real `~/.claude` during it
    was to a transcript that carries another session's id; no writer was
    identified.
  - `session-end` `package-exit-0`: the same generated entry (timeout 20); in
    all three `/exit` runs the hook started and finished (reason
    `prompt_input_exit`). Its times differ within run-to-run variation: finished
    36, 59 and 38 ms after its process started (committed 31 to 32), sessions
    ending in 1,222 to 1,286 ms (committed 1,225 to 1,297), cold starts 58 to 69
    ms (committed 67 to 74). The table in section 3 keeps the committed times.
    Re-run again later on 2026-12-10 with the pty host ending by itself after
    `/exit` (and the filtering above): the same entry and the same result in all
    three runs (finished 35, 53 and 40 ms after the hook's process started), the
    runner ending on its own after 37 s with no pty host left. The real
    `~/.claude.json` was written during it, by a writer not identified ("Who can
    write the real home", above).

`promote.mjs` merges into the committed `observations-<version>.json`,
replacing only the entries it has fresh output for. It reads, merges and
writes each file under that file's lock (`record.mjs`, with the build lock of
`scripts/dist-output.mjs`, in the git-ignored `captured-locks/`), so two
promotions of one version run one after the other. It replaces the file
whole, through a temporary file renamed over it (`writeWhole`), so an
interrupted promotion leaves the previous file as it was.

`pty.mjs` holds the interactive plumbing `session-end.mjs` uses (the walk
`precompact-pty.mjs` carries inline).

### Who can write the real home

Scratch paths direct where Claude Code and its hooks write; they do not take
away the runner tree's access to the real home. Timestamps and absent session
ids cannot say who wrote a file there.

**An unattributed write.** During the 2026-12-10 re-run of `session-end`
`package-exit-0` (the pty host's natural-exit fix), the real `~/.claude.json`
and a new backup of it beside it, in `~/.claude/backups`, were written at
09:54:03Z, about when the runner finished. The evidence for another writer:
each of the run's three Claude Code sessions wrote its own `.claude.json` and
backup inside its scratch config folder; neither the real file nor its backup
mentions the run's scratch folder or session ids; and about 25 other Claude
Code processes, run against the real home, were on the host. That evidence
does not identify the writer.

The 09:54:03Z write remains unattributed. Other processes wrote there during
the Low-integrity attempt. `claude --version` had already run when junction
creation failed; no interactive session started. The top-level snapshots
neither prevent writes nor identify writers.

No later run can identify that writer: neither an elevated traced run nor a
change to the runner's SDK junction reaches back to 09:54:03Z, and the
observations in sections 1 to 3 do not depend on who it was.

**What a normal user can do here, assessed 2026-12-10.** The capturing shell
was not elevated (Medium integrity; `Administrators` deny-only), and was a
member of Performance Log Users.

- Kernel ETW file tracing (`Microsoft-Windows-Kernel-File` in a user-started
  session): refused, "Access is denied", even to Performance Log Users.
- Process Monitor and file-system auditing: both need administrator rights (a
  driver; the audit policy and SACLs). Not tried.
- A job object: restricts processes, not file access. A restricted token:
  would need deny-only SIDs and ACLs on the scratch folder. Not tried.
- Low integrity (`low-integrity.ps1`: the user's own token with its integrity
  lowered, through CreateProcessAsUser, no elevation). The mechanism held in a
  check: a Low process's write to an unlabelled (Medium) folder was refused,
  "Access is denied", and its write to a folder labelled Low succeeded. The
  real `~/.claude`, `~/.claude.json` and profile carry no label, so are
  Medium. But `session-end` `package-exit-0`, its whole tree started at Low
  in a scratch folder labelled Low, stopped in the runner's own setup after
  1 s: `claude --version` had already run, then creating the junction that
  links the workspace SDK into the plugin it builds was refused (EPERM), which
  succeeds at Medium, and no interactive session started. As ruled, the
  runner was not changed to make it pass. In that run's window the real
  `~/.claude` still changed (another Claude Code session's files appeared and
  went, and a `.claude.json` backup was written) while the run's tree, at Low,
  could not have written there: other processes wrote there. That does not
  attribute the 09:54:03Z write.

**A traced run, optional.** Attributing a future run's writes needs
elevation; it cannot attribute the 09:54:03Z write, and no observation here
waits on it. `trace-real-home.ps1` runs `session-end` `package-exit-0` under
kernel tracing, in phases (its header has the commands; start each with
`powershell -NoProfile`):

1. `Start`, elevated: checks `-Out` (below), creates it, and starts an ETW
   session with `Microsoft-Windows-Kernel-File` (names, creates and their
   completions, closes, writes, deletes, renames and links; the closes bring
   reads too, so the trace is large) and `Microsoft-Windows-Kernel-Process`
   (process starts and stops), into `trace.etl` in `-Out`.
2. `Run`, from a normal shell (it refuses an elevated one): the runner on
   2.1.337, with `--scratch <Out>\run\runs`; it records the runner's pid.
3. `Stop`, elevated.
4. `Export`, from a normal shell: the process and file events, oldest first,
   to `run\events.jsonl`, and a map from `\Device\HarddiskVolumeN` to drive
   letters to `run\volumes.json`.
5. `Read`, from a normal shell: `trace-read.mjs` replays the events in order.
   File objects and process ids are both reused, so it never names an event by
   the last path or process seen for it: it tracks each pid's current process
   (start to stop) and each file object's current file (a create confirmed by
   its completion, to its close), and resolves every create that can create or
   replace a file (opens for reading are left out), write, delete, rename and
   link against that state at its own moment. It writes `run\summary.json` with
   `treeOutsideScratch` (everything the tree changed outside its scratch
   folder), `realClaudeByTree` (the tree, in the real `~/.claude` or on
   `~/.claude.json` and its siblings) and `realClaudeByOthers` (any other
   process there, with its pid and image). Kept apart and attributed to no
   one: `unresolved` (a change whose process or file object was not known at
   that moment, such as an object opened before the trace began),
   `unconfirmedCreates` (a create with no completion) and `refusedCreates`.

**Where `-Out` may be.** `Start` runs elevated, so it refuses, before writing
anything: a path that is not absolute on a fixed local drive (`X:\...`), has a
`.` or `..` segment,
already exists, or whose parent does not; a junction, symlink or other reparse
point anywhere on it (each existing folder is looked up by name from the drive
root, so the location checked is the real one); a location inside the
repository, the temporary folder (where capture runners put their scratch by
default) or the real `~/.claude`; and a path under any folder that someone
other than Administrators, SYSTEM or TrustedInstaller owns or may delete,
re-permission or delete children of, since that folder could be swapped for a
junction after the checks (a user's own profile is refused; a new folder under
`C:\` passes). It creates `-Out` owned by Administrators, with inheritance off
and an explicit list: Administrators and SYSTEM full control, the current user
read and execute; and `-Out\run` the same, except the current user may modify
there, for the unelevated phases. Before making anything inside a folder it
checks the folder it got has that owner, no inherited entries, no reparse
point and nothing else in it. `Start` and `Stop` turn off PowerShell's module
autoloading (which would load modules from the user's own Documents folder),
use only .NET and `logman.exe` from the system directory, started in that
directory, and run nothing from `-Out`. `Export` and `Read` refuse an elevated
shell (`Export` compiles a type into the user's temporary folder).

The phases write their text files as UTF-8 without a byte-order mark, and the
analyzer drops one if present: Windows PowerShell 5.1's `-Encoding utf8`
writes one, and `JSON.parse` rejects it.

`-Out` holds file names from the whole host: read it there, and do not commit
it. Caveats: cached writes can reach the disk later from the system's lazy
writer (pid 4), so creates, renames and deletes, which run in the issuing
process, are the firmer attribution; the event fields are the providers'
manifest's, and the analyzer is tested on synthetic events
(`scripts/claude-hook-outputs-trace.test.mjs`); it has not read a real trace.

**Every run's own record.** Each Claude run lists the real `~/.claude` top
level and `~/.claude.json` (path, size, modification time) before and after,
and puts any change in its case's `summary.json` as `realHome`, each marked
"changed during the run, writer unknown". It is a record only: it prevents no
write and identifies no writer. Deeper files show only through their
top-level folder's time.

## 1. `updatedToolOutput`

**Question.** The hooks reference (PostToolUse decision control) documents
`hookSpecificOutput.updatedToolOutput` (CHANGELOG 2.1.121: all tools, before
that MCP only): it replaces the tool's output before Claude sees it, the value
"must match the tool's output shape", and otherwise "Claude can get what the
tool returned instead of your replacement". `updatedMCPToolOutput` is the
MCP-only predecessor. Which values reach the model, per tool?

**Method.** `tool-output.mjs` runs one headless `-p` session per case
(`--dangerously-skip-permissions`) whose scripted model calls one tool: Bash
printing `hkn-original-output`, the playback lane's stdio MCP fixture tool
(`hooknostic-mcp-tool-output`), or Read on a seeded file holding
`hkn-original-file`. A PostToolUse hook answers that tool only, with a
replacement carrying a per-run nonce. The next model request's tool_result
shows what the model was given. `*-original` cases answer nothing and record
the tool's own `tool_response`.

**Observations.** Identical on both builds except the one marked.

| Tool | Replacement | Model saw |
| --- | --- | --- |
| Bash | `{stdout, stderr: "", interrupted: false, isImage: false}` | replacement |
| Bash | its own `tool_response` with `stdout` changed | replacement |
| Bash | a bare string | **original** |
| Bash | `{stdout}` alone | **original** |
| Bash | `{text}` | **original** |
| Bash | `updatedMCPToolOutput` string | **original** |
| MCP tool | a string | replacement |
| MCP tool | `[{type: "text", text}]` | replacement, as a block |
| MCP tool | `updatedMCPToolOutput` string | replacement |
| MCP tool | an object `{text}` | 2.1.337: replacement, JSON-encoded; **2.1.238: the call failed**, and the model read `e.reduce is not a function …` as an error result |
| Read | its own `tool_response` with `file.content` changed | replacement (the line counts stay the original's) |
| Read | a bare string | **original** |

Added 2026-12-09 (`bash-shape-no-isimage`, `bash-shape-block`,
`mcp-string-block`, `mcp-block-no-text`):

| Tool | Answer | Model saw |
| --- | --- | --- |
| Bash | `{stdout, stderr: "", interrupted: false}`, no `isImage` | replacement |
| Bash | the four-field replacement **and** top-level `decision: "block"` with a `reason` | the replacement as the tool result, and the reason in the same request, after the hook's command line |
| MCP tool | a string replacement **and** `decision: "block"` with a `reason` | the same: replacement and reason together |
| Bash | `{stdout, stderr: ""}`, no `interrupted` (`bash-no-interrupted`, added later that day) | **original** |
| Bash | `{stdout, stderr: "", interrupted: false, noOutputExpected: "no"}` (`bash-bad-optional`, later still) | **original**: a wrong-typed optional field fails the whole object |
| Bash | `{stdout, stderr: "", interrupted: false, hknUnknownField: 1}` (`bash-unknown-field`) | replacement: a field the schema does not name is stripped |
| MCP tool | `[{type: "text"}]`, a text block without `text` | 2.1.337: the block as given, no text; **2.1.238: the call failed**, and the model read `undefined is not an object (evaluating 'r.text.length')` as an error result |

No rejection was reported anywhere: not on stderr, not in the stream-json
transcript. Bash's `tool_response` is `{stdout, stderr, interrupted, isImage,
noOutputExpected}`; the four-field form was enough. Read's is `{type: "text",
file: {filePath, content, numLines, startLine, totalLines}}`. The MCP tool's
is the server's content-block array.

**Consequences.**

- `tool.after.output.replace` is rated **`approximate`**: Claude replaces
  output only in each tool's own shape, a portable value is not that, and
  anything else falls back to the original without a word. The adapter
  (`packages/adapter-claude/src/output.ts`) lowers a portable `replaceOutput`:
  - an MCP tool gets a string or text blocks carrying their text as they are,
    and any other value JSON-encoded, the text the other adapters send and the
    one form that reaches the model on both builds (from 2026-12-09 an array
    of other blocks is encoded too: 2.1.238 failed the call on a text block
    without its text);
  - for a built-in tool an object passes through as the author's native shape,
    which Claude checks, except a Bash object Claude is known to ignore (from
    2026-12-09): both builds' Bash output schema (read from the binaries:
    `stdout` and `stderr` required strings, `interrupted` a required boolean,
    `isImage` an optional boolean, every other field optional) explains every
    Bash row above, so an object without those is refused before it applies,
    and cannot displace an earlier replacement Claude would take. An optional
    field of the wrong type fails the whole object too (`bash-bad-optional`),
    and the two builds name different optional fields, so the adapter passes
    only fields it checks against both: the three required ones and the
    optional booleans `isImage` and `noOutputExpected`. Any other field is
    refused, though these builds strip one they do not name
    (`bash-unknown-field`): a later build may name it with a type it fails;
  - a string lands where a captured shape says: for Bash an allowlisted
    result, `{stdout: <string>, stderr: "", interrupted: <the original's>,
    isImage: false}` (from 2026-12-09; it first spread the original response,
    which kept `structuredContent` and any `persistedOutputPath`, channels
    Claude's Bash renderers can use in place of `stdout`), so the model reads
    only the replacement; for a text Read, `file.content`;
  - a string for any other built-in tool, or a non-string non-object, is not
    sent. From 2026-12-09 the Claude target's effect validator refuses it
    before it applies (HN401 under `onHookError`), with the same encoding, so
    later handlers never see it as the output and it never displaces an
    earlier replacement that can be sent. With no deliverable replacement the
    original output reaches the model, and `onHookError: "block"` cannot make
    a redaction fail closed there: `tool.after` has no portable block.
- A replacement survives a later `blockContinuation` (from 2026-12-09):
  that effect's exit 2 carries no body, so it would have sent the model the
  original result. With a replacement recorded, the adapter answers in JSON
  instead, top-level `decision: "block"` and `reason` beside
  `updatedToolOutput`, the answer the `*-block` cases above saw deliver both.
- JSON-encoding objects for MCP tools sidesteps the one difference between
  the two captured builds. 2.1.121 made `updatedToolOutput` replace every
  tool's output, MCP tools' only before it (CHANGELOG). From 2026-12-09 to
  2026-12-10 the profile split there, with the cell absent below; the
  supported range now starts at 2.1.139, the first build that runs the
  adapter's exec-form hooks (`.capture/claude-exec-form`), so the whole range
  has the cell and the split, with its doc-derived 2.1.121 validation record,
  is gone. That record stays here as history, for a build below the supported
  range: "CHANGELOG 2.1.121: PostToolUse hooks can replace tool output for all
  tools via hookSpecificOutput.updatedToolOutput, previously MCP-only. Not
  run: the captures used 2.1.238 and 2.1.337." Nothing older than 2.1.238 was
  run.
- Fixtures `post-tool-mcp` and `post-tool-read` (captured 2.1.337), and
  constructed expected outputs `post-tool-replace-{bash,read,mcp}`.

## 2. PreCompact stdout

**Question.** The hooks reference (PreCompact output) says that when a
PreCompact hook exits 0 and doesn't block, "Claude Code uses its stdout as
instructions for the compaction summary", cut at 10,000 characters with a
marker (CHANGELOG 2.1.314), and that it discards a PreCompact `systemMessage`.
The adapter rated `context.compact.before.context.add` unsupported, for want
of a channel. Does plain stdout reach the summary, and does the JSON
`additionalContext` other events take?

**Method.** `precompact.mjs` builds a session from four headless `-p`
exchanges (resumed), then runs `-p "/compact"` (or `/compact <text>`) with
`--resume`, the way `.capture/claude-output/session-start.mjs` compacts.
`precompact-pty.mjs` does the same in the interactive TUI under node-pty, for
builds whose headless `/compact` refuses a short session. The PreCompact hook
answers per variant with a per-run nonce; the compaction requests the
loopback served show where it went.

**Observations.**

| Variant | 2.1.337 (headless and pty) | 2.1.238 (pty) |
| --- | --- | --- |
| plain stdout | in the compaction request, under `Additional Instructions:` | same |
| `hookSpecificOutput.additionalContext` | absent from every request | same |
| user `/compact <text>` and plain stdout | both, the user's text first | same |
| stdout that parses as JSON (`{"note": …}`) | used verbatim as instructions (headless) | not run |
| stdout `{"decision":"block","reason":…}`, bare or after whitespace (2026-12-09) | **compaction blocked**: "Compaction blocked by PreCompact hook", no compaction request, no PostCompact (headless) | **blocked**: no compaction request, no PostCompact |
| the adapter's encoding of that text as context, prefixed `Compaction instructions from hooks:` (2026-12-09) | compacted; the text under `Additional Instructions:`; PostCompact (headless) | same |
| stdout text, and other text on stderr, exit 0 (2026-12-09) | the stdout in the compaction request, none of the stderr (headless) | same |
| 12,058 characters of stdout | first 10,000 kept, then `[PreCompact hook [<command>] output cut: 12058 characters is over the 10000-character limit]`; the tail absent (headless) | not observed |

Headless `/compact` on 2.1.238 answered "Not enough messages to compact."
after four exchanges in every variant, hence the pty companion. PostCompact
fired after every compaction that ran. The cut marker carries the hook's full
command line into the compaction request (the record replaces it with
`<command>`).

**Consequences.**

- `context.compact.before.context.add` is rated **`exact`**: the adapter's
  apply step emits the joined context as plain stdout (`NativeHookResult.stdout`,
  written raw by the Claude shim) instead of a JSON body. A block still wins,
  with exit 2 and the reason on stderr.
- Stdout is not only text to Claude Code: opening with `{`, after any
  whitespace, it is read as a hook object. The `{"note": …}` variant, which
  reached the instructions verbatim, carried no control field. A hook's
  context that happens to be `{"decision":"block"}` would otherwise stop the
  compaction it meant to guide. The adapter prefixes context whose first
  non-whitespace character is `{` or `[` with a plain-text line, so its stdout
  never parses as a hook object; the encoded variant above is that output.
- The generated command answers once per event, so every portable hook's
  context shares one 10,000-character budget, below the portable 16,000.
  From 2026-12-09 the adapter cuts the joined stdout to 10,000 itself,
  counting the line breaks between hooks and any plain-text prefix, and
  writes one HN103 line to stderr per hook whose context did not fit; stderr
  stays out of the compaction request (the row above). The rating stays
  `exact`, with the clip reported rather than left to Claude's marker, which
  older builds lacked: before 2.1.314 large output could fail the compaction
  (CHANGELOG).

### 2a. Plain-stdout context under `onFailure: "block"`

Run on **2026-12-10**, on 2.1.337, headless, over the loopback model.

**Question.** Under `runtime.onHookError: "block"` the generator puts
`onFailure: "block"` on the PreCompact entry (`.capture/hook-on-failure`), and
Claude Code then blocks on a hook that prints output that "looks like a JSON
object but is not valid JSON". The adapter's context reply on this event is
plain stdout, not a JSON object. Does Claude Code take it as a success under
the switch, or as a failure that blocks the compaction?

**Method.** Two `precompact.mjs` cases. Each builds a one-hook plugin with the
CLI (`hooknostic build`, package delivery, `runtime: { onHookError: "block" }`,
the SDK linked from this workspace) and loads it with `--plugin-dir`, then
compacts as above; the tee records PostCompact only. The runner refuses an
entry without `onFailure: "block"`. `--version`, the CLI build, and Claude
Code with its hooks ran with `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`,
`TEMP` and `TMP` inside the scratch folder (asserted before Claude Code
started), `CLAUDE_CONFIG_DIR` per run, and no credentials. Each project's `git
init` still ran in the inherited environment then (the note above).

- `generated-block-context`: the portable hook returns
  `addContext("HKN-PRECOMPACT-<nonce>")` from `context.compact.before`.
- `generated-block-exit1`, the control: the same build with its
  `runtime/hooknostic.mjs` replaced by `process.exit(1);`, as the playback lane
  breaks a runtime path.

The generated entry, as built and read from `hooks/hooks.json`, in both cases:

```json
{"hooks":[{"type":"command","command":"node","args":["${CLAUDE_PLUGIN_ROOT}/runtime/hooknostic.mjs"],"timeout":10,"onFailure":"block"}]}
```

**Observations** (`observations-2.1.337.json`, `probes.precompact`):

| Case | Compaction | Compaction request | PostCompact | What Claude Code reported |
| --- | --- | --- | --- | --- |
| `generated-block-context` | ran: `compact_result: "success"`, then a `compact_boundary` | the marker under `Additional Instructions:`, in both compaction requests the loopback served | fired | `PreCompact [node ${CLAUDE_PLUGIN_ROOT}/runtime/hooknostic.mjs] completed successfully: HKN-PRECOMPACT-<nonce>`; no hook error; stderr only the loopback's `unrecognized_model` notice |
| `generated-block-exit1` | **blocked**: `compact_result: "failed"`, `compact_error: "skipped: Compaction blocked by PreCompact hook: [...]: failed; blocking because onFailure is \"block\""` | none | not fired | the same message as the `-p` result |

Every `-p` run exited 0. The `total_cost_usd` in the stream is Claude Code's
own estimate for the loopback's token counts; no model was called.

**Consequences.**

- Under `onFailure: "block"`, Claude Code took the adapter's plain-stdout
  context as a successful reply: the switch was live (the control blocked),
  and the context still reached the compaction and the compaction proceeded.
  `context.compact.before.context.add` stays **`exact`** under either
  `onHookError` policy.
- `docs/writing-hooks-safely.md` and the generator's `onFailure` comment say
  so, in place of the earlier "not run".

## 3. SessionEnd budget for a package-delivered hook

Run on **2026-12-09**.

**Question.** The hooks reference (SessionEnd): "SessionEnd hooks have a
default timeout of 1.5 seconds", applying "when you exit, run `/clear`, or
switch sessions with interactive `/resume`". A per-hook `timeout` in a settings
file raises the budget, up to 60 seconds; "Timeouts set on plugin-provided
hooks don't raise the budget"; `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`
overrides it. The generator caps SessionEnd at 60 s for every delivery. Does a
package-delivered generated hook (Node start-up plus the runtime) finish inside
the budget, and what happens when it does not?

**Method.** `session-end.mjs` builds a one-hook plugin with the CLI (the SDK
linked from this workspace): `hooknostic build` for a package loaded with
`--plugin-dir`, `hooknostic sync` for a project. Its `session.end` hook
(`timeoutMs: 15000`, so the generated `timeout` is 20 s) records when its
process started and when `run()` began, beats every 100 ms while it sleeps
`HKN_SESSIONEND_SLEEP_MS`, then records that it finished. Each session ends
headless (one `-p` prompt) or by `/exit` in the TUI; the probe then waits the
sleep plus 4 s before reading the records. A baseline runs the generated
runtime directly on `fixtures/claude/2.1/session-end.input.json`.

**Observations.** Times are from the hook process's own start.

| Variant | 2.1.337 | 2.1.238 |
| --- | --- | --- |
| package, no work, headless (3 runs) | finished at 34 to 40 ms | finished at 69 to 213 ms |
| package, no work, `/exit` (3 runs) | finished at 31 to 32 ms | finished at 35 to 63 ms |
| package, 1 s of work, `/exit` | finished at 1,031 ms | finished at 1,046 ms |
| package, 3 s, headless | **cancelled**: last beat 2,342 ms | **cancelled**: last beat 2,567 ms |
| package, 3 s, `/exit` | **cancelled**: last beat 2,348 ms | **cancelled**: last beat 2,453 ms |
| package, 3 s, `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS=8000` | finished at 3,237 ms | finished at 3,037 ms |
| project (settings file), 3 s, `/exit` | finished at 3,122 ms | finished at 3,038 ms |

A cancelled hook never finished, even after Claude Code had exited: it was
killed, not abandoned. Claude Code reported `SessionEnd hook [node
${CLAUDE_PLUGIN_ROOT}/runtime/hooknostic.mjs] failed: Hook cancelled` (stderr
headless; on screen on 2.1.337). Outside Claude Code the runtime took 60 to
277 ms from spawn to exit, start-up included. The cut came later than 1.5 s
after the hook's start; how Claude Code counts the budget is not established.
The default `-p` session end was cut the same way, though the reference names
only exit, `/clear` and `/resume`.

**Consequences.**

- The 60 s cap holds for project delivery only. For package delivery the
  generated `timeout` does not reach Claude Code's budget; the generator comment
  says so, and the cap is kept (lowering it to 1.5 s would refuse every
  default-budget `session.end` hook, though the variable can lift the limit).
- `session.end.observe` stays **`exact`**: the event arrives and a hook that
  records it finishes within tens of milliseconds. Its rationale states the
  budget, and `docs/writing-hooks-safely.md` gives the two ways to more time.

## Not established

- Output shapes of other built-in tools (Write, Edit, Grep, Glob, WebFetch,
  PowerShell, Monitor): a string replacement is declined for them until one is
  captured.
- Cowork cloud sessions, where the reference says the field is ignored for
  some tools.
- Automatic compaction (`trigger: "auto"`): only a manual `/compact` was
  driven. The reference's PreCompact output section does not distinguish
  the triggers.
- The 10,000-character cut on 2.1.238, whose headless `/compact` did not run.
