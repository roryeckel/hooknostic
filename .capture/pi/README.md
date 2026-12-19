# pi tee-capture project

Committed capture project for the pi coding agent (pi.dev,
`@earendil-works/pi-coding-agent`). pi is an **in-process TypeScript extension
harness** like OpenCode: extensions are modules pi imports; handlers receive
**live objects**, not JSON on stdin. The tee serializes a per-value-degraded
clone (never mutating what it was handed) and, in probe modes, deliberately
mutates or returns results to verify effect channels by effect.

## Layout

The [feature parity probes](FEATURES.md) add model-free Windows/Linux interpreter,
file-view, skill-text, invocation-policy, and final-response evidence for the
contracts introduced on master after the original Pi adapter.

- `hooknostic-capture.ts` — the capture + probe extension. Subscribes to
  every event the adapter observes and tees each invocation's payload to
  `captured-<probe>/<event>.jsonl`. `HKN_PI_PROBE` selects a mutation
  experiment; `HKN_CAPTURE_DIR` redirects output.
- `run-capture.mjs` — drives one probe session (`node --experimental-strip-types .capture/pi/run-capture.mjs
  [probe]`), writing to `captured-<probe>/` (gitignored), and refusing a
  folder that already holds an earlier run's records. It uses the
  `ollama-localhost/deepseek-v4.1-flash:cloud` entry in the `models.json` of
  a capture profile, a folder named by `HKN_PI_CAPTURE_PROFILE` (required).
  Until 2026-12 it read Pi's user-wide `~/.pi/agent/models.json` and ran Pi
  with the account's home and agent folder; it now refuses a profile inside
  `~/.pi` and runs Pi on a disposable copy of the profile, in a home of its
  own and with no inherited `PI_*` variable. Compaction probes give that copy
  a 2048-token context window. Pi runs from the repository root, or in the
  folder `--scratch <dir>` names ([capture conventions](../README.md)).
- `make-fixtures.mjs` — extracts, redacts, and curates
  `fixtures/pi/0.84/*.input.json` from the original 0.84.4 raw captures.
- `probe-sessions.mjs` — model-free loopback sessions (lifecycle, bash,
  PowerShell, an exit-7 error, a populated prompt, RPC compaction, cancelled
  compaction, and a stop-prevention continuation), writing to ignored
  `captured-sessions/<platform>/`. `promote-sessions.mjs` curates them into
  the reference fixture directory. See [pi 1.3.0 recapture](#pi-130-recapture-windows-and-linux-2026-10-19).
  Its `stop-prevent-*` sessions, run only when named and only with
  `--scratch <dir>`, drive the generated extension's stop prevention in print
  mode, over RPC, and in the TUI, and write `stop-prevent-evidence/<version>.json`
  (`probe-sessions-runner.mjs` holds what the runner decides before starting
  pi). See
  [Stop prevention on 0.84.4](#stop-prevention-on-0844-windows-2026-12-09).
- `probe-session-start-notice.mjs` — model-free probe that tests whether
  `ctx.ui` notices from `session_start` reach the user and the model, across
  print, RPC, and TUI. It writes to ignored `captured-session-start/`. See
  [session-start notices](#session-start-notices-130-and-140-windows-2026-10-30).
- `probe-tool-failures.mjs` — model-free probe of which events a failing
  tool call reaches, with its own scripted chat server so a call can name a
  tool pi does not have. It writes to ignored `captured-tool-failures/`. See
  [tool failures](#tool-failures-before-execution-0844-130-and-180-windows-2026-12-08).
- `isolated-pi.mjs` — shared by the probes: the scratch-install guard, the
  environment every probe's pi gets, and a `--version` check run in a
  disposable home. See [scratch installs](#scratch-installs).
- `probe-console-close.mjs` — Windows-only probe of whether closing the TUI's
  console fires `session_shutdown`. It writes to ignored
  `captured-console-close/`. See
  [console close](#console-close-130-160-161-and-180-windows-2026-12-08).
- `scratch/` — probe workspace (probe pi-package, scratch agent dirs);
  gitignored. Inside the checkout, so never a scratch root for a pi build.

## Scratch installs

`probe-sessions`, `probe-features`, `probe-session-start-notice`,
`probe-tool-failures`, `probe-console-close`, and `../pi-mcp/probe.mjs` drive
only a pi installed under a designated scratch root. Before pi 1.8.0 handles
`--version` it reads its agent directory's settings (taking a lockfile
beside `settings.json`), cleans its package directory's Windows self-update
quarantine, and cleans a managed install's staging directory, and
`PI_PACKAGE_DIR` and `PI_MANAGED_INSTALL_ROOT` redirect those cleanups
(installed `dist/main.js`, `config.js`, `package-manager-cli.js`;
schema-derived). So:

- `HKN_PI_SCRATCH_ROOT` must name an existing directory that is neither
  inside nor around this checkout, npm's global prefix (`npm prefix -g`), or
  `npm_config_prefix`/`PNPM_HOME` when set.
- The build is named as `<prefix>/node_modules/.bin/pi` (`pi.cmd` on Windows;
  `HKN_PI_BINARY`, or the notice probe's arguments) or as `<prefix>` (the
  console probe). The prefix, the package directory, and the package's own
  `bin.pi` entry must lie under that root once links are resolved. A pi on
  PATH, a global install, and an install inside the checkout are refused.
- The probes start that entry with this process's absolute Node, never the
  `.bin` launcher, which only names the prefix: a launcher can be a link or a
  `.cmd` shim pointing at another install.
- Every pi these probes start, the version check included, gets no inherited
  `PI_*` variable and a disposable home and agent directory. The version
  check, the notice, tool-failure, console, and MCP probes also run with
  `PI_OFFLINE`.

```powershell
npm install --prefix <scratch>\pi-1.8.0 @earendil-works/pi-coding-agent@1.8.0 --ignore-scripts
$env:HKN_PI_SCRATCH_ROOT = "<scratch>"
$env:HKN_PI_BINARY = "<scratch>\pi-1.8.0\node_modules\.bin\pi.cmd"
$env:HKN_PI_EXPECTED_VERSION = "1.8.0"   # for a build other than the reference one
```

`probe-completion` is not covered: Pi playback drives it against the lane's
installed pi, and it checks the version inside its own disposable project.

## Model routing provenance note

Capture sessions ran against `deepseek-v4.1-flash:cloud` via the local
ollama daemon (remote-backed cloud model). The model identity is
execution-environment provenance only and does not upgrade any captured
payload claim.

To reproduce these sessions, write a capture profile's `models.json` (a
folder outside `~/.pi`, named by `HKN_PI_CAPTURE_PROFILE`; these sessions used
Pi's user-wide `~/.pi/agent/models.json`) with an `ollama-localhost` provider using
`http://127.0.0.1:11434/v1`, `openai-completions`, and a model entry with
`"id": "deepseek-v4.1-flash:cloud"`. Pi's installed `docs/models.md`
describes the full format. The local Ollama daemon must have that model
available. The capture driver checks for the entry before starting Pi.

## Security findings (capture sessions)

- **The bash/powershell tools inherit the full user environment.** A session
  that dumped the environment produced tool output containing a live API
  token (`AI_PAT=…`). That output enters session files and is sent to the
  model provider. Fixture curation scrubs environment dumps wholesale
  (`make-fixtures.mjs`); token rotation was requested, not confirmed. Capture
  prompts must never ask the agent to print the environment.
- The account name appears in payloads in many casing/path forms
  (`C:\Users\…`, `/c/Users/…`, `HOMEPATH`, `USERNAME`, POSIX bash cwd
  forms). `make-fixtures.mjs` redacts all observed variants to `user`.

## Playback-era findings (0.84.4, loopback lane, 2026-09-27)

- **Project trust gates project-local extensions**: a fresh scratch project
  loads `.pi/extensions/` only with `--approve` (same gate the package probe
  hit). The playback drive carries its own trust.
- **The `context` event's message array is `AgentMessage[]`** (user/assistant/
  toolResult/custom/thinking — no system role): a system-role entry appended
  to the returned `{messages}` is silently dropped by pi's AgentMessage→Message
  conversion before the provider request. The working per-request context
  channel is a `custom` message, which the provider receives as a user-role
  message. Playback now checks the marker in every model request at that role.
- The scheduled compaction scenario is recorded inconclusive for pi like the
  other three harnesses (loopback cannot fill a context window
  deterministically); the compaction cells are live-verified by the
  compact-cancel/compact-run probes above.
- The projected Agent Plugin package was driven through both
  `pi install -l --approve <path>` and `pi install -l --approve npm:<name>@<version>`
  in isolated projects and agent homes. The npm route used `pnpm pack` and a
  local read-only registry, with metadata and tarball requests observed. Both
  routes loaded the skill into model input and honored the compiled hook's
  shell rewrite. Removing `pi.extensions` made the local-path test execute
  the original command. No public registry publication was attempted.
- Project `sync` and `verify` were run in a fresh project. The generated
  extension and skill were observed on disk; a real Pi loopback session saw
  the skill description in model input and executed the hook's shell rewrite.
- The Windows `powershell` tool was forced through `--tools powershell` with
  loopback playback. Its live `tool_call` had input `{command}` and the
  successful `tool_result` had the same input. Both payloads are curated in
  `fixtures/pi/0.84/tool-*-powershell.*.json`.
- The original `run-capture.mjs` launched Pi through a shell with an unquoted
  argument array. Multiword prompts became separate submissions; for example,
  `before-agent-start.input.json` records only `"Create"` as its prompt.
  Those payloads remain real captures, but the split invalidates conclusions
  drawn from their prompt cadence. The driver now preserves the prompt as one
  argument. A fresh isolated 0.84.4 loopback run observed one `input` event
  containing the complete prompt, one `before_agent_start`, and one
  `agent_start`; the tool exchange made two local model requests.
- With the same single-prompt loopback setup, both `input-handled` and
  `input-handled-first` returned `{action: "handled"}` on the sole `input`
  event. Each run exited 0 with no `before_agent_start`, no `agent_start`,
  and no model request. This verifies print-mode suppression. Interactive
  modes and a portable `prompt.before.block` mapping remain unverified.

For that recheck, each probe used a fresh temporary project and
`PI_CODING_AGENT_DIR`. The existing `startModelPlayback("openai-chat",
"rewrite")` server supplied the model, `writePiProviderExtension` registered
it through `-e`, and `hooknostic-capture.ts` ran through a second `-e` with
`HKN_PI_PROBE` set to the probe name. Pi received `--approve --no-session -p`
with the complete prompt as one argument. The tee records and loopback request
count established the observations above; no model provider was contacted.

## Stop prevention on 0.84.4 (Windows, 2026-12-09)

Question: when a `turn.stop` hook prevents the stop of a run that finished
normally, does pi 0.84.4 continue the session? Does the hook's reason reach a
later model request? The original claim ("Captured facts", preventStop
channel) counted two `agent_start` events from the shell-splitting launcher
above. The 1.3.0 recapture saw 0.84.4 exit after one request in print mode.
Neither settled it.

`probe-sessions.mjs` has three sessions for this, run only when named. Each
builds the generated extension for the detected build, so the shim carries the
`>=0.84 <1` profile, with Pi playback's hook. It loads as project delivery,
beside the passive tee. The hook prevents the session's first stop with
`preventStop("stop prevented once by harness playback")`. The loopback model
answers every request with text, so the run finishes normally. The prompt,
`Reply once, then stop.`, reaches pi whole: one argument, one RPC command, or
typed once.

- `stop-prevent-print`: `--no-session -p "<prompt>"`.
- `stop-prevent-rpc`: `--mode rpc` and one `prompt` command.
- `stop-prevent-tui`: the interactive TUI under node-pty (ConPTY). The prompt
  is typed once `session_start` fires, and the process tree is killed after
  the watch.

After the first `agent_settled`, the RPC and TUI sessions watch 8 s more. The
probe searches each model request's body for the reason, and records which
message roles carry it, the playback trace's `turn.stop` dispatches, and the
tee's event counts. Each run used a disposable home, agent directory, and
project, with no inherited `PI_*` variable and with `PI_OFFLINE` and
`PI_SKIP_VERSION_CHECK` set. The loopback server was its only traffic, and no
model provider was contacted. The build was the global 0.84.4 install.

Five runs per surface, with the extension built at `d8380edb`, gave the same
result every time:

| Surface | Model requests | Reason in a later request | `turn.stop` dispatches | Tee events |
|---|---|---|---|---|
| print | 1 | no | 1 | 2 `agent_start` and 2 `turn_start`, but 1 `context` and 1 `agent_settled`. The posted `custom` message reached `message_start` and not `message_end`. Stdout was the first reply; exit 0 |
| rpc | 2 | yes, in the second, as a `user`-role message | 2 | 2 each of `agent_start`, `context`, and `agent_settled`, and 1 `before_agent_start`: 0.84.4 fires none for the continuation. On the RPC stream the continuation's `agent_start` came 0 ms after the first settle |
| tui | 2 | yes, in the second, as a `user`-role message | 2 | As rpc |

The second `turn.stop` is the continuation's own stop, which the hook lets
through.

- **Print mode takes the prevention and drops it.** The shim posted the
  message and pi started its run. pi then printed the first reply and exited
  before that run's `context` event or model request. The installed
  `dist/modes/print-mode.js` prints the last assistant message and disposes
  the runtime once `session.prompt()` resolves (schema-derived).
- **A second `agent_start` shows no continuation.** Print mode fires one for
  a run that sends no request. Only a model request carrying the reason
  tells the outcomes apart.
- **RPC and the TUI continue.** The continuation's request carried the reason
  as a user-role message, which is how pi sends a `custom` message.
- After each TUI run was killed, node-pty's console-list helper printed
  "AttachConsole failed". The record had already been written.

Consequence: `turn.stop.prevent` on `>=0.84 <1` is rated `approximate` by
this record (ADR-0043, amended 2026-12-10). The prevention continues the
session over RPC and in the TUI, and has no effect in print mode. The rating
also cites the abort-prevent and settle-delivery probes on 0.84.4 ("Prevention
after an incomplete or stale run", "Settle delivery and held continuations"):
0.84.4 cannot always say which run a stop ends, and the shim refuses or skips
the stops it can recognize as incomplete, unattributed or stale. Under the default minimum
(`emulated`), a hook that requires it fails the build with HN201, and
`targets.pi.compatibility: { minimum: "approximate" }` accepts the gap. The
1.x line is unchanged: 1.3.0 completed the continuation in print mode ("pi
1.3.0 recapture"). Runs that were cancelled or failed were not part of this
capture. Linux was not run.

The evidence is `stop-prevent-evidence/0.84.4.json`: one redacted record per
run, the revision the extension was built from, and the extension's digest.
The profile cites it through `piLegacyStopPreventValidation`
(`packages/adapter-pi/src/profile.ts`).

The committed runs detected the build with a `pi --version` that ran in the
checkout with the real home. Before it prints, 0.84.4 reads global settings
from its agent directory and project settings from its working folder
(installed `dist/main.js`, schema-derived), so that check read the user's
live settings. Detection now runs isolated, as the sessions do. Every pi
start also clears a quarantine folder in the `node_modules` above its own
install on Windows (installed `dist/utils/windows-self-update.js`,
schema-derived). The committed runs therefore cleared it in the global
install's folder. Nothing was there to remove: that `node_modules` was last
written on 2026-11-26. A run that must leave the global install alone names a scratch
install, as below. One such run on 2026-12-09 used a scratch 0.84.4 whose
`dist` matched the global install's file for file. It detected 0.84.4, and
each surface matched the table above. A canary in the scratch quarantine
folder was removed, and the global install and the real `~/.pi` were left
unchanged.

**The committed observation predates the runner's current form.** The five
runs per surface and the confirming run above were made by the runner at
`f27cc71c` and earlier. On 2026-12-10, after #334 and #347 merged, the runner
was brought to `.capture/README.md`'s conventions, and the capture was not
re-run:
- pi is started only from a scratch install under `HKN_PI_SCRATCH_ROOT`
  (`isolated-pi.mjs`), and these sessions require `--scratch <dir>`, taken
  out of the arguments with its operand before any session is read.
- Every case, the version check, the git check, and the generated
  extension's build run in their own folder under it. The runner refuses a
  home or state location outside it (`probe-sessions-runner.mjs`).
- Every child, git, taskkill and the bundler's esbuild service included,
  gets `isolatedPiEnvironment`. Every name the runner sets is set once, in
  any spelling a Windows child reads, and nothing is inherited from the
  `PI_*`, `HKN_*`, `HOOKNOSTIC_*` or `GIT_*` families. Every session, not
  only the stop-prevent ones, now runs with `PI_OFFLINE` and
  `PI_SKIP_VERSION_CHECK`.
- `--evidence` writes its record atomically, and never over one.
- No secret reaches a child: the shared credential names, every
  credential-shaped name, and an enclosing Claude session's names are
  removed in every spelling (`withoutSecrets`, `scripts/environment-names.mjs`).
  pi 0.84.4 reads some forty provider credentials, `ANTHROPIC_OAUTH_TOKEN`,
  `GEMINI_API_KEY` and `COPILOT_GITHUB_TOKEN` among them (installed
  `pi-ai/dist/env-api-keys.js`, schema-derived). The scratch-root check's
  `npm prefix -g` keeps npm's real configuration and loses the same secrets
  (`isolated-pi.mjs`).
- Each child starts in its own scratch folder. The `--evidence` source check
  never reads the checkout's git configuration, which can include files from
  anywhere (`include.path`, `includeIf`) and name commands git runs
  (`core.fsmonitor`). It reads HEAD from the ref files, borrows the
  checkout's objects in a scratch repository (`objects/info/alternates`),
  builds a scratch index from HEAD, and runs `git status` against the
  checkout's files (`checkoutState`). git has no system configuration, an
  empty global one, and no optional locks: porcelain `git diff` rewrote the
  index after a stat change even with optional locks off. Line endings follow
  `.gitattributes` alone.
- esbuild fixes its service's folder when it loads (0.28.2 `lib/main.js`,
  `defaultWD = process.cwd()`), so the runner loads the bundler from the
  template's scratch folder.
- No inherited `NODE_*` name, in any spelling, reaches a Node child (pi, the
  PTY host, `npm prefix -g`). `NODE_OPTIONS` and `NODE_PATH` load code,
  `NODE_EXTRA_CA_CERTS` changes trust, `NODE_COMPILE_CACHE` and
  `NODE_V8_COVERAGE` write outside scratch, and no child needs any of them.
- Names that select or locate credentials are removed too
  (`CREDENTIAL_SELECTORS`: AWS profiles, config and credentials files, roles,
  token files, container and metadata endpoints, gcloud's config directory,
  and others, from pi's provider table and the AWS and Google chains it
  ships). The scratch home already hides `~/.aws` and `~/.config/gcloud`.
  Each session's `APPDATA` and `LOCALAPPDATA` also move into its folder,
  because on Windows Google's application default credentials live under
  `%APPDATA%\gcloud`. Instance metadata cannot be hidden by a home, so every
  session sets `AWS_EC2_METADATA_DISABLED=true` and
  `METADATA_SERVER_DETECTION=none`. The sessions select only the loopback
  provider, so these chains are not expected to run.
- `pi --version` gets the same environment as a session (`piVersion`), in a
  case folder of its own. `isolated-pi.mjs`'s `isolatedPiVersion`, which other
  probes use, is unchanged.
- Proxy variables (`http_proxy`, `https_proxy`, `all_proxy`, `no_proxy`,
  `ftp_proxy`, in both spellings on POSIX) and every inherited `XDG_*` name
  are removed. Each child gets `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
  `XDG_STATE_HOME` and `XDG_CACHE_HOME` in its case folder: git reads
  `$XDG_CONFIG_HOME/git/ignore`, `attributes` and `config` whatever
  `GIT_CONFIG_GLOBAL` says.
- `NODE_V8_COVERAGE` is set empty, not only removed. When a child's
  environment has no key of exactly that name, Node copies the parent's value
  back in at spawn (`lib/child_process.js`, `copyProcessEnvToEnv`, in 22.22.2,
  24.23.0 and 26.0.0). Node writes no coverage for an empty value.
- The bundler's environment is swapped into the process's real environment
  for the build, then restored: from Node 24.23.0 a child spawned without
  `env` gets the process's environment block, which replacing the
  `process.env` object does not change.
- `--evidence` requires more than the package sources to equal HEAD
  (`EVIDENCE_SOURCES`): `packages/cli/test/harness-playback.ts`, which writes
  the prevention hook and builds the extension, the package manifests,
  tsconfig files and `pnpm-lock.yaml`, `scripts/*.mjs`, a package's own
  `scripts/*.mjs` (the SDK's inlining of cross-spawn's quoting), and the
  runner's own files, tee included. The built `sdk` and `agent-plugin` dist
  folders, which git does not track, must equal a fresh
  `tsc -p tsconfig.build.json` of their sources, followed by the step the
  package's `bundle` script runs after it (`--after`, ADR-0050): the same files,
  and the same bytes for each file but the source maps and declarations, whose
  paths name the folder they were built in. A loader
  hook (`load-recorder.mjs`) records every file the run loads, and esbuild's
  own input list (its metafile, returned by `bundleRuntime` and passed on by
  `buildPlaybackArtifact`) names every file bundled into the extension. Any
  of those not covered by the sources, a verified dist folder, `node_modules`
  or the scratch folder refuses the evidence. On this checkout the build
  loaded 232 files, and esbuild listed 122 bundle inputs, all covered.
- "Unknown" never passes as "nothing". A missing, empty or unreadable input
  list refuses the evidence, and so does a load record that lacks
  `harness-playback.ts`.
- Some files shape the extension without being imported or bundled: core's
  `licenseNoticesPlugin` reads license and notice files and `package.json`
  manifests with `fs` and embeds their text, and its Zod resolution looks for
  Plug'n'Play manifests. The workspace license and notice files are evidence
  sources. A `package.json` between the scratch folder and the checkout, or a
  Plug'n'Play manifest anywhere above the scratch folder, refuses the
  evidence (`strayManifests`), because git does not see either one in an
  ignored folder or outside the checkout.
- An exit before the runner's own teardown fails the session and records
  nothing. A TUI whose process exits during the observation fails with its
  exit code and signal (`observePty`). Neither can an RPC process that exits
  before the runner closes its stdin. In print mode the exit is the
  observation, so only the orderly one counts (`printModeExitProblem`):
  - exit code 0 with no signal;
  - stdout exactly the reply to the last request the loopback model served:
    after one request, the first reply (no continuation); after two, the
    continuation's. Either outcome can be recorded;
  - a `session_shutdown` recorded by the tee. `AgentSessionRuntime.dispose()`
    emits it from print mode's `finally` (installed `dist`, schema-derived).
- The scratch-root check's `npm prefix -g` is shared by every probe that calls
  `scratchRoot()`, so they all now run it without secrets, credential
  selectors, or `NODE_*` names, and with `NODE_V8_COVERAGE` empty. npm keeps
  its own configuration, proxies included. `npm prefix -g` makes no network
  call, and on Windows it printed the same prefix with and without those
  names. `scripts/pi-isolated-environment.test.mjs` pins what it removes.
- The location check resolves real paths (junctions, symlinks, 8.3 names)
  and refuses a location written with `..`.
- The TUI's PTY is owned by the repository's shared PTY host
  (`scripts/pty-host.mjs`, started by `startPtyHost` in
  `scripts/pty-process.mjs`), started in the case folder with the session's
  environment; pi runs in the case's project (`programCwd`). Under ConPTY the
  console host, and on kill node-pty's `conpty_console_list_agent` (forked
  with `child_process.fork(path, [pid])` and no options, node-pty 1.1.0
  `lib/windowsPtyAgent.js`), inherit the host's environment and folder, not
  the runner's. node-pty has no option to choose them. On Windows the host is
  started detached, so a runner that dies is a disconnect the host sees, and
  it stops pi (`docs/testing.md`, "The shared PTY host"). Both folders are
  checked to lie inside the case's own folder, links followed, before the
  host starts; all three folders must be absolute. The terminal is 120
  columns by 40 rows. After the runner's kill, only the host's report of pi's
  exit confirms it (`stopPty`). Without that report the session fails and
  nothing is recorded, and pi's saved pid is never signalled. The host must
  exit as well, ended through the runner's own handle on it if it outlives
  its cleanup interval, or the session fails with an incomplete teardown.
- Until 2026-12 the runner had a host of its own (`.capture/pi/pty-host.mjs`),
  and the committed stop-prevent evidence was recorded with it. It differed
  from the shared host in these ways:
  - it was started with a non-detached `fork`;
  - after a kill it waited up to 10 s for the host's report of pi's exit,
    then, on Windows only, ended pi's tree by its pid without checking that pi
    was gone;
  - it checked the PTY's folder only against the `--scratch` folder.

  The terminal was also 120 by 40.
- On macOS, node-pty 1.1.0 starts every terminal through its `spawn-helper`,
  which it publishes without the execute bit. The host checks the helper
  first (`scripts/pty-helper.mjs`) and refuses with its path, its mode and the
  fix. Any other spawn failure is reported with the command, the working
  folder, the helper, and whether each exists (`docs/testing.md`, "node-pty
  on macOS").

The committed record shows its exits were the expected ones:
- **Print mode:** all five print runs record exit code 0, the first reply
  printed (`printed: "FIRST_REPLY"`), one model request, one `agent_settled`,
  and one `session_shutdown`. Those are the three marks of print mode's
  orderly exit above. A crash after the first settle would have left a
  non-zero code or a signal, no printed reply, or no `session_shutdown`.
- **RPC:** all five RPC runs record exit code 0 and one `session_shutdown`.
  The runner that made them did not establish whether pi exited before or
  after it closed pi's stdin.
- **TUI:** the TUI runs record no exit, since the runner kills them. Their
  observation is positive (a second model request carrying the reason, and a
  second `agent_settled`), which an early exit cannot produce, only cut short.

The committed runs differed in these ways:
- They ran the global install, through `pi` on PATH.
- They ran in temporary folders.
- Their sessions spread the environment before setting their own names.
- Their `git` check ran with the inherited environment.
- Their detection ran with the real home.

Reproduce from the repository root after `pnpm run bundle`, with the build
under test installed into a scratch prefix under `HKN_PI_SCRATCH_ROOT`,
outside the checkout and every global prefix (`isolated-pi.mjs`):

```sh
npm install --prefix <root>/pi-0.84.4 --ignore-scripts @earendil-works/pi-coding-agent@0.84.4
HKN_PI_SCRATCH_ROOT=<root> HKN_PI_BINARY=<root>/pi-0.84.4/node_modules/.bin/pi \
  HKN_PI_EXPECTED_VERSION=0.84.4 \
  node --experimental-strip-types .capture/pi/probe-sessions.mjs --scratch <root>/runs \
  stop-prevent-print stop-prevent-rpc stop-prevent-tui --runs 5
```

On Windows, name `pi.cmd`; the probe starts the package's own `bin.pi` entry
with this Node, never the launcher. This prints one line per run, leaves each
case's folder under `--scratch`, and writes ignored `captured-sessions/`; the
committed record is not touched. `--evidence`
records a build that has no record yet: it writes
`stop-prevent-evidence/<version>.json`, refuses while that file exists, and
refuses a working tree whose extension sources differ from HEAD. The
generated extension carries the profile's rating, and playback builds accept
`approximate`. A revision that rated the cell `unsupported` would refuse the
prevention in the shim, and a rerun there would not measure pi.

## pi 1.3.0 recapture (Windows and Linux, 2026-10-19)

The scheduled harness-watch run found 1.3.0 outside `>=0.84 <1`. Model-free
playback had already passed against it, and its drift capture-compare showed
only added fields. The owner chose a separate `>=1 <2` profile, so 1.3.0 is
now the reference build and `fixtures/pi/1.3` the reference fixtures. The
`>=0.84 <1` profile and `fixtures/pi/0.84` stay as that line's evidence.

Every session used the scripted loopback model, a disposable home, agent
directory, and project, and a repository boundary. No model provider was
contacted. pi 1.3.0 was installed with `--ignore-scripts` into a scratch
prefix and selected with `HKN_PI_BINARY`; the global 0.84.4 install was left
alone and served as the comparison build.

| Question | Observation on 1.3.0 | Consequence |
|---|---|---|
| Payload shapes (`probe-sessions.mjs`, feature and completion probes) | Every adapter-mapped event matched 0.84.4 apart from added fields: `messageType` and `systemPromptOptions` keys on `before_agent_start`, `structuredContent` on `tool_result`, `aborted` on `agent_settled`, and `systemMessage` in `session_compact`'s entry. A failed bash result carries no `details`. Tool input shapes are unchanged | No decode change for these; `fixtures/pi/1.3` records them |
| A run started by a custom message | The tee's `prevent-stop` probe posted `sendMessage({triggerTurn: true})` from `agent_settled`. 1.3.0 fired a second `before_agent_start` with `messageType: "custom"`, the message, and no `prompt`; 0.84.4 fired one `before_agent_start` for the same session. The 1.2.0 changelog describes the union | `prompt.before` declines the custom run explicitly (`before-agent-start-custom`). It was already declined by the missing-prompt check, silently, through the shim's fail-open path |
| Print-mode continuation | 1.3.0 completed the continuation in print mode (two model requests, the second reply printed); 0.84.4 printed the first reply and exited after one request | Stop prevention also works in print mode now; the rating stays emulated |
| Compaction | `ctx.compact()` at `agent_end` in print mode cancelled (too small) or ended before the summary, so `compact-run` uses an RPC `compact` command with `compaction.keepRecentTokens: 1`. `{cancel: true}` produced `session_compact_failed` with `aborted: true`, no `session_compact`, and no summarization request | Compaction cancel verified by effect; reason is `"manual"` in these captures |
| Stale ctx | After the compaction session reload, the tee's captured ctx logged the same "ctx is stale" extension error | The shim must still not cache ctx |
| Interpreters, file tools, skills, final message | The [feature probes](FEATURES.md) matched 0.84.4 on Windows and Linux, apart from `structuredContent` | Unchanged ratings |
| Effects | `HOOKNOSTIC_PLAYBACK=pi` passed against 1.3.0 on Windows and in the scheduled Linux run: block, rewrite, output replacement, prompt and per-request context, stop prevention, completion fields, and project/package skills with their hook | Every rated cell has 1.3.0 evidence |
| Type surface and changelog (schema-derived) | No mapped event renamed or removed; no permission event; native MCP since 0.99.0 (`.pi/mcp.json`, `mcp__<server>__<tool>` tools); `codemode` and `tool_search` built-ins, off by default, whose nested calls reach `tool_call` with `parentToolCallId`; `context` handlers no longer see system messages (0.87.0) | MCP is projected through `pi.registerMcpServer` and its tools classify as `mcp`; nested codemode calls are captured ([pi native MCP](../pi-mcp/README.md)) |

Reproduce from the repository root after `pnpm run bundle`, with
`HKN_PI_SCRATCH_ROOT` and `HKN_PI_BINARY` naming a scratch install of the
build under test ([scratch installs](#scratch-installs)):

```sh
node --experimental-strip-types .capture/pi/probe-sessions.mjs
node --experimental-strip-types .capture/pi/probe-features.mjs all
node --experimental-strip-types .capture/pi/probe-completion.mjs
node --experimental-strip-types .capture/pi/promote-sessions.mjs
node --experimental-strip-types .capture/pi/promote-features.mjs
node --experimental-strip-types .capture/pi/make-canonical.mjs
```

The probes check the build against `referenceVersion`;
`HKN_PI_EXPECTED_VERSION` overrides that for a candidate probed before the
metadata moves. Promotion accepts only the reference build, except
`promote-sessions.mjs --later <version>`. That mode promotes a later build's
`before_agent_start` cases beside the reference ones, under a
`-<major>.<minor>` suffix, each with an `.enrichment.json` naming its build.
It reads the folder named by `HKN_PI_SESSION_OUTPUT` when that is set. It
refuses a build that is not a release newer than the reference build and
inside the fixture directory's profile range. It also refuses to replace any
existing file, so a 1.10.1 capture never overwrites the 1.10.0 one
(`promote-later.mjs`)
([1.10.0](../../fixtures/pi/1.3/README.md#pi-1100-before_agent_start-windows-2026-12-14)).

## Session-start notices (1.3.0 and 1.4.0, Windows, 2026-10-30)

Question: can an extension show the user a notice at session start that the
model never sees? `probe-session-start-notice.mjs` loads an extension whose
`session_start` handler calls every fire-and-forget `ctx.ui` notice method:
`notify` at `info` and `warning`, `setStatus`, `setWidget`, and `setTitle`.
For comparison, the same handler sends `pi.sendMessage({customType, content,
display: true})`. Each string carries a per-run nonce, a per-start sequence
number, the reason, and the method, so a match names the exact start and the
method that produced it. A prompt follows every start, so the loopback model
receives a request that could carry the notice. Each surface runs in a
disposable home, agent directory, and project, with `PI_OFFLINE` and
`PI_SKIP_VERSION_CHECK` set, so the only traffic is the loopback model. Both
builds were installed with `--ignore-scripts` into scratch prefixes.

Surfaces and starts:

- **print**: `-p`, then `--continue -p`, then `--fork <first session> -p`.
  Stdout and stderr were searched.
- **rpc**: `--mode rpc` startup, then `new_session`, `switch_session` back to
  the first session, `fork`, and `clone`. A second process ran with
  `--continue`. Stdout rows were searched.
- **tui**: the interactive TUI ran under node-pty and was rendered by
  `@xterm/headless`. It went through startup, `/new`, `/reload`, `/resume`
  (first entry), and `/fork` (first entry), then a second process with
  `--continue`. Everything painted was searched: the raw stream with escapes
  stripped, plus OSC title sequences for `setTitle`.

1.3.0 and 1.4.0 gave identical results:

| Surface | Reason (how started) | `ctx.ui` notice shown | Notice reached model | `sendMessage` shown | `sendMessage` reached model |
|---|---|---|---|---|---|
| print | `startup` (plain, `--continue`, `--fork`) | none (`hasUI: false`) | no | no (only the reply prints) | yes |
| rpc | `startup` (plain, `--continue`) | notify info + warning, setStatus, setWidget, setTitle as `extension_ui_request` | no | no stdout row | yes |
| rpc | `new` (`new_session`) | all five, as above | no | `message_start`/`message_end` | yes |
| rpc | `resume` (`switch_session`) | all five | no | yes | yes |
| rpc | `fork` (`fork`, `clone`) | all five | no | yes | yes |
| tui | `startup` (fresh) | notify info + warning, status line, widget, title | no | yes | yes |
| tui | `startup` (`--continue`) | status line, widget, title; **no notify** | no | yes | yes |
| tui | `new` (`/new`) | all five | no | yes | yes |
| tui | `reload` (`/reload`) | warning notify, status, widget, title; **info notify never painted** | no | yes | yes |
| tui | `resume` (`/resume`) | as reload | no | yes | yes |
| tui | `fork` (`/fork`) | as reload | no | yes | yes |

No model request on any surface carried a notice nonce. Every displayed
`sendMessage` nonce reached the next request and stayed in later context.

Observed behaviour behind the table. Where source is cited, it is the
installed `dist/`, which is schema-derived:

- **The start reasons are `startup`, `new`, `resume`, `fork`, and `reload`.**
  A launch that resumes or forks an existing session (`--continue`, `--fork`)
  reports `startup` with no `previousSessionFile`, even though the earlier
  context reached the model. The other reasons occur only when a running
  process replaces its session. `reload` is TUI-only: RPC has no reload
  command.
- **RPC fires `session_start` twice per session replacement on 1.3.0 and
  1.4.0.** `new_session`,
  `switch_session`, `fork`, and `clone` each logged two `session_start`
  events with the same reason. Each event produced its own UI requests and its
  own `sendMessage` entry, and both entries reached the model. Only the second
  entry produced `message_start`/`message_end` rows on stdout. Startup fired
  once. In `rpc-mode.js`, the runtime host's rebind callback and the
  command's explicit `rebindSession()` both rebind extensions. The TUI fired
  once per replacement. Pi 1.6.0 fixed this (#10470); see
  [the 1.8.0 recheck](#session-start-notices-on-152-160-and-180-windows-2026-12-08).
- **RPC startup** (1.3.0 and 1.4.0): a `sendMessage` made at startup produced no stdout row. It
  was still persisted and sent to the model. The UI requests for that start
  did arrive.
- **The TUI drops some notify calls before they paint.** An `info` notify
  renders through the chat's collapsing status line. After `/reload`,
  `/resume`, and `/fork`, Pi writes its own status message ("Reloaded …",
  "Resumed session", "Forked to new session") into that line before the next
  render, so the notice never reaches the terminal. On a `--continue` launch,
  `renderInitialMessages()` runs after extensions bind, and both notify rows
  were gone before the first paint. `setStatus` (footer), `setWidget` (above
  the editor), and `setTitle` (OSC 0) survived every start. A `warning`
  notify survived everything except `--continue`.
- `/fork` puts the forked message back in the editor, so the TUI's next
  probe prompt was appended to it. This does not affect any nonce.

Consequence: Pi can show the user a model-invisible notice at session start
in the TUI and in RPC, and has no channel for one in print mode. `setStatus`
and `setWidget` were the only methods that rendered for every reason in the
TUI. `notify` was dropped for some reasons. `pi.sendMessage` does not meet
the requirement, because the model reads it (`packages/adapter-pi/src/apply.ts`
already treats it as model-visible). This section records evidence only. No
vocabulary, capability cell, or adapter behaviour follows from it.

Reproduce from the repository root after `pnpm run bundle`, with
`HKN_PI_SCRATCH_ROOT` set and each build a scratch install under it
([scratch installs](#scratch-installs)):

```sh
node --experimental-strip-types .capture/pi/probe-session-start-notice.mjs <pi-1.3.0-binary> <pi-1.4.0-binary>
```

Each build's ignored `captured-session-start/<version>/` holds
`summary.json` (per-start verdicts, every start event, RPC UI requests, and
nonces per model request) and the TUI screens.

### Session-start notices on 1.5.2, 1.6.0, and 1.8.0 (Windows, 2026-12-08)

Pi's 1.6.0 changelog says RPC `new_session`, `switch_session`, `fork`, and
`clone` no longer run `session_start` handlers twice (#10470). The same
probe was run on 1.8.0, and on 1.5.2 and 1.6.0 to bracket the fix:

| Build | RPC `session_start` events for six starts | Startup `sendMessage` on RPC stdout |
|---|---|---|
| 1.3.0, 1.4.0 (above) | ten: every replacement fired twice | none |
| 1.5.2 | ten: every replacement fired twice | none |
| 1.6.0 | six: one per start | `message_start`/`message_end` |
| 1.8.0 | six: one per start | `message_start`/`message_end` |

From 1.6.0 each replacement's single `sendMessage` entry reached the next
model request once. On 1.8.0 the print and TUI rows matched the 1.3.0 table,
and no notice nonce reached any model request. On 1.5.2 and 1.6.0 the fresh
TUI start's `setTitle` sequence was not seen in this single run; that was
not investigated, and those two builds are cited only for the RPC count.

## Tool failures before execution (0.84.4, 1.3.0, and 1.8.0, Windows, 2026-12-08)

Question: does every failed tool call reach `tool_result`, which the adapter
decodes as `tool.error`? pi-agent-core's `prepareToolCall` (installed
`dist/agent-loop.js`, schema-derived) answers some calls with an "immediate"
result before the tool runs. That result goes to `tool_execution_end` without
`finalizeExecutedToolCall`, which runs the `afterToolCall` hook that
`AgentSession` turns into `tool_result`. Schema validation runs before the
`beforeToolCall` hook that becomes `tool_call`.

`probe-tool-failures.mjs` runs one print-mode session per case with the
passive tee, a disposable home, agent directory, and project, and its own
loopback chat server. The shared playback server refuses a tool name the
request does not declare, and one assistant message here may carry two
calls with raw argument text. The tee's `abort-on-tool-call` mode calls
`ctx.abort()` from the first `tool_call`. The scripted calls are
constructed; every event is pi's own.

Events per case, counted from the tee:

| Case | `tool_execution_start` | `tool_call` | `tool_result` | `tool_execution_end` |
|---|---|---|---|---|
| `executed-error`: bash `exit 7` (control) | 1 | 1 | 1, `isError: true` | 1, error |
| `invalid-arguments`: bash with `cmd` instead of `command` | 1 | 0 | 0 | 1, `Validation failed for tool "bash"` |
| `malformed-arguments`: truncated JSON | 1 | 0 (1.3.0, 1.8.0); 1 on 0.84.4 | 0 (1.3.0, 1.8.0); 1 on 0.84.4 | 1: `Invalid arguments for tool "bash"` (1.3.0, 1.8.0); 0.84.4 repaired the JSON and ran the command |
| `unknown-tool`: `hkn_no_such_tool` | 1 | 0 | 0 | 1, `Tool hkn_no_such_tool not found` |
| `blocked`: the tee's `block-bash` probe | 1 | 1 | 0 | 1, the block reason |
| `aborted`: two bash calls, abort from the first `tool_call` | 1.8.0: 2; 0.84.4 and 1.3.0: 1 | 1, the first call | 0 | 1.8.0: 2, both `Operation aborted`; 0.84.4 and 1.3.0: 1, and the second call fired no event |

In every case but `aborted`, the session made a second model request, and
it carried the call's error text (or, for the repaired 0.84.4 call, its
output) as the tool result. The aborted run made only the one model request
and exited 1 with `This operation was aborted`, so no request carried its
results. 1.8.0 checks the aborted signal before preparing a call and records
a result for every call in the batch (#9986, pi 1.6.0).

Consequence: the portable `tool.error` event reports the failure of a tool
that executed. On pi that is a `tool_result` with `isError: true`. An
invocation attempt pi rejects before execution (schema validation, invalid
JSON on 1.x, an unknown tool, a block, or an abort before the call starts)
is not reported, and the capability rationale says so. The rating stays
`emulated`. Rated `approximate`, a default build with a `tool.error` hook
for pi would report HN201 (observation below the configured minimum). A shim
that also read `tool_execution_end` would need the arguments from
`tool_execution_start`, since the end event carries none. No decode or shim
change follows. Pi playback checks the executed failure and the validation
rejection through the generated extension.

These runs were repeated on 2026-12-08 after the probe moved its own
`--version` check into a disposable home (`isolated-pi.mjs`) and began
requiring a scratch install; every count above was unchanged. Earlier runs
had answered `--version` with the user's home, where pi reads its global
settings before printing the version.

Reproduce from the repository root after `pnpm run bundle`, with
`HKN_PI_SCRATCH_ROOT` and `HKN_PI_BINARY` naming a scratch install
([scratch installs](#scratch-installs); the probe refuses any other) and, for
a build other than the reference one, `HKN_PI_EXPECTED_VERSION`:

```sh
node --experimental-strip-types .capture/pi/probe-tool-failures.mjs [case] [--scratch <dir>]
```

Each build's ignored `captured-tool-failures/<version>/<platform>/` holds a
`summary.json` and, per case, the tee's events and an `observation.json`.

`--scratch <dir>` names the folder pi runs in (the shared
[capture conventions](../README.md)). The version check and each case then
run in a new subdirectory of their own there, which the probe leaves in place.
Without it, each runs in a temporary directory that is removed afterwards.
The probe gained the option after the runs above, which ran without it, as
the probe still does when the option is absent. They were not repeated.

## Console close (1.3.0, 1.6.0, 1.6.1, and 1.8.0, Windows, 2026-12-08)

Pi's changelog says closing the console window or terminal tab on Windows
skipped `session_shutdown` until 1.6.1, and that 1.8.0 also shuts down when
the terminal goes away without SIGHUP. `probe-console-close.mjs` starts the
interactive TUI as `node <package>/dist/bundle/cli.js` under a ConPTY with
the passive tee and `--no-session`, waits for `session_start`, then closes
the pseudoconsole and nothing else. node-pty's `kill()` also terminates
every console process, which no terminal does when a tab closes; closing the
pseudoconsole is what a terminal host does. No prompt is sent. A run whose
session never started, or whose pi was still running 10 s after the close,
writes no result and makes the probe exit 1.

| Build | Exit after the close | `session_shutdown` |
|---|---|---|
| 1.3.0 | code 1, about 100 ms | none |
| 1.6.0 | code 1, about 100 ms | none |
| 1.6.1 | code 0, 1.06 s and 0.15 s in two runs | `{reason: "quit"}` |
| 1.8.0 | code 0, about 150 ms | `{reason: "quit"}` |

Each build was run twice, the second time with the stricter probe above
(and 1.6.1's prefix given as a relative path); both runs agreed.

So `session.end` fires on a Windows terminal close from 1.6.1 with reason
`quit`, and not on the reference build 1.3.0. The 1.8.0 path for a terminal
that goes away without a close event (exit 129 per the changelog) was not
exercised, and neither was a real console window.

Reproduce from the repository root after `pnpm run bundle`, with
`HKN_PI_SCRATCH_ROOT` set, naming each `npm install --prefix` directory under
it ([scratch installs](#scratch-installs)):

```powershell
node --experimental-strip-types .capture/pi/probe-console-close.mjs <prefix-1.3.0> <prefix-1.8.0> [--scratch <dir>]
```

`--scratch <dir>` names the folder pi runs in (the shared
[capture conventions](../README.md)). Each build then runs in a new
subdirectory of its own there, which the probe leaves in place. Without it,
each runs in a temporary directory that is removed afterwards. The probe
gained the option after the runs above, which ran without it, as the probe
still does when the option is absent. They were not repeated.

## Prevention after an incomplete or stale run (0.84.4, 1.3.0, 1.8.0, Windows, 2026-12-09)

Question: when a `turn.stop` hook prevents the stop, does the generated
extension restart a run that the user cancelled or that failed? Does a
prevention decided for one run reach a later one?

`probe-abort-prevent.mjs` builds the generated extension with Pi playback's
hook. The hook prevents the first stop of a session (`prevent-stop-once`); in
the `stale-*` cases it first waits 2 s (`slow-stop`), and the probe acts while
it waits. The extension loads as project delivery, with these alongside it:

- the passive tee;
- an observer that logs each run's own events (`agent_start`, `message_end`,
  `agent_end`, `agent_settled` with `isIdle()` and the branch tip) and offers a
  `/hkn-tree` command that calls `navigateTree`;
- `hkn_wait`, a tool that returns only when pi aborts it.

pi then runs against a loopback chat server. Each case ran in a disposable
home, agent directory, and project, with no inherited `PI_*` variable. Each
build was a scratch install, started from its own `bin.pi` entry
(`isolated-pi.mjs`). No model provider was contacted.

The evidence is `abort-prevent-evidence/<phase>-<revision>/<version>.json`.
Each file is one redacted summary per build: for every case, the model
requests, `turn.stop` dispatches, persisted messages, and observer events,
plus the digest of the generated extension the build ran. For each phase the
probe checked that the working tree's extension sources equalled the revision
it names:

- `before-1e2e250b`: master, which posted every prevention.
- `reviewed-7cc96914`: withheld after an `aborted` flag or an `aborted` or
  `error` branch tip, read when posting.
- `after-0949b3db`: judges the run by its own events when the settle arrives,
  refuses `preventStop` in dispatch for an incomplete run, and posts only
  while pi still holds the settled run.
- `reviewed-5e47d9ef`: as `0949b3db`, and also refuses a settle with no
  assistant message since the previous one. `held-settles` was added here.
- `after-9496b4eb`: attributes each settle to its run and refuses it when no
  run is open, or more than one is.

Model requests per case, on 0.84.4 / 1.3.0 / 1.8.0, by revision. A request
beyond the run's own means pi ran a continuation; "-" means not run:

| Case | The run | `1e2e250b` | `7cc96914` | `0949b3db` | `5e47d9ef` | `9496b4eb` |
|---|---|---|---|---|---|---|
| `control` | answered | 2 2 2 | 2 2 2 | 2 2 2 | 2 2 2 | 2 2 2 |
| `rpc-abort` | RPC `abort` while the request is held | 2 2 2 | 1 1 1 | 1 1 1 | 1 1 1 | 1 1 1 |
| `tui-esc` | Esc in the TUI (ConPTY) while the request is held | 2 2 2 | 1 1 1 | 1 1 1 | 1 1 1 | 1 1 1 |
| `rpc-abort-tool` | the model calls `hkn_wait`; RPC `abort` while it runs | 2 2 2 | 1 1 1 | 1 1 1 | 1 1 1 | 1 1 1 |
| `rpc-error` | HTTP 400, not retried | 2 2 2 | 1 1 1 | 1 1 1 | 1 1 1 | 1 1 1 |
| `rpc-retry-abort` | HTTP 503, then `abort_retry` in the backoff | 2 2 2 | 1 1 1 | 1 1 1 | 1 1 1 | 1 1 1 |
| `rpc-retry-exhausted` | HTTP 503 on the attempt and its one retry | 3 3 3 | 2 2 2 | 2 2 2 | 2 2 2 | 2 2 2 |
| `queued-bash-abort` | RPC `bash` while the request is held, then `abort` | 2 2 2 | 2 1 1 | 1 1 1 | 1 1 1 | 1 1 1 |
| `queued-bash-error` | RPC `bash` while the request is held, then HTTP 400 | 2 2 2 | 2 2 2 | 1 1 1 | 1 1 1 | 1 1 1 |
| `stale-prompt` | answered; a new prompt while the stop hook waits | 3 3 3 | 3 3 3 | 2 3 3 | 2 3 3 | 2 3 3 |
| `stale-error` | HTTP 400; a new prompt while the stop hook waits | 3 3 3 | 3 2 2 | 2 2 2 | 2 2 2 | 2 2 2 |
| `stale-tree` | answered; `/hkn-tree` while the stop hook waits | 2 2 2 | 2 2 2 | 1 2 2 | 1 2 2 | 1 2 2 |
| `stale-session` | answered; `new_session` while the stop hook waits | 1 1 1 | 1 1 1 | 1 1 1 | 1 1 1 | 1 1 1 |
| `held-settles` | HTTP 400; an earlier project extension holds both settles (2 s, 3 s) while a second prompt runs | - | - | - | 3 2 2 | 2 2 2 |

In `held-settles`, the holding extension sorts before the generated one in
`.pi/extensions`; pi loads that directory in directory order and before `-e`
paths (installed loader, schema-derived).

- **0.84.4 at `5e47d9ef`.** The generated extension judged the failed run's
  settle, released after run 2's reply, by that reply, and continued the run.
- **0.84.4 at `9496b4eb`.** Two runs were open when the first settle arrived,
  so both settles were refused.
- **1.3.0 and 1.8.0.** pi held the prompt, so there was no overlap.
`turn.stop` was dispatched once per settle in every case and phase. In
`control`, the continuation's `agent_start` arrived 0 to 10 ms after the
first settle.

What the observer showed, on every build unless named:

- **A queued shell result follows the run's outcome.** In `queued-bash-*`,
  pi appended the RPC `bash` result as a `bashExecution` message after the
  run's last assistant message and before `agent_settled`, so the branch tip
  at the settle was `bashExecution`. No `message_end` reported it, and
  `agent_end` did not list it. The reviewed guard therefore restarted the
  0.84.4 abort, which carries no flag, and the failed request on every build,
  which settles with `aborted: false`.
- **The run's own events carry the outcome.** `message_end` reported every
  assistant message, including the `aborted` and `error` ones. `agent_start`
  fired for each attempt: `rpc-retry-exhausted` had two.
- **A tool abort ends differently by build.** It ended on an `error` assistant
  message on 0.84.4 and 1.3.0, and on an `aborted` one on 1.8.0. 1.x flagged
  it `aborted: true`.
- **pi reported itself idle at every settle** (`isIdle()` true), before its
  extension handlers had returned.
- **0.84.4 acts at once while a stop hook waits.** A new prompt started its
  run within 30 ms of the first settle. In `stale-error`, the reviewed guard
  read that run's `stop` tip and restarted the earlier failed run. Navigation
  and `new_session` also ran during the hook.
- **1.3.0 and 1.8.0 wait.** They hold a prompt, including an extension
  command, that arrives while `agent_settled` handlers run, and they also hold
  a `sendMessage({triggerTurn: true})` made during them. Both run afterwards,
  in arrival order: the new prompt's run began just after the hook resumed,
  and the continuation followed that run. The installed `AgentSession` queues
  both in `_deferredSettledActions` (schema-derived). `new_session` was not
  held.
- **A continuation posted after `new_session` replaced the session never ran**,
  in any phase. When `new_session` ran during the first settle, stdout carried
  no `agent_settled` row for it, so the probe waits on the observer.
- Once the TUI is killed, node-pty's console-list helper can print
  "AttachConsole failed". The record has already been written by then.

Consequence (`packages/adapter-pi/src/settle.ts`, `shim.ts`):

- **Judging the run.** The shim follows runs when a `turn.stop` hook declares
  `turn.stop.prevent`.
  - A run opens at the `agent_start` after a `before_agent_start`, or at an
    `agent_start` when none is open. Another `agent_start` while one is open
    is a retry of it and clears its outcome.
  - Each assistant `message_end` sets the newest open run's outcome.
  - `agent_settled` claims the oldest open run before any hook runs. The run
    is incomplete when it is flagged `aborted` or its last assistant message
    stopped on `aborted` or `error`. The branch is not read for this.
  - A settle is unattributed when no run is open, or when more than one is:
    the late and out-of-order deliveries of `late-settle`, `held-both` and
    `held-settles` ("Settle delivery and held continuations"). So is every
    settle after it until those runs have settled.
- **Refusing.** For an incomplete or unattributed run, `validateEffect`
  refuses `preventStop` as an HN401 before it can end the dispatch, so the
  hooks after it still run and nothing is posted. A completed run's
  `preventStop` still ends the dispatch.
- **Posting.** After the hooks, the shim posts only if no run started, pi is
  idle, the session id is unchanged, and the settled leaf is still on the
  branch. A read that throws counts as a change.
- **The residual, on 1.x.** A prompt or command sent during the hooks is
  invisible when the shim posts. pi runs it first and the continuation after
  it (`stale-prompt` and `stale-tree` on 1.3.0 and 1.8.0), even when that run
  was cancelled or failed, and nothing can withdraw the continuation then
  ("Settle delivery and held continuations"). So `turn.stop.prevent` is rated
  `approximate` on `>=1 <2`. It is approximate on `>=0.84 <1` too, where a run
  another extension starts cannot be told from a retry of a held stop's run
  (`held-triggered`). On both lines, under the default minimum fidelity (`emulated`),
  a hook that requires it fails the build with HN201, and one that declares it
  optional finds it unavailable at runtime. `targets.pi.compatibility:
  { minimum: "approximate" }` accepts the gap. TUI `/tree` calls
  `navigateTree` directly rather than through `prompt()` (schema-derived), so
  it is not held, and the branch check sees it.

`turn.stop` is still dispatched for incomplete runs. Narrowing which runs it
covers changes the semantic model, and is left to an ADR. Pi playback repeats
the RPC cases on every lane, three at a time, with a 2.5 s watch.

Reproduce from the repository root after `pnpm run bundle`, with
`HKN_PI_SCRATCH_ROOT`, `HKN_PI_BINARY`, and `HKN_PI_EXPECTED_VERSION`
naming a scratch build:

```sh
node --experimental-strip-types .capture/pi/probe-abort-prevent.mjs --phase <phase> [--revision <rev>] [case...] [--scratch <dir>]
```

The probe refuses to run unless the extension's sources in the working tree
equal `<rev>` (default `HEAD`). For an earlier phase, check out that
revision's `packages/*/src` files (removing files it lacks), bundle, and pass
`--revision`. A run of every case writes a redacted summary to
`abort-prevent-evidence/<phase>-<rev>/<version>.json` and will not replace
one. A run of named cases only prints its records.

`--scratch <dir>` names the folder pi runs in (the shared
[capture conventions](../README.md)). The version check, the extension build
and each case then run in a new subdirectory of their own there, which the
probe leaves in place. Without it, each runs in a temporary directory that is
removed afterwards. The probe also now sets every variable it gives pi
(`HKN_CAPTURE_DIR`, `HKN_PI_PROBE`, `HKN_OBSERVE_FILE`, `HKN_HOLDS` and the
`HOOKNOSTIC_PLAYBACK_*` settings) through `isolatedPiEnvironment`, which
first removes every inherited spelling of each, where it used to spread the
environment and set them after it. Both changes came after the runs above,
which ran without the option and with the earlier environment. They were not
repeated.

## Settle delivery and held continuations (0.84.4, 1.3.0, 1.8.0, Windows, 2026-12-09)

`probe-settle-delivery.mjs` drives plain pi in RPC mode against the loopback
chat server, with no generated extension. It uses the same isolation as the
other probes. The evidence is one redacted summary per build in
`settle-delivery-evidence/<version>.json`.

**Can a later extension tell which run a settle ends?** A holding extension
loads before a later one. The later one logs what it is handed:
`before_agent_start`, `agent_start`, each assistant `message_end`, and
`agent_settled` with `isIdle()` and the branch tip.

| Case | What happens | 0.84.4 | 1.3.0 and 1.8.0 |
|---|---|---|---|
| `late-settle` | The first settle is held 2 s; a second prompt is sent meanwhile | The second prompt ran at once, and its run's settle reached the later extension first (+76 ms). Run 1's followed after the release (+2049 ms) | pi held the prompt until the handlers returned, so the settles came in order |
| `held-both` | The first settle is held 2 s and the second 3 s; a second prompt is sent meanwhile | Both runs' `before_agent_start`, `agent_start` and `message_end` came first. Then run 1's settle arrived, after run 2's reply (+2039 ms), and run 2's settle last. Both settles saw run 2's reply at the tip | In order |
| `held-triggered` | A third extension, loaded first, continues the first run at once with `sendMessage({triggerTurn: true})`; the first settle is held 2 s | The continuation's `agent_start` came with no `before_agent_start`, exactly as a retry's does, and its settle arrived before the held one | In order; the continuation fired `before_agent_start` (`messageType: "custom"`) after run 1's settle |

0.84.4 has no retry event for extensions; its `ExtensionEvent` types list none
(schema-derived). So on 0.84.4 a later extension cannot always tell which run
a settle ends:

- **Overlapping prompts are detectable.** Each prompt fires its own
  `before_agent_start`, so two runs are seen to be open when a settle arrives.
- **A run another extension starts is not.** It looks like a retry of the run
  whose settle is still held.

`isIdle()` was true at every settle.
**Can an extension drop a continuation that pi 1.x held behind another
prompt?** The extension holds the first settle for 2 s and the probe sends a
second prompt meanwhile. The extension then posts a hidden continuation
(`sendMessage({triggerTurn: true})`), and when that run starts it either does
nothing (`none`, and `none-fail`, where the second prompt's request fails),
throws from the continuation's `before_agent_start` (`throw`), or calls
`ctx.abort()` there (`abort-before`) or at the following `agent_start`
(`abort-start`). A third prompt follows.

| Case | 1.3.0 and 1.8.0 |
|---|---|
| `none` | The second prompt's run, then the continuation's, with a model request |
| `none-fail` | The same: the continuation ran after the failed intervening run |
| `throw` | pi reported an `extension_error` and ran the continuation anyway |
| `abort-before`, `abort-start` | No model request for the continuation, but pi recorded an assistant message for it (`error` on 1.3.0, `aborted` on 1.8.0) and settled it `aborted: true`. The third prompt's request still carried the hidden continuation to the model |

`before_agent_start` results carry only `message` and `systemPrompt`, and
the runner catches a handler's throw (installed 1.3.0 and 1.8.0 types and
`ExtensionRunner.emitBeforeAgentStart`, schema-derived). On 0.84.4 the
second prompt ran at once and the continuation followed it. No
`before_agent_start` fired for the continuation, so none of the modes could
act.

Consequence: once pi 1.x holds a continuation behind another prompt, no
extension can withdraw it. Aborting it only replaces its run with an aborted
one, and leaves its message in the model's context for the user's next turn.
The shim therefore does not try, and `turn.stop.prevent` is rated
`approximate` on `>=1 <2`. The 0.84 line holds nothing behind the stop hooks,
but it cannot always say which run a stop ends. Overlapping prompts are
detected, and their stops are refused as unattributed ("Prevention after an
incomplete or stale run"). A run another extension starts looks like a retry,
so `turn.stop.prevent` is `approximate` on `>=0.84 <1` too.

Reproduce from the repository root after `pnpm run bundle`, with the
scratch-build variables above:

```sh
node --experimental-strip-types .capture/pi/probe-settle-delivery.mjs [case...] [--scratch <dir>]
```

A run of every case writes `settle-delivery-evidence/<version>.json` and will
not replace one. A run of named cases only prints.

`--scratch <dir>` names the folder pi runs in (the shared
[capture conventions](../README.md)). The version check and each case then
run in a new subdirectory of their own there, which the probe leaves in
place. Without it, each runs in a temporary directory that is removed
afterwards. The probe also now sets `HKN_LOG`, `HKN_MODE` and `HKN_HOLDS`
through `isolatedPiEnvironment`, which first removes every inherited spelling
of each, where it used to spread the environment and set them after it. Both
changes came after the runs above, which ran without the option and with the
earlier environment. They were not repeated.

## Captured facts (pi 0.84.4, Windows, 2026-09-27)

All "verified by effect" claims below were observed as changes in model
behavior or session artifacts, never by absence of harness errors.

| Channel | Claim | Evidence class |
|---|---|---|
| Extension loading | discovery loads `*.ts`/`*.js` only from project `.pi/extensions/` and global `<agentDir>/extensions/`, one level deep (no `.mjs`) | schema-derived (loader.js source) + captured (extension loaded via `-e`) |
| `session_start` | payload `{type, reason: "startup"\|"reload"\|"new"\|"resume"\|"fork", previousSessionFile?}` | captured |
| `input` | The corrected single-prompt print-mode run delivered one event with the complete prompt. `{action: "handled"}` on that event suppressed the turn before `before_agent_start` and model traffic. The earlier per-token observation came from shell-split CLI arguments. This is a pre-turn input channel; a portable `prompt.before.block` mapping has not been validated across modes | captured + verified by effect |
| `before_agent_start` | payload `{prompt, systemPrompt, systemPromptOptions, images?}`; result `{message?, systemPrompt?}` — injected system prompt was quoted verbatim by the model; injected message rode along | captured + verified by effect |
| `context` | payload `{messages}` (deep copy); result `{messages}` **replaces** — injected marker message quoted verbatim by the model | captured + verified by effect |
| `tool_call` | payload `{type, toolCallId, toolName, input}`; result `{block?, reason?, terminate?}`. Block verified: model reported the block reason, tool never ran. `terminate` (batch early-stop hint) not yet probed | captured + verified by effect |
| `tool_call` input rewrite | **in-place mutation** of `event.input` (doc-comment confirmed: "Mutate it in place… No re-validation is performed after mutation"); the mutated command executed instead of the requested one. Reassignment not tested — treat mutation as the only sanctioned channel | captured + verified by effect |
| `tool_result` | payload `{type, toolCallId, toolName, input, content, isError, usage?, details}`; result `{content?, details?, isError?, usage?}` replaces. Verified: model saw the replaced content while the real command output was observable only via side channel | captured + verified by effect |
| `tool_execution_start/update/end` | observability-only events (`tool_execution_start` carries `args`; `tool_execution_end` carries `result` and `isError`); no result-type channels | captured |
| `turn_start`/`turn_end` | `{turnIndex, timestamp}` / `{turnIndex, message, toolResults}` | captured |
| `agent_start`/`agent_end`/`agent_settled` | `{type}` / `{messages}` / `{type}` | captured |
| `session_before_compact` | rich payload `{preparation, branchEntries, customInstructions?, reason, willRetry, signal}`; result `{cancel: true}` verified to suppress compaction (following event was `session_compact_failed` with `aborted: true`) | captured + verified by effect |
| `session_compact_failed` | `{reason, errorMessage?, aborted, willRetry, fromExtension}` | captured |
| `session_shutdown` | `{reason: "quit"\|"reload"\|"new"\|"resume"\|"fork", targetSessionFile?}` | captured |
| preventStop channel | `pi.sendMessage({...}, {triggerTurn: true})` from `agent_settled` is the turn.stop posting equivalent. This row first cited two `agent_start` events, which came from the shell-split launcher and show no continuation. With the prompt intact, the continuation's request carried the reason over RPC and in the TUI, and print mode exited first ([Stop prevention on 0.84.4](#stop-prevention-on-0844-windows-2026-12-09)) | verified by effect (2026-12-09) |
| notify channel | `ctx.ui.notify` is TUI/RPC-only; in print mode (`hasUI: false`) it is a safe no-op (verified: session ran clean, no artifact) | captured + verified by effect |
| Tool shapes | `bash`/`powershell` `{command, timeout?}` (no cwd key); `read` `{path, offset?, limit?}`; `write` `{path, content}`; `edit` `{path, edits: [{oldText, newText}]}`; `grep` `{pattern, path?, glob?, ignoreCase?, literal?, context?, limit?}`; `find` `{pattern, path?, limit?}`; `ls` `{path?, limit?}` | schema-derived (tools type defs) + captured (bash, powershell, write) |
| Stale ctx | after compaction reload/session replacement, captured `ctx` is **stale** — using it logs "Extension error … ctx is stale". The shim must never cache ctx across such boundaries | captured (twice) |
| Permission channel | **none exists** in the extension event surface (0.84.4 types enumerate all events; no permission event) | schema-derived |
| Native MCP | **none** in the harness; MCP arrives via third-party extensions (the capture environment had `npm:pi-mcp-adapter` and `npm:pi-subagents` globally installed, which added `mcp`/`mcpScript`/`subagent` tools to the system prompt — environment contamination noted, not a harness fact) | schema-derived + captured (system prompt) |
| pi packages | `package.json` `"pi"` manifest declares `extensions`, `skills`, `prompts`, `themes` (globs supported); `pi install -l <path>` writes a path reference to project `.pi/settings.json` (requires `--approve` on untrusted projects); installed package's extension **and** skill both load (verified: marker file written; skill answered "package-skill-loaded-ok") | captured + verified by effect |
| Skills | native Agent Skills standard: `SKILL.md` + frontmatter `name`/`description`, XML prompt injection, name falls back to directory name | schema-derived (skills.js source) + captured (behavior) |

## Fixture curation

`fixtures/pi/1.3/` holds the reference build's curated cases, and
`fixtures/pi/0.84/` those of the `>=0.84 <1` line (input = shim invocation
shape `{event, ctx: {cwd, mode}}`), redacted per the harness-capture skill.
Each directory's README holds its provenance table.

## Reproduce

### Free drift capture

After bundling the repository, run:

```sh
node scripts/drive-capture-session.mjs pi --transport playback
node scripts/drive-capture-session.mjs pi --transport playback --pi-tool powershell --scratch .capture/pi/scratch/powershell-playback
```

This starts a loopback model server, loads the tee in passive mode, and drives
one bash exchange in a fresh temporary project with an isolated Pi agent home.
The generated command writes `hooknostic-original` to `hooknostic-tool.txt`;
this driver captures native events and does not load the hook-rewriting plugin.
Raw JSONL stays in `<scratch>/captured`, and unwrapped `{event, ctx}` records
are compared with the committed fixtures. `--scratch <directory>` selects a
scratch workspace; each run replaces that workspace's capture output.

The 2026-09-27 reference run established the isolated
`before-agent-start-isolated` fixture. The original prompt fixture includes
user-installed MCP/subagent tool snippets and repository skills/context files;
the isolated fixture has neither. Both shapes remain evidence, rather than
ignoring those fields in the comparator. Unmapped tee events are diagnostic
only, and compaction/write/error variants not driven by this scenario are
reported as not exercised. `--pi-tool powershell` forces the alternate tool;
the generic bash comparator then reports expected differences while the raw
payloads remain available for curation. The `--transport llm` driver uses a
local credential-isolating OpenAI-compatible proxy. A loopback proxy test
verified the wiring and a failed-proxy test verified exit 5; a paid run
through this route has not been performed. The direct live-provider check
below is separate from that automation route.

### Halogen Qwen live-provider check (2026-09-27)

Pi 0.84.4 on Windows was driven directly with
`halogen-qwen3.8-flash-next` through Halogen's OpenAI-compatible chat-completions
endpoint, using the owner's configured provider credential. This replaces the
requested Ollama Cloud run, which was not attempted after the owner reported
its usage limit. Model/provider identity is execution provenance only.

Method: use a fresh temporary project and isolated `PI_CODING_AGENT_DIR`, load
`hooknostic-capture.ts` with `HKN_PI_PROBE=tee`, and select the configured model
with `--thinking low --approve --no-session -p`. A loopback proxy held the
upstream credential; Pi received a dummy local key and a minimal environment.
The Pi model used `openai-completions`, a 262144-token context window, a
4096-token output cap, `supportsDeveloperRole: false`,
`supportsReasoningEffort: true`, and `supportsStore: false`. The prompt was:

> Use bash exactly once to run: echo hooknostic-paid-drift. Then reply DONE.
> Do not inspect files or run other commands.

Observed results:

- Two streamed model requests returned HTTP 200 with `reasoning_effort: low`.
- Exactly one `bash` call executed `echo hooknostic-paid-drift`; its
  `tool_result` had `isError: false` and text `hooknostic-paid-drift\n`.
- Pi exited 0, printed `DONE`, and emitted no stderr.
- Unwrapped native captures compared **clean** against `fixtures/pi/0.84`,
  including all expected prompt, context, bash, settled, and session events.
- Compaction, write-tool, and tool-error variants were not exercised. The tee
  was passive; this does not establish block/rewrite effects or the scheduled
  `--transport llm` route.

The local run summary is in ignored `scratch/halogen-check-result.json`; raw
JSONL remains in the temporary capture directory named there. No credential
is stored in either the summary or committed evidence. The observed shapes
already match existing fixtures, so no new shape or capability is claimed.

### Model-backed probes

Run `pnpm run bundle` first; the capture driver uses the repository's Pi
playback launcher to preserve CLI arguments on Windows.

```
node --experimental-strip-types .capture/pi/run-capture.mjs tee             # passive capture
node --experimental-strip-types .capture/pi/run-capture.mjs block-bash      # tool_call block probe
node --experimental-strip-types .capture/pi/run-capture.mjs mutate-input     # in-place input rewrite probe
node --experimental-strip-types .capture/pi/run-capture.mjs replace-output  # tool_result replace probe
node --experimental-strip-types .capture/pi/run-capture.mjs inject-before-agent
node --experimental-strip-types .capture/pi/run-capture.mjs input-handled   # prompt suppression probe
node --experimental-strip-types .capture/pi/run-capture.mjs compact-cancel  # compaction cancel probe
node --experimental-strip-types .capture/pi/run-capture.mjs prevent-stop   # agent_settled turn-injection probe
node .capture/pi/make-fixtures.mjs               # regenerate fixtures (redacting)
```

Package-route probe: install `scratch/hkn-probe-package` into
`scratch/pkg-test` with `PI_CODING_AGENT_DIR=scratch/pi-home pi install -l
--approve <pkg>`, then run a session there with `--approve`.

## Not established by these sessions

- `tool_call` result `terminate` field behavior (batch early-stop) — not probed.
- `message_end` message replacement, `user_bash` operations override,
  `before_provider_request` payload replacement, `context` messages
  replacement — channels exist per types; behavior not probed.
- Reassignment (vs in-place mutation) of `event.input` — types say mutation;
  reassignment untested.
- Whether `session_start` fires twice per run — observed duplicates were
  artifacts of two probe extensions being loaded in one session (`-e` twice
  with the same file loads it once; the duplicates came from earlier runs
  appending to the same capture dir). Fresh clean runs show exactly one
  `session_start` per session.
- Whether `input` `{action: "handled"}` provides the same suppression in
  interactive and RPC modes. The single-prompt print-mode probe succeeded;
  `prompt.before.block` remains unrated until the portable mapping is verified.
- `notify` (user-facing): `ctx.ui.notify` verified to be a safe no-op in
  print mode (`hasUI: false`). Rendering from `session_start` in the TUI and
  in RPC is covered by [session-start notices](#session-start-notices-130-and-140-windows-2026-10-30).
  Notify from other events is not probed.

## Runner changes after these observations (2026-12)

The runner's source changed after the observations committed here were
recorded, and they were not captured again. `run-capture.mjs` now needs a capture profile (`HKN_PI_CAPTURE_PROFILE`)
and runs Pi on a disposable copy of it, in a home of its own; the sessions
recorded here ran on the account's `~/.pi/agent` and home. It also refuses
to replace earlier records. The probes' prompts and the tee are unchanged.

**Session markers (2026-12-11).** `isolatedPiEnvironment` (and so
`teeEnvironment` and `isolatedPiVersion`) now removes an enclosing agent
session's `AI_AGENT` and `TRACEPARENT`, and so does `probe-features.mjs`'s own
session environment. Before then, `probe-console-close.mjs`,
`probe-tool-failures.mjs`, `probe-settle-delivery.mjs` and `probe-features.mjs`
removed neither, and `probe-session-start-notice.mjs` removed `AI_AGENT` from
its sessions (`deleteClaudeNames`, which now also removes `TRACEPARENT`) but
neither from its `--version` read. So in those probes' recorded runs an
inherited `TRACEPARENT`, and outside `probe-session-start-notice.mjs`'s
sessions an inherited `AI_AGENT`, would have reached pi had the shell set it;
the records do not say whether either was set. This change leaves
`run-capture.mjs`, `probe-abort-prevent.mjs`, `probe-completion.mjs` and
`probe-sessions.mjs` as they were: they start pi through a launch
(`scripts/isolated-launch.mjs`) or `withoutSecrets`, which remove both. The
observations are unchanged; nothing was recaptured.

**Feature probe launch (2026-12-13).** `probe-features.mjs` now starts pi,
its package installs included, in a launch of each session's run folder
(`feature-launch.mjs`, `scripts/isolated-launch.mjs`). Each start's
environment is built and checked there. The tee's record folder
`<root>/captured` is one of the launch's own locations, checked where it
resolves at each start.

The `--version` read runs in a feature launch of a fresh folder of its own
(`featureVersion`): its agent and work folders are made first, and it keeps
`PI_OFFLINE=1` and `PI_SKIP_VERSION_CHECK=1` as it always had. The feature
sessions and their local installs leave both unset, as before.

pi's home is still the run folder and its agent folder `<root>/agent`. What
changed:

- Application data, temp, git config and XDG folders are now the launch's
  own. Before, they were inherited from the account: the account's
  `%APPDATA%`, temporary folder and global git configuration reached pi.
- The GIT_*, NODE_*, proxy and XDG_* families, record folders and every
  credential shape go too, not only PI_* and the named credentials.
- A PATH a shell case sets now replaces every inherited spelling. Before, on
  Windows, the case's `PATH` could sit beside the inherited `Path`, and a
  child read either.

Every observation the probe recorded under `captured-features/` and
`feature-evidence/` predates this layout: the shell and file cases, the skill
routes and states, and the turn fields alike, since all ran in the same
session launch. None was re-run. A re-run is a new capture, and the
`powershell-windows` and `powershell-pwsh` cases may resolve their shell
differently.
