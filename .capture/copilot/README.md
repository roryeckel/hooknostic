# GitHub Copilot CLI capture project

Capture questions, method, and observations for `@hooknostic/adapter-copilot`,
against **GitHub Copilot CLI 1.0.101** on 2026-10-20. Fixtures live in
`fixtures/copilot/1.0/`; the profile is the normative home for every capability
claim.

## Environment

|  |  |
| --- | --- |
| Harness | `copilot` 1.0.101 (`@github/copilot`, native binary package per platform) |
| Windows host | Windows 11, Node 24.20.0, Windows PowerShell 5.1 |
| Linux host | Debian `node:24-bookworm` container, Node 24, `/usr/bin/bash` |
| Model | `halogen-qwen3.8-flash-next` through the owner's OpenAI-compatible BYOK endpoint |
| Isolation | a scratch git repository per probe, outside this checkout; `COPILOT_HOME` inside that scratch |

Model/provider identity is execution provenance only; it does not upgrade any
payload claim. No credential appears in a capture: the provider key was supplied
through the environment (`COPILOT_PROVIDER_API_KEY`), and hook payloads do not
carry it.

### Account isolation

Every Copilot process the Node runners here start is isolated, `--version`
and their helpers (`git`, a loopback server) included. The shell probes
(`claude-settings-probe.sh`, `workspace-probe.sh`,
`foreign-components-probe.sh`, `linux-capture.sh`) start Copilot directly,
in the disposable containers their headers name, and are not covered here. Each run makes a folder of its own
and starts everything in a Copilot launch of it (`isolation.mjs`:
`copilotLaunch` and `copilotEnvironment`, on `scripts/isolated-launch.mjs`'s
shared launch, as the drift driver's Copilot drives). So nothing inherited
reaches the process: no home, application data, temp or XDG directory, no
`COPILOT_*` or `GH_*` setting, no `GITHUB_SERVER_URL` or `GITHUB_API_URL`, and
no credential. The launch's own home (`HOME`, `USERPROFILE`, `APPDATA`,
`LOCALAPPDATA`), temp, git configuration and XDG folders lie in `<run>/tmp`,
beside the git project, never in it. `COPILOT_HOME` is private too, and stays
where each probe has always had it: `project/.copilot-home` for the probes
that read their session logs there, `<run>/copilot-home` for the surface and
session-start probes. Each start's environment is built and checked as it
starts: its working folder and every home, state and record location must lie
in the run's folder, or it does not start. A probe that drives a real provider
(`probe.mjs`, `transport-probe.mjs`, `project-transport-probe.mjs`,
`interactive-skill-probe.mjs`, `interactive-compact-probe.mjs`,
`installed-plugin-probe.mjs`, `stop-transcript-provider-probe.mjs`,
`interactive-approval-probe.mjs` without
`--loopback`) gets only the variables named with `--pass NAME`, for example
`--pass COPILOT_GITHUB_TOKEN` or the `COPILOT_PROVIDER_*` set of a BYOK
endpoint. The run's home holds no login, so a run without `--pass` has
no provider.

**Known limit: a stored GitHub login on Windows.** The scratch homes do not
keep Copilot away from every login on the machine. On 2026-12-11, on Windows,
the loopback runs of `interactive-approval-probe.mjs` (1.0.106, 1.0.110) and
`surface-probe.mjs tools call-ids` (1.0.108) logged
`Signed in to https://github.com as <account>` or a managed-settings fetch for
the account. No `GH_*`, `GITHUB_*` or Copilot token variable was set, so
Copilot found a stored login outside its home folders, probably in Windows
Credential Manager (not confirmed). Copilot was signed in to the account
through a stored login, and fetched its managed-settings policy (empty). Every
model request went to the local playback model; no Copilot model credit was
spent. From then on, local Copilot runs happen only under a Windows user with
no stored login; check each run's Copilot process log
(`<COPILOT_HOME>/logs/process-*.log`) and require that `Signed in to` does not
appear. CI runners hold no stored login.

On 2026-12-13 the probes ran that way, as a separate local Windows user with
no stored login: no kept log has a sign-in or an account or policy fetch
([Runs without a stored login](#runs-without-a-stored-login-2026-12-13)).

On 2026-12-15, at the owner's direction, the `patch-rewrite` runs took
another route: they ran as the user with the stored login, with every Copilot
start in offline mode (`COPILOT_OFFLINE=true`). Each session's process log was
still checked before its result was used. All 104 sessions' logs reported
offline mode and no authenticated GitHub host, and none showed a sign-in or an
account or policy fetch
([Rewriting `apply_patch`](#rewriting-apply_patch-patch-rewrite)).

The playback lane and the drift drive now start every Copilot process that
way (`playbackLaunch`, checked by `assertPlaybackLaunch`; `docs/testing.md`,
"A stored GitHub login"). The runners in this folder do not, apart from
`patch-rewrite`, `stop-transcript-probe.mjs` and
`stop-transcript-provider-probe.mjs`, so the rule above still holds for them.

The runners that drive a terminal (`surface-probe-pty.mjs`,
`session-start-notify-pty.mjs`, the interactive approval, compact and
skill probes, and `stop-transcript-probe.mjs` for its `tui` cases) own none
themselves. A host process of its own, the shared one
(`scripts/pty-host.mjs`, started by `startPtyHost` in
`scripts/pty-process.mjs`) with the session's checked environment in its
folder, owns the terminal and talks to the runner over IPC. So node-pty's
Windows teardown helper, which node-pty forks with no options, inherits
those, not the runner's. The recorded runs created their terminals in the
runner, except the stop-transcript `tui` runs, which used the host. On macOS the host first checks node-pty's `spawn-helper`, which
node-pty 1.1.0 ships without the execute bit. If it can't run, the host
refuses the session and names the fix (`docs/testing.md`, "node-pty on
macOS").

The observations committed here came from the probes as they were before this
isolation, and none was re-run. Those runs inherited the shell's environment,
except where a section below says otherwise. `HOME`, `USERPROFILE`, `APPDATA`
and any `XDG_*` directory named the account's own. So did `LOCALAPPDATA`,
except under `surface-probe.mjs` and its companions, which pointed it at a
shared scratch folder. Only `COPILOT_HOME` was private. The provider-driven
probes took their provider, `COPILOT_PROVIDER_*` or a GitHub login, from that
environment and the account's state. `probe.mjs`'s `AMBIENT_COPY` and
`transport-probe.mjs`'s `X-Probe-Ambient` expand `${USERPROFILE}`. In the
recorded runs that was the account's profile, and in a run now it is the
case's scratch home. The finding, that ambient variables expand, is the same.

**Run folders and the shared launch (2026-12-13).** The runners now start
Copilot in a Copilot launch of a run folder each run makes for itself
(`isolation.mjs`, above), not under `copilotAccountEnv`. What changed for a
run from then on:

- `probe.mjs`, `transport-probe.mjs`, `project-transport-probe.mjs`,
  `interactive-skill-probe.mjs`, `interactive-compact-probe.mjs`,
  `interactive-approval-probe.mjs` and `installed-plugin-probe.mjs` used a
  fixed folder in the temporary folder, cleared at the start of each run. Each
  now makes a new `hkn-copilot-*` folder and runs in its `project/`, so its
  path in a payload differs. `probe.mjs --keep` is gone, since nothing is
  cleared. The `*-mcp-stdio-fallback` probes' `HOOKNOSTIC_PROBE_DIR` follows
  the project.
- The account home was `.copilot-account` in the project (`account-home`
  beside `copilot-home` for the surface and session-start probes). It is now
  the launch's `<run>/tmp/home`, so `${USERPROFILE}` expands to that.
- `TEMP`, `TMP` and `TMPDIR` were inherited, the account's own temporary
  folder. They are now the launch's `<run>/tmp/tmp`, outside the project.
- On Linux and macOS, `APPDATA` and `LOCALAPPDATA` are now set, in the run's
  folder, as the shared launch sets them everywhere.
- Claude Code's `CLAUDE_CODE_GIT_BASH_PATH` no longer reaches Copilot: the
  launch removes every `CLAUDE*` name.
- `npm root -g`, to find the installed binary, still runs in a scratch home,
  now a launch of a run folder of its own (`scratchNpmRoot`) without the
  account's npm or pnpm settings, removed afterwards. Only
  `stop-prevent-probe.mjs` asks npm for the account's real prefix
  (`npmGlobalModules`), to refuse the account's global install.
- A passed or runner setting cannot replace one of the launch's own locations
  (`--pass TEMP` or `--pass HOMEPATH` is refused), a supplied state location
  such as `XDG_RUNTIME_DIR` must lie in the run's folder, and each start
  checks where the launch's folders resolve: temp redirected into the project
  through a link is refused.
- The `--version` read's folder is removed afterwards. The interrupt probe's
  and reply-surrogates' reads drop the same families as their sessions.

No observation committed here was re-run under this layout; each records the
setup its own section describes.

**Session markers (2026-12-11).** Copilot's builder (`copilotAccountEnv`,
under `isolation.mjs`) and the helper builders now remove an enclosing agent
session's `AI_AGENT` and `TRACEPARENT`, from a runner's own base too, and
`deleteClaudeNames` (`scripts/environment-names.mjs`) removes both for the
Claude Code probes here. No environment these runners used before then
removed `TRACEPARENT`. `AI_AGENT` was already removed, from this process's
environment as the module loads, by `session-start-notify.mjs` and
`surface-probe.mjs`, and so by every runner that loads one of them:
`session-start-notify-pty.mjs`, `surface-probe-pty.mjs`,
`claude-settings-probe.mjs`, and `interactive-approval-probe.mjs` under
`--loopback`. The other runners did not remove it.
`claude-mcp-fence-probe.mjs` and `claude-tolerance-probe.mjs` removed
`CLAUDE*` and `ANTHROPIC*` names only, and their `--version` reads, which had
the shell's whole environment, now get the run's filtered one. The shell
probes (`workspace-probe.sh`, `claude-settings-probe.sh`,
`foreign-components-probe.sh` and `linux-capture.sh`) removed neither marker;
since 2026-12-11 each unsets both before it starts anything. So in every run
recorded here an inherited `TRACEPARENT`, and outside the runners listed above
an inherited `AI_AGENT`, would have reached the harness had the shell set it;
the records do not say whether either was set. The observations are
unchanged; nothing was recaptured.

Capture uses `--trust-folder --allow-all-tools --disable-client-telemetry`,
because repository hooks do not load otherwise. A session left to auto-update
downloads a newer build into the shared `%LOCALAPPDATA%\copilot\pkg` cache (seen
2026-10-21: 1.0.102), after which every `copilot`, the native binary included,
starts that build. Every driver here and the playback lane pass
`--no-auto-update`; check `copilot --version` before trusting a capture. The scripts are committed so a
future build can be re-probed:

```
node .capture/copilot/probe.mjs camel-lifecycle
node .capture/copilot/probe.mjs pascal-lifecycle
node .capture/copilot/interactive-skill-probe.mjs project
node .capture/copilot/interactive-skill-probe.mjs plugin
node .capture/copilot/interactive-approval-probe.mjs allow
node .capture/copilot/interactive-approval-probe.mjs deny
node --experimental-strip-types .capture/copilot/interactive-approval-probe.mjs allow|no|esc|deny --loopback
node .capture/copilot/interactive-compact-probe.mjs [observe|block-json|block-exit2|context]
node .capture/copilot/probe.mjs hooks-malformed
node .capture/copilot/probe.mjs plugin-hooks-malformed
node .capture/copilot/probe.mjs plugin-hooks-valid-shapes
node .capture/copilot/probe.mjs plugin-mcp-stdio-fallback
node .capture/copilot/probe.mjs project-mcp-stdio-fallback
node .capture/copilot/transport-probe.mjs streamable-http
node .capture/copilot/project-transport-probe.mjs http
docker run --rm ... bash /capture/linux-capture.sh
docker run --rm ... bash /capture/workspace-probe.sh
node .capture/copilot/installed-plugin-probe.mjs          # in the Linux container
docker run --rm ... bash /capture/claude-settings-probe.sh
node --experimental-strip-types .capture/copilot/claude-settings-probe.mjs [case...]   # any OS, loopback model
node .capture/copilot/claude-tolerance-probe.mjs [claude-binary]
docker run --rm ... bash /capture/foreign-components-probe.sh
node .capture/copilot/probe.mjs mcp-permission
node .capture/copilot/claude-mcp-fence-probe.mjs [claude-binary]
node .capture/copilot/probe.mjs notification-shell-while-busy
node .capture/copilot/probe.mjs notification-background-agent
node --experimental-strip-types .capture/copilot/session-start-notify.mjs [variant...]
node --experimental-strip-types .capture/copilot/session-start-notify-pty.mjs [variant...]
node .capture/copilot/make-fixtures.mjs
node --experimental-strip-types .capture/copilot/surface-probe.mjs <mode>   # 1.0.123 re-probe, loopback model
node --experimental-strip-types .capture/copilot/surface-probe-pty.mjs <mode>   # its TUI half
COPILOT_BINARY=<build in prefix> node --experimental-strip-types .capture/copilot/stop-prevent-probe.mjs --prefix <npm prefix> --scratch <dir>   # loopback model
COPILOT_BINARY=<build in prefix> node .capture/copilot/stop-transcript-probe.mjs --prefix <npm prefix> --scratch <dir> [case...]   # loopback model, offline
node .capture/copilot/compile-stop-transcript.mjs [--replace]
docker run ... bash /workspace/.capture/copilot/stop-transcript-linux.sh prepare|run|export   # the same probe in a Linux container
COPILOT_BINARY=<build in prefix> node .capture/copilot/stop-transcript-provider-probe.mjs --prefix <npm prefix> --scratch <dir> --pass COPILOT_PROVIDER_BASE_URL,COPILOT_PROVIDER_API_KEY,... [case...]   # a real model, offline
node .capture/copilot/compile-stop-transcript-provider.mjs [--replace]
```

## Layout

- `tee.mjs` — hook command: appends stdin verbatim to `captured/<label>.jsonl`,
  optionally prints a fixed JSON answer and exits with a fixed code.
- `probe.mjs` — scratch-project driver for lifecycle, tool-shape, effect,
  skill, plugin and MCP probes. Every hook entry uses `exec`/`args`, the same
  form Hooknostic generates.
- `interactive-skill-probe.mjs` — pty driver for the interactive slash command:
  it loads `.agents/skills` or a `--plugin-dir` package, submits `/gated` or
  `/<plugin-name>:gated`, records the screen, and reads the session event log.
  It fails unless the log records `skill.invoked` with `trigger: "user-invoked"`
  and the gate, plus a user message carrying `<skill-context name="gated">`.
  `--headless` also runs the `-p` control and writes a filtered
  `headless-evidence.json`; it fails on a nonzero exit or if the log lacks the
  `skill(gated)` call and its not-found result.
- `interactive-approval-probe.mjs` — pty driver for `permissionDecision: "ask"`.
  `allow` selects Yes and requires the command to run; `no` selects No, `esc`
  presses Esc on the dialog, and `deny` (the 1.0.101 run) selects No and then
  presses Esc; each refusal requires the structured session log to record it
  with no marker file. Each run records how many model requests followed the
  answer. `--loopback` scripts the call from the loopback model, drops every
  inherited `COPILOT_*` variable and spends nothing; without it the session
  uses the environment's provider, as the 1.0.101 capture did. Every key goes
  only once the screen shows the dialog's cursor (`❯`) on the choice it
  answers (`approval-dialog.mjs`).
  - **After No and Enter**, a visible reason/feedback input takes precedence
    (`reason-prompt`). A close counts only when the session log holds the
    `permission.completed` denial of that very request and the dialog is
    gone. A title that vanishes without one is a redraw or unknown
    (`unconfirmed`), and an open dialog is `unchanged`.
  - The answer (`outcome`, `prompt`, `confirmed`, `toolCallId`) goes into
    `evidence.json`, and the screen into `after-no.txt`, the moment it is
    known. No reason is typed. A reason input stops the run with exit 4, an
    inspection result, but only when every evidence write succeeded and
    teardown was clean (a failed write is 1, a timed-out teardown 3). Anything
    else short of a confirmed close fails the run (1), and `deny`'s Esc follows
    only a confirmed close.
  - **Containment, from creation.** On Windows the command line
    (`interactive-approval-probe.mjs`, unchanged) runs the probe inside a
    named Windows Job Object before it starts anything (`job-launch.mjs`,
    `job-launch.ps1`). It uses Windows PowerShell and the Win32 API through
    Add-Type, with no added dependency:
    - the launcher creates the run already in a kill-on-close job whose only
      handle it holds: `PROC_THREAD_ATTRIBUTE_JOB_LIST` through
      `STARTUPINFOEX` (Windows 10 or later). There is no moment when the run
      is outside the job, nothing is left suspended, and nothing is assigned
      or ended by PID. The PTY host, ConPTY's console host, Copilot and
      everything they start are in the job from birth;
    - each run's job has an unguessable name (128 random bits), and the
      launcher refuses a name that already names a job (`ERROR_ALREADY_EXISTS`)
      before it changes or starts anything, so a clash can never hand the run,
      or its teardown, another job's members. The check goes by name, not by
      an inherited job handle: a handle the run held would keep the job open
      after the launcher died, defeating kill-on-close, and libuv would pass it
      to every descendant;
    - the run is a dedicated entry, `interactive-approval-inner.mjs`, which
      only the launcher starts, with `--job <name>` first. Before it loads or
      starts anything else, it checks (`job-check.ps1`) that it is in that
      named job, kill-on-close with no breakaway allowed, and exits 2
      otherwise. No setting skips the check. The probe's body,
      `interactive-approval-run.mjs`, only defines `runApproval`, so loading
      it runs nothing;
    - the job allows no breakaway. libuv's own job for a run's children nests
      inside it, and a detached child (how the PTY host starts) stays in it.
      `scripts/copilot-job-launch.test.mjs` shows both by effect on Node
      stand-in trees, and that killing the outer process, or the launcher,
      at any stage leaves no stand-in running;
    - the run gets exactly the environment the outer one had, and nothing of
      the launcher's PowerShell.
  - **Teardown** runs on every path inside the run, after the evidence writes
    even if one fails. `/exit` is sent only when the dialog is known to be
    resolved; it is never typed into an open dialog or a reason field. Then
    the terminal is killed and its exit awaited, bounded. When the run exits,
    the launcher terminates the job and requires its
    `JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses` to reach 0 within
    a bound. The outer run bounds the launcher too, and ends it past that
    bound, which closes the job and so ends the tree. Any of these timing out
    exits 3, labelled `TEARDOWN TIMED OUT`.
  - **The prompt's second Enter** goes only on positive evidence that the
    prompt is still unsubmitted: it is on the input line, not shown as a sent
    message (with its time), the input is not empty again, and no turn has
    begun. A redraw is not evidence.
  - The probe's folder is cleared with its own bounded retries (`rmSync`'s
    `maxRetries` does not retry a held folder's `EPERM` on Node 24), and a
    folder still held fails with the likely cause.
- `interactive-compact-probe.mjs` — pty driver for a manual `/compact`; it
  attaches a `preCompact` tee and captures the real payload. A mode makes the
  tee answer with a JSON block, exit 2 or `additionalContext`; the probe then
  asks the model for the context token and prints the session-event types.
- `mcp-transport-server.mjs` / `mcp-transport-runner.mjs` — a minimal loopback
  Streamable HTTP and legacy SSE MCP server, run as a child process (a
  `spawnSync` driver would block an in-process server's event loop).
- `transport-probe.mjs`, `project-transport-probe.mjs` — plugin and project
  remote MCP probes; record the URL and headers the client sent.
- `linux-capture.sh` — shell-dialect capture inside a disposable Debian
  container.
- `workspace-probe.sh` — whether `GITHUB_WORKSPACE` moves where project stdio
  MCP servers start (Linux container, no model needed).
- `claude-settings-probe.sh` — whether Copilot runs Claude Code's
  `.claude/settings*.json` hooks, in which entry forms, and which keys make it
  drop them (Linux container, no model needed).
- `claude-settings-probe.mjs` — the same question on any OS against the
  loopback model, plus the entry the Claude project integration generates
  and a `PreToolUse` pair (guarded, unguarded) observed by effect on a
  scripted shell call.
- `foreign-components-probe.sh` — which of Claude's project skills and MCP
  servers Copilot loads beside its own, which file wins, and which fences it
  honours (Linux container, no model needed).
- `claude-mcp-fence-probe.mjs` — Claude's side of a shared root `.mcp.json`:
  `cwd`, `disabledMcpjsonServers`, and Copilot's fence file.
- `claude-tolerance-probe.mjs` — the other half: whether Claude Code still
  runs an entry carrying such a key and applies the rest of the settings file.

  Since 2026-12-13 both Claude probes start Claude in a launch of their scratch
  folder (`.capture/claude-launch.mjs`). It has its own home, application data,
  temp, git and XDG folders. Its own `CLAUDE_CONFIG_DIR` is prepared as the
  loopback runners' are: onboarding done, the placeholder key approved. None of
  the host's credentials or session variables reach it. Before that, Claude ran
  with the account's own Claude configuration, so user-level settings could
  apply. The observations recorded on 2.1.238 and 2.1.306 below came from that
  older form. They were not re-run; a re-run is a new capture.

  Neither probe needs the account's configuration, but each negative needs its
  positive control to have worked in the same run:

  - in the fence probe, the unfenced `plain` server must start;
  - in the tolerance probe, the `control` variant's hook must run.

  If a future capture shows the control failing, the fenced or keyed entries'
  absence proves nothing about the fence or the key. The run is inconclusive,
  not a negative.
- `installed-plugin-probe.mjs` — installs one package three ways (a direct git
  URL, a git-hosted marketplace, `--plugin-dir`) from a loopback smart-HTTP git
  server and records the install tree, a dependency-install marker, and the
  `PLUGIN_ROOT`/`PLUGIN_DATA` a hook and a stdio server see.
- `session-start-notify.mjs` / `session-start-notify-pty.mjs` — the
  session-start notice probe, headless and TUI, against the loopback model
  (no model spend). `COPILOT_BINARY` selects the build.
- `make-fixtures.mjs` — redacts the account name to `user` and writes the
  1.0.101 input fixtures plus the native-event hints the camelCase payloads
  need. It clears the fixture directory first, so run `surface-probe.mjs
  promote` with the 1.0.123 build afterwards to restore that build's fixtures.
- `surface-probe.mjs` — the 1.0.123 re-probe against a loopback model, one
  mode per question ([Re-probe on 1.0.123](#re-probe-on-10123)); its
  `promote` mode writes the reviewed 1.0.123 fixtures, redacted the same way,
  each with an enrichment naming the build it was captured on, without
  touching the 1.0.101 ones. `surface-probe-pty.mjs` is its TUI half
  (node-pty, an `@xterm/headless` screen sampled while hooks run; modes
  `progress` and `session-end`). Its `patch-rewrite` mode runs in Copilot's
  offline mode ([Rewriting `apply_patch`](#rewriting-apply_patch-patch-rewrite)).
- `compile-patch-rewrite.mjs` — compiles the `patch-rewrite` runs under
  `captured/surface/<build>/` into `patch-rewrite-observations.json`, redacted.
- `drift-session-probe.mjs` — the harness-watch drift lane's own Copilot
  session (the driver's `prepareScratch`, `rewrite` playback and
  `driveCopilot`) with a PascalCase entry beside each camelCase one, run inside
  the drift job's phase-2 container (`--scratch <dir>`, required); it writes
  `captured.json` for `promote`
  ([The drift session in both spellings](#the-drift-session-in-both-spellings-drift-session-probemjs)).
- `scratch-option.mjs` — `takeScratch`, the Copilot runners' `--scratch <dir>`
  parser, which loads and starts nothing.
- `stop-prevent-probe.mjs` — stop prevention by effect over the loopback model,
  with its logic in `stop-prevent.mjs`
  ([Stop prevention](#stop-prevention-stop-prevent-probemjs)).
- `stop-transcript-probe.mjs` — what the file a stop hook's payload names
  holds when the hook starts, headless and in the TUI, in Copilot's offline
  mode ([Stop transcript](#stop-transcript-stop-transcript-probemjs)). Its
  hook, cases and rules are in `stop-transcript.mjs`, and its scripted
  loopback model in `stop-transcript-model.mjs`.
- `compile-stop-transcript.mjs` — compiles those runs under
  `captured/stop-transcript/<build>/` into
  `stop-transcript-observations.json`, redacted, one entry per platform and
  build.
- `stop-transcript-linux.sh` — the same probe inside a disposable Debian
  container: builds installed with the network on, sessions under
  `--network none`, records copied out ([On Linux](#on-linux)). Its
  `provider` mode runs the real-model half there, with the network on.
- `stop-transcript-provider-probe.mjs` — the same question against a real
  model: the provider is the caller's, passed by name with `--pass`, and
  Copilot still starts offline ([With a real model](#with-a-real-model)). Its
  cases and comparisons are in `stop-transcript-provider.mjs`; the hook and
  the rules are `stop-transcript.mjs`'s.
- `compile-stop-transcript-provider.mjs` — compiles those runs under
  `captured/stop-transcript-provider/<build>/` into
  `stop-transcript-provider-observations.json`, a file of their own.
- `captured/` — gitignored raw tees.

## Hook wire facts

| Question | Observation on 1.0.101 | Consequence |
| --- | --- | --- |
| Where do repository hooks live? | `.github/hooks/*.json`, `{version: 1, hooks: {...}}`; loaded at CLI start. User hooks are `$COPILOT_HOME/hooks/*.json`. | Project integration writes one whole file at `.github/hooks/hooknostic.json`. |
| Are repository hooks gated? | Without `--trust-folder` (or `COPILOT_ALLOW_ALL=true`) they silently do not run: same project, same prompt, zero payloads. On 1.0.123 a `--plugin-dir` hook runs untrusted while the repository hook still does not ([Lifecycle and trust notes](#lifecycle-and-trust-notes-trust-surface-probe-ptymjs-session-end-subagent-response)). | Documented human prerequisite, for project delivery. |
| Which directory do they load from? | A session started in `nested/` loaded only `nested/.github/hooks`, not the repo root's file. A linked worktree loaded the worktree's own file. | Project guidance: start Copilot at the project root. No `rootCheckoutProjectPaths` quirk. |
| CamelCase vs PascalCase events | Configuring `sessionStart` and `SessionStart` for one event fires both entries. CamelCase payloads use `sessionId`/`toolName`/`toolArgs`; PascalCase payloads state `hook_event_name` and use `session_id`/`tool_name`/`tool_input`. | Decoder accepts both. Generation uses camelCase, which keeps `powershell` beside `bash`. |
| Does a camelCase payload name its event? | No `hook_event_name`; `permissionRequest` uniquely carries `hookName: "permissionRequest"`; `notification` carries `hook_event_name: "Notification"`. | The generated entry passes its native event as argv[1] (the shim's `process.argv[2]`), and decode treats it as a hint. `raw` is untouched. |
| PascalCase tool names | `PreToolUse.tool_name` is the Claude name: the runtime `powershell` call arrives as `Bash`; `create`/`view`/`edit` become `Write`/`Read`/`Edit`, while the input keys stay native (`path`, `file_text`, `old_str`, `new_str`). | Pascal shapes map the file keys and the shell `command`; `Bash` carries no dialect because it aliases both runtime tools. |
| PascalCase subagent payload | `SubagentStart` is hybrid: camelCase base (`sessionId`, `transcriptPath`) with snake agent fields (`agent_id`, `agent_type`, `parent_agent_id`), and no `hook_event_name`. `SubagentStop` is fully snake. | Reader accepts either spelling per field. |
| Correlation ids | Every payload has `sessionId` and `cwd`. Subagent events and events fired inside a subagent add `agentId`/`agentType`/`parentAgentId`. No payload carries a turn id or a tool-call id. From 1.0.106 `preToolUse` and `postToolUse` carry `toolCallId` / `tool_use_id`; the captured `permissionRequest` payloads (1.0.123 writes) do not ([Tool call ids](#tool-call-ids-tools-call-ids)). | Only the stated ids are surfaced. `toolCallId` is read from 1.0.106 where the target's range rates it; `turnId` stays absent. |
| Timeout | `timeoutSec` (seconds), default 30. | Emitted from the portable runtime budget. |
| `command` fallback vs `exec` | The cross-platform `command` form reached the shell in a probe but failed under our quoting; `exec` + `args` ran every probe. | Generated artifacts use `exec`/`args` only. |

## Effect facts, verified by effect

| Channel | Observation | Consequence |
| --- | --- | --- |
| `preToolUse` deny | `{permissionDecision:"deny", permissionDecisionReason}` blocked the call and the reason reached the model. Exit 2 also blocks (a bare exit-2 probe denied). | Encode the deny as JSON on exit 0; exit 2 remains a harness-side fail-closed path for crashes. |
| `preToolUse` rewrite | `modifiedArgs` replaced the arguments at execution: the tool result was `marker-modified-args` although the timeline showed the original. It runs in the form of the input it replaces, a string for `apply_patch` and an object for a shell call; most other forms fail the call or are ignored ([Rewriting `apply_patch`](#rewriting-apply_patch-patch-rewrite)). | `replaceInput`/`updateShell` lower to `modifiedArgs`; a rewrite in any other form than the input's is refused at dispatch (HN401). |
| `preToolUse` ask | `{permissionDecision:"ask"}` denied in `-p` with "unable to ask user for confirmation". Interactively, it surfaced the native "Hook permission request" dialog with the hook reason; Yes ran the command and No/Esc denied it. On 1.0.123 Esc ends the turn while No lets the agent continue ([Interactive approval](#interactive-approval-interactive-approval-probemjs---loopback)). | Exact: every user choice and the headless deny are captured. |
| `preToolUse` context | `{additionalContext}` on the same event reached the model (it quoted the token), though the hook reference does not list the field. | `tool.before.context.add` exact. |
| Multiple `preToolUse` entries | The first entry's deny short-circuited; the second entry never ran. | A deny is terminal across entries, matching one-dispatcher composition. |
| `postToolUse` output | `{modifiedResult:{resultType:"success",textResultForLlm}}` replaced what the model saw. `additionalContext` rides beside it. | `tool.after.output.replace` exact, text-encoded. |
| `postToolUse` block | `{decision:"block",reason}` replaced the result with `Tool result blocked: <reason>`. Asked for three sequential calls, the model made no call after the first block and replied as the reason told it; `additionalContext` beside the block was dropped. `{continue:false,stopReason}` changed nothing. | `tool.after.blockContinuation` approximate; context from the dispatch joins the reason. |
| `postToolUseFailure` context | `{additionalContext}` on exit 0 reached the model. Plain stdout with exit 2 did **not**, contrary to the reference's exit-code table. | `tool.error.context.add` uses the JSON field on exit 0. |
| `permissionRequest` | Fires before the permission service even in `-p` with `--allow-all-tools`. `{behavior:"allow"}` let the call run; `{behavior:"deny",message}` blocked it and the message reached the model. `{additionalContext}` beside an allow did not reach it. | Observe and block exact; `permission.request.context.add` unsupported. |
| `userPromptSubmitted` block | Exit 2 did not stop the turn. `{decision:"block",reason}` on exit 0 did: the session log has no user message and no model turn, `-p` exited 1, and the reason was printed. | `prompt.before.block` exact, JSON on exit 0. |
| `userPromptSubmitted` context | `{additionalContext}` was not delivered. `{modifiedPrompt}` was, although the hook reference says config-file output is dropped: the model answered the replacement, and the session log kept the typed prompt as `content` with the replacement in `transformedContent`. From 1.0.111 `additionalContext` is delivered ([Prompt context](#prompt-context-prompt-context)). | `prompt.before.context.add` emulated before 1.0.111: the context is appended to the native `prompt` as `modifiedPrompt`; native from 1.0.111. |
| `userPromptTransformed` output | `{modifiedTransformedPrompt}` replaced what the model saw. `{additionalContext}` and a JSON block with exit 2 were ignored. | Declined: `modifiedPrompt` covers the context case on the event `prompt.before` already uses. |
| `preCompact` | Interactive `/compact` produced `{trigger:"manual", transcriptPath, customInstructions:""}`. A `{decision:"block"}` answer and an exit 2 both left `session.compaction_complete` in the log, and `{additionalContext}` did not reach the model afterwards. Neither a `postCompact` entry nor `sessionStart` fired after compaction. | `context.compact.before.observe` and the `trigger` field exact; block, context and `context.compact.after` unsupported. |
| `sessionStart` context | `{additionalContext}` was injected verbatim; the model quoted the token. | `session.start.context.add` exact. |
| `agentStop` prevent | `{decision:"block",reason}` forced another turn. The harness stopped after eight consecutive blocks; later calls had `stop_hook_active:true`. A subagent's `agentStop` also decodes to `turn.stop`, and a block there is ignored ([Top-level and subagent `agentStop`](#hook-progress-lines-progress-surface-probe-ptymjs-progress)). | `turn.stop.prevent` approximate. |
| `subagentStop` prevent | `{decision:"block",reason}` forced more subagent turns. A session-scoped hook blocked more than forty consecutive completions with `stop_hook_active:true`; the documented eight-block guard was not observed. 1.0.123 allowed forty in a row as well ([Subagent stop guard](#subagent-stop-guard-subagent-stop)). | `agent.stop.prevent` approximate, with the unbounded-loop rationale. |
| User-facing notification on stop | `{decision:"allow",reason}` changed nothing the user sees, and `{systemMessage}` on `agentStop` and `subagentStop` appeared neither in the output nor in the session log. 1.0.123's progress lines show only from a shell-form entry ([Hook progress lines](#hook-progress-lines-progress-surface-probe-ptymjs-progress)). | `*.notify` unsupported. |
| User-facing notice at session start | `{systemMessage}` on `sessionStart` was shown nowhere and never reached the model. A `type:"prompt"` entry is an auto-submitted user turn, not a notice. See [Session-start notice](#session-start-notice). | No `session.start.notify` channel. |

## Rewriting `apply_patch` (`patch-rewrite`)

Question: since #351, `file.edit` hooks see `apply_patch`, whose hook input is
the bare patch string of a freeform tool. The rewrite above was captured on a
shell call only. What does Copilot do with `modifiedArgs` on `apply_patch`?

**Run on Windows, 2026-12-15, on 1.0.101, 1.0.110 and 1.0.126**, each a
native build in its own scratch `npm install --prefix`, selected with
`COPILOT_BINARY`:
- 1.0.126 is the newest build the adapter validates (the scheduled-playback
  record).
- 1.0.101 is the adapter's floor, and it already advertised `apply_patch`
  under `gpt-5.4` on the Responses wire, so no older build was looked for.
- 1.0.110 gives the 1.0.106 to 1.0.110 profile a run of its own to cite.

```
node --experimental-strip-types .capture/copilot/surface-probe.mjs patch-rewrite [case...] [--scratch <dir>]
node .capture/copilot/compile-patch-rewrite.mjs [--replace]
```

Naming cases reruns only those, and replaces only them in the build's
summary; an unknown name is refused. The compile writes nothing when it finds
no run, or would drop a build or case the committed file holds, unless given
`--replace`.

How the runs were isolated:
- **Offline mode.** Every Copilot start the mode makes, `--version`
  included, sets `COPILOT_OFFLINE=true`, so Copilot attempts no GitHub
  authentication. These runs were made as the Windows user whose stored login
  [Account isolation](#account-isolation) describes, not as a separate user.
- **Each session's own launch and `COPILOT_HOME`** (`isolation.mjs`), and the
  loopback model only. No Copilot model credit was spent.
- **The checks.** After each session, before anything is judged, its process
  log must show no sign-in and no account or policy fetch
  (`assertNoCopilotAccount` in `scripts/copilot-account-check.mjs`), and must
  report `Running in offline mode`; otherwise the mode stops with exit 5. The
  committed file records, for each of its 45 sessions, one process log and
  three indicators, each true: every log reported offline mode, `no
  authenticated GitHub host available`, and an effective policy with
  `source=none`.
- **Earlier runs.** 59 sessions of the same mode ran earlier the same day: a
  partial run on 1.0.101 and two on 1.0.126, then one of all cases but
  `shell-json-string` on each build. They had the account check but not the
  offline one, and their results are not in the file. They agreed with it case
  for case. Read afterwards, each of their 59 logs reported offline mode and
  no authenticated host, and none showed an account.

Method: one session per case, `gpt-5.4` on the Responses wire. Each case
scripts one call, which writes `original.txt`:
- a `powershell` call (`Set-Content -Path original.txt -Value original`);
- or an `apply_patch` call adding `original.txt`.

A `preToolUse` hook answers exactly as the adapter encodes a rewrite
(`apply.ts`): `{modifiedArgs}` alone, camelCase, with no
`permissionDecision`. The rewrite writes `rewritten.txt` instead, so the
files on disk say which call ran. Answering hooks on `permissionRequest`,
`postToolUse` and `postToolUseFailure` record what Copilot reported. The
mode also records the call as the next model request replayed it. The
compiled runs are in `patch-rewrite-observations.json`, with every path up to
a case's project redacted to `<project>`.

| `modifiedArgs` | `apply_patch` (input: patch text) | `powershell` (input: an object) |
| --- | --- | --- |
| none (control) | `original.txt` written | not driven |
| the input's own form: a patch string, or an object of arguments | `rewritten.txt` written, `original.txt` not: the rewrite ran | `rewritten.txt` written: the rewrite ran (the control) |
| the other form: an object (`{input}` or `{patch}`), or the bare command string | neither written | neither written |
| a string holding the rewritten arguments' JSON text | not driven | `rewritten.txt` written: the rewrite ran |
| an array, a number, a boolean | neither written | neither written |
| `null` | 1.0.101: neither written; 1.0.110 and 1.0.126: `original.txt` written, as if no rewrite | the same |

The three builds agree except on `null`. Where between 1.0.101 and 1.0.110
`null` changed was not looked for.

Where the rewrite ran, Copilot used the rewrite throughout:
- the `permissionRequest` named the rewritten file (`edit`, `file_path`
  `<project>\rewritten.txt`), or the rewritten command;
- `postToolUse` carried the rewritten patch or arguments as `toolArgs`;
- the next model request replayed the call with the rewritten input, as if the
  model had sent it.

Where neither file was written, no `permissionRequest` fired, the call failed
and `postToolUseFailure` fired. The model was shown its error:
- For `apply_patch`, Copilot JSON-encoded the value into the patch text
  (`{"input":"*** Begin Patch…"}`, `["*** Begin Patch…"]`, `42`, `true`,
  `null`), and the patch failed to parse: `Failed to parse patch: The first
  line of the patch must be '*** Begin Patch'`. For an object it added `The
  input begins with '{' and appears to be JSON-wrapped. apply_patch is a
  freeform tool; pass raw patch text directly.`
- For `powershell`, the error was `expected value at line 1 column 1` for the
  bare command string, and `Expected JSON object but got array` (or `number`,
  `boolean`, and on 1.0.101 `null`) for the others. So Copilot reads a string
  given for an object of arguments as JSON text, which is why the string
  holding the arguments' JSON text ran.

One more fact these runs show: on the two builds whose tool events carry a
tool call id (1.0.110 and 1.0.126; 1.0.101 carries none), the `toolCallId` of
an `apply_patch` call (a Responses custom tool call) is the model's call id
with `custom_` in front (`custom_call_resp_probe_1_1` for the model's
`call_resp_probe_1_1`), as the 1.0.123 fixture `tool-before-apply-patch`
already carries. A `powershell` call's is the model's id unchanged.

Consequences:
- `tool.before.input.replace` stays `exact`. Each profile cites the run on its
  own build (`copilot-patch-rewrite-1.0.101`, `-1.0.110`, `-1.0.126`), and its
  rationale states the limit.
- The adapter now sends a rewrite only in the form of the input it replaces,
  and refuses any other at dispatch, as HN401 under `onHookError`, in the
  generated shim and in `hooknostic dispatch` alike (`validate.ts`). Under
  `continue` the call goes on as it stands, and under `block` it is blocked.
  Every other form but one lost the rewrite here: Copilot failed the call, or
  ran the original (`null`, on 1.0.110 and 1.0.126). The one exception, a
  string holding the arguments' JSON text, ran, and is refused all the same:
  later hooks would hold a string where the call takes an object, and whether
  it runs rests on Copilot parsing it. A hook rewrites such a call with the
  object.
- The form is judged against the call's input as dispatch holds it. An input
  in neither form, such as a portable event without one, has no form a Copilot
  rewrite was observed in, so any rewrite of it is refused too.
- Not driven: a PascalCase `PreToolUse` answer (the adapter generates
  camelCase entries only), other freeform tools, an object input on any tool
  but `powershell` (MCP tools among them, held to the same contract), and
  Linux and macOS.

## Session-start notice

Question: can a `sessionStart` hook show the user a notice that the model never
sees? This is the evidence for a possible portable `session.start.notify`; no
vocabulary or adapter behaviour depends on it yet.

Method (2026-10-30, Windows 11, no model spend): `session-start-notify.mjs`
(headless) and `session-start-notify-pty.mjs` (TUI under node-pty with an
`@xterm/headless` screen) run the real binary against the loopback playback
model with the BYOK variables the playback lane uses, a private `COPILOT_HOME`
and `COPILOT_ALLOW_ALL=true` (`--trust-folder` is refused beside `--resume` and
outside `-p`). A command hook answers `{systemMessage}` (`notify`),
`{systemMessage, additionalContext}` (`compose`) or `{additionalContext}`
(`context`, the control). Each string carries a per-run nonce and the payload's
`source`. The `prompt` variants add a `{type:"prompt", prompt}` entry beside a
silent command entry. Every variant ran again under `SessionStart` (`pascal-*`),
where `compose` and `context` also returned
`hookSpecificOutput.additionalContext`. Each nonce was searched in stdout and
stderr (text and `--output-format json`), in every file under `COPILOT_HOME`
(session `events.jsonl` and the process logs), on the rendered screen, and in
every loopback request. Builds: scratch `npm install --prefix` of 1.0.101 and
1.0.102. With auto-update left on, a native binary starts the newest build in
`%LOCALAPPDATA%\copilot\pkg`, whatever its own version.
`COPILOT_AUTO_UPDATE=false` kept the 1.0.101 binary on 1.0.101. Every run sets
it and records `--version` under that environment.

| Source (how) | Surface | `systemMessage` shown | `systemMessage` reached model | `additionalContext` | `prompt` entry |
| --- | --- | --- | --- | --- | --- |
| `new` (`-p`) | stdout text and JSON stream | no | no | not shown; reached the model | did not run |
| `resume` (`-p --resume=<id>`) | stdout text and JSON stream | no | no | not shown; reached the model | did not run |
| `new` (TUI first prompt) | screen | no | no | not shown; reached the model | submitted at launch as the first user turn: shown as `❯ <prompt>`, answered by the model |
| `resume` (TUI `--resume=<id>`) | screen | no | no | not shown; reached the model | not resubmitted; the earlier turn is replayed from history |
| `new` (TUI `/clear`) | screen | no | no | not shown; reached the model | submitted again in the fresh session |

Observations, identical on 1.0.101 and 1.0.102 and in both hook spellings:

- **`systemMessage` is dropped at parse.** The hook printed it on every run, but
  the session log's `hook.end` record keeps only recognised output. That is
  `{"success":true}` for `notify`, and `output:{additionalContext}` only for
  `compose`. The nonce appeared in no output stream, log, screen or request.
- **Sources.** Only `new` and `resume` were observed. `/clear` in the TUI
  starts a new session id and fires the event again with `source: "new"`.
  Compaction does not fire it (`preCompact` row above).
- **Timing in the TUI.** The event fires when the first prompt is submitted,
  not at launch: its `initialPrompt` is the typed text, so nothing a hook
  returns can be on screen before the user's first prompt. A `prompt` entry
  becomes that first prompt, which fires the event at launch with
  `initialPrompt` set to the entry's text.
- **Context placement.** `additionalContext` arrives as its own `user`
  message holding exactly the string, before the user's prompt. On resume the
  new `-resume` context is inserted at the head of the replayed history, and
  the original `-new` context is not replayed. Under `SessionStart`,
  `hookSpecificOutput.additionalContext` beside a top-level
  `additionalContext` did not reach the model; only the top-level field did.
  The nested field was not probed alone.
- **`prompt` entry.** Interactive-only. In `-p` it neither ran nor reached
  the model. In the TUI it is a real user turn: written to the log as
  `user.message`, sent to the model, and shown as the user's own input. It is
  model-visible by construction, so it is no notice channel.

Consequence: Copilot has no user-only channel at session start. A portable
`session.start.notify` would be `unsupported` here; the only start-time output
that reaches anything is `additionalContext`, which is model-visible.

## Tool shapes and shell dialects

| Tool | Captured input | Classification |
| --- | --- | --- |
| `powershell` (Windows) | `{command, description}` | shell, dialect `powershell`; ran `C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe` 5.1, and was the only shell tool advertised on that host |
| `bash` (Linux) | `{command, description}` | shell, dialect `posix`; ran `/usr/bin/bash` |
| `bash` (macOS arm64) | `{command, description}` | shell, dialect `posix`; ran `/bin/bash` (`.capture/shell-dialects/observations-macos-copilot.json`) |
| `create` | `{path, file_text}` | file.write, file.path |
| `view` | `{path}` | file.read, file.path |
| `edit` | `{path, old_str, new_str}` | file.edit, file.path |
| `glob` | `{pattern}` | file.read, no file view |
| `grep` | `{pattern, paths, output_mode}` | file.read, no file view |
| `web_fetch` | `{url}` | web.fetch |
| `task` | `{name, agent_type, description, prompt}` | agent |
| `skill` | `{skill}` | other |
| `list_powershell`, `read_powershell`, `stop_powershell`, `run_dynamic_workflow` | background-session/dynamic-workflow controls | other |
| `apply_patch` (1.0.123, GPT-5 ids on the Responses wire) | the patch text itself, a bare string (`toolArgs` / `tool_input`); PascalCase name `Edit` | file.edit, no file view |
| `rg` (1.0.123, GPT-5 ids) | `{pattern, paths, output_mode}`; PascalCase name `Grep` | file.read, no file view |

The 1.0.123 rows come from `surface-probe.mjs` (see
[Re-probe on 1.0.123](#re-probe-on-10123)). A Windows host advertised no `bash` tool; a Linux host advertised no
`powershell` tool. macOS was captured separately in `.capture/shell-dialects`
(the arm64 `bash` tool ran `/bin/bash`). An MCP call arrives as
`<server>-<tool>` (`probe-probe_echo`); the built-in GitHub server's tools are
`github-mcp-server-*`. Both segments may contain hyphens and no payload states
the split, so `tool.mcp` is never set (ADR-0032).

## Skills

| Question | Observation | Consequence |
| --- | --- | --- |
| Discovery | `.github/skills`, `.agents/skills` and `.claude/skills` are project sources; `.agents/skills` was listed and invoked. | Project integration writes `.agents/skills`. |
| `.claude/skills` beside `.agents/skills` (`foreign-components-probe.sh`, `copilot skill list`) | A name present in both listed once, from `.agents/skills`; distinct names merged, so a `.claude/skills`-only skill is listed too. | In a project targeting both, Copilot uses its own `.agents/skills` copy of a shared skill. A skill only Claude's target writes, or Claude's copy in a project without a Copilot target, reaches Copilot as an Agent Skills `SKILL.md` with `${CLAUDE_SKILL_DIR}` left literal; that is accepted as a shared standard format (ADR-0033). |
| Skill text | A loaded skill's context has a `Base directory for this skill: <path>` line, but the body kept `${SKILL_DIR}`, `${PLUGIN_ROOT}`, `${PLUGIN_DATA}` and `$CLAUDE_SESSION_ID` as written. | `${SKILL_DIR}` is rewritten to an explicit model-substituted placeholder; other references are reported as unexpanded. |
| Invocation policy, interactive | `disable-model-invocation: true` withheld a project skill from ordinary listing. `/gated` in `.agents/skills` injected the gated body and the model answered from it; a package skill loaded with `--plugin-dir` did the same as `/hooknostic-interactive-skill-probe:gated`. Neither run made a `skill()` call. The session log recorded `skill.invoked` with `trigger: "user-invoked"` and `disableModelInvocation: true`, and the user message carried `<skill-context name="gated">`. | `agent-plugin.skills.invocation-policy` exact on the captured version: apply native `disable-model-invocation` after authored overlays. Project and package skills both retain explicit slash invocation. |
| Invocation policy, `-p` | A `-p` prompt naming `/gated` is text, not a slash command. The model-facing `skill()` tool excludes the gated skill, so `skill(gated)` returned `Skill not found`; the explicit `disable-model-invocation: false` control (`allowed`) and the ungated `open` control stayed in the available list. | Headless prompt mode has no explicit-invocation path; the policy rationale records it. Interactive use is unaffected. |

An earlier reading treated the `-p` model-facing call as an explicit slash
invocation. The pty probe separates the two: the interactive slash command
injects the skill, while `-p` has no slash path and can only ask the model to
call `skill()`. The probe writes the filtered `evidence.json` beside the screen
under ignored `captured/`; it fails if the session log lacks the injection.

## MCP

| Route | Observation | Consequence |
| --- | --- | --- |
| Project `.mcp.json` stdio | `{type:"stdio", command, args, env, cwd}` starts. `cwd` is honoured; relative `args` resolve from the project root; ambient `${USERPROFILE}` expands in args/env; `${PLUGIN_ROOT}` stays literal. | Project stdio goes through the shared launcher. |
| Project `.github/mcp.json` | The same stdio declaration works when moved to `.github/mcp.json`; the probe connected and called its tool. | Valid only without a root `.mcp.json` (next row), so project integration writes the root file. |
| `.mcp.json` beside `.github/mcp.json` (`foreign-components-probe.sh`, Linux) | Copilot reads **one** workspace file: a root `.mcp.json` whenever it exists, else `.github/mcp.json`. With both present only root servers launched, whether names matched or not; an empty `{"mcpServers":{}}` or an unparseable root file launched nothing, with no fallback. A root entry Copilot rejects (`type: "bogus"`) was skipped alone and its valid sibling launched. | Project integration writes the root `.mcp.json`, which Claude Code reads too. A server both targets declare gets one entry that serves both: entries are shared, and `sync` refuses a server whose per-target overrides define it differently (ADR-0033). |
| Fences in a shared root file (Linux, 1.0.101, plus `claude-mcp-fence-probe.mjs` on Claude 2.1.238 and 2.1.306) | `.github/copilot/settings.json` `disabledMcpServers` stopped the named servers in Copilot, and Claude ignored it. Claude's `disabledMcpjsonServers` in `.claude/settings.json` stopped the named server in Claude, and Copilot ignored it. Repo-level `deniedMcpServers` was ignored in every form. An entry with `cwd: "."` started in the project under Copilot even with `GITHUB_WORKSPACE` elsewhere, and Claude ran it in the project, ignoring `cwd`. | Shared entries carry `cwd: "."`. When `components.targets` selects one of the two harnesses, core writes the root servers to the other's setting, so the left-out harness starts none of them. |
| `GITHUB_WORKSPACE` (`workspace-probe.sh`, Linux) | The config is still read from the session's directory, but a stdio server with no `cwd` is spawned **in `GITHUB_WORKSPACE`** when that is set, and relative `args` resolve there: with it pointing at another project, Copilot ran that project's `server.mjs`. A missing directory means no spawn. An explicit `cwd: "."` or `cwd: "sub"` resolved against the session's project either way. Found when the CI playback lane, whose `GITHUB_WORKSPACE` is the repository checkout, failed to start the project launcher. | Project integration writes `cwd: "."` beside the relative launcher path. |
| Project `.mcp.json` remote | `type:"http"` (Streamable HTTP) and `type:"sse"` both connected to the loopback server. Ambient `${USERPROFILE}` expanded in the URL query; a missing `${HOOKNOSTIC_PROBE_MISSING:-fallback}` used the fallback in both the URL and headers; `${PLUGIN_ROOT}` stayed literal. | Both remote transports exact, with the environment-expansion deviation for a package's text. |
| Agent Plugins `mcp.json` stdio | `command`, `args`, `env`, `cwd` all expand `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`; `${PLUGIN_ROOT}/node-copy.exe` launched. Ambient `${USERPROFILE}` also expanded. The server's cwd was the `PLUGIN_DATA` directory. `PLUGIN_ROOT`/`PLUGIN_DATA` are exported in its environment. | `mcp.stdio` exact, with an ambient-expansion deviation. |
| Agent Plugins `mcp.json` remote | Streamable HTTP and SSE both connected. `${PLUGIN_ROOT}` stayed literal in headers (conforming); `${USERPROFILE}` and `${HOOKNOSTIC_PROBE_MISSING:-fallback}` expanded in the URL query and headers (not conforming). | Both remote components exact, with the deviation. |
| Plugin data | `PLUGIN_DATA` resolved under `$COPILOT_HOME/plugin-data/_direct/<hash>` and persists across sessions. | No launcher or data relocation needed for package delivery. |
| Reference forms, stdio | `plugin-mcp-stdio-fallback` and `project-mcp-stdio-fallback` log each server's argv, cwd and env at launch. `${NAME:-fallback}` (unset name) took its fallback in `command`, `args`, `env` and `cwd`; a set name won over its fallback. Bare `$NAME` expanded when set, whole or embedded (`x$NAME-y`), in all four fields, and stayed literal when unset. `%NAME%` stayed literal. On the plugin route `$PLUGIN_ROOT`, `$PLUGIN_DATA` and `${PLUGIN_ROOT:-x}` expanded to the aliases in `command`, `args`, `env` and `cwd`. | Every form is a deviation except the exact `${PLUGIN_ROOT}`/`${PLUGIN_DATA}` in `args`, `env` and `cwd`. |
| Reference forms, remote | The transport probes add bare `$NAME`, `%NAME%`, `$PLUGIN_ROOT`, `${PLUGIN_ROOT:-fallback-root}` and a header **named** `X-Probe-Name-$HOOKNOSTIC_PROBE_SET`. Bare `$NAME` expanded in the URL and header values; `%NAME%` and bare `$PLUGIN_ROOT` stayed literal; `${PLUGIN_ROOT:-fallback-root}` became `fallback-root`; the header name arrived as written on all four routes. | Header names are conforming; the alias-with-fallback is a deviation. The loader's header-name validation already rejects `${...}` there. |
| Plugin stdio `cwd` | `./sub`, `${PLUGIN_ROOT}/sub`, `${PLUGIN_DATA}` and alias-rooted values holding `${NAME}`, `${NAME:-x}` or `$NAME` were honoured. An absolute path, a bare relative `sub`, a wholly ambient `${NAME}` and `${NAME:-<absolute>}` all ran in the plugin root instead; an alias-rooted value that expanded to an invalid path failed to spawn. | The forms Copilot ignores are exactly those Agent Plugins 1.0 makes invalid, which the loader already rejects. The project route honoured every form. |

The probe's MCP servers have changed their replies since the observations in
this section were recorded. `probe-mcp-server.mjs` (stdio) now answers a
method it does not serve with JSON-RPC error -32601 where it returned an empty
success. `mcp-transport-server.mjs` already did; its Streamable HTTP endpoint
now also answers an unsupported `MCP-Protocol-Version` with a plain 400, and
its `initialize` answers the version asked for when supported instead of
always 2025-06-18. These observations predate that change and were not re-run
([MCP servers changed after their observations](../README.md#mcp-servers-changed-after-their-observations)).

## Plugins

- **Agent Plugins 1.0** is native: `plugin.json` with the canonical `$schema`,
  `skills/`, `mcp.json`, and Copilot components under `com.github.copilot/`.
- `--plugin-dir <path>` loads the plugin live and lists it as an external
  plugin. A local marketplace (`copilot plugin marketplace add <path>` followed
  by `copilot plugin install probe@probe-market`) also loads it live from the
  source path: "nothing was copied". A `package.json` plus lockfile in the
  plugin root produced no `node_modules`.
- Hooks declared in a legacy plugin's `hooks.json` fire, and hooks declared in
  `com.github.copilot/hooks/hooks.json` fire for an Agent Plugins 1.0 package on
  1.0.101. The 1.0.60–1.0.82 reports of plugin hooks never running were not
  re-probed at those builds, so the adapter's target range starts at 1.0.101
  rather than assuming the fix reached earlier releases.
- A plugin hook may use `${PLUGIN_ROOT}/tee.mjs` in `exec` `args`; a relative
  `tee.mjs` also ran, so the plugin hook's cwd is the plugin root.
- **Installed (copied) plugins** (`installed-plugin-probe.mjs`, Linux,
  1.0.101): a direct git-URL install copies the package to
  `$COPILOT_HOME/installed-plugins/_direct/<url-slug>/` (Copilot warns that
  direct installs are deprecated), and `plugin@marketplace` from a git-hosted
  marketplace (`.github/plugin/marketplace.json`) copies it to
  `installed-plugins/<marketplace>/<plugin>/`. Neither ran a dependency
  install: the package's `postinstall` marker never appeared and no
  `node_modules` was created. The installed hook fired and the stdio server
  started from the copy, with `PLUGIN_ROOT` the copy and `PLUGIN_DATA` under
  `plugin-data/_direct/<hash>` or `plugin-data/<marketplace>/<plugin>`. The
  `--plugin-dir` control copied nothing. A hook's environment carried
  `PLUGIN_ROOT` but not `PLUGIN_DATA` on all three routes; a stdio server's
  carried both. A copied install is a snapshot, so a rebuilt package reaches
  Copilot only through `copilot plugin update`. On 1.0.123 a `--plugin-dir`
  hook also gets `COPILOT_PLUGIN_DATA` and `CLAUDE_PLUGIN_DATA`, still no bare
  `PLUGIN_DATA` ([Plugin hooks and the sandbox](#plugin-hooks-and-the-sandbox-plugin-env)).
- **A malformed hook entry rejects a plugin's whole hooks file**, while a
  `.github/hooks/*.json` file drops only that entry (`hooks-malformed`,
  `plugin-hooks-malformed`): in the plugin no entry beside the fault ran, on
  any event. The loader logged each rejection: a non-object entry; a command
  entry with neither `exec` nor `bash`/`powershell`/`command`, or with both; a
  `type` other than `command`, `http` or `prompt`; a `prompt` entry off
  `sessionStart`; an `http` entry without `url`, or with a plain `http://` URL
  on `preToolUse`, `permissionRequest` or the undocumented `preMcpToolCall`; a
  non-string `exec`, shell field or `cwd`; `args` that is not an array of
  strings; `env` that is not an object of strings; a non-numeric `timeoutSec`
  or `timeout`. A wrong `version` or a non-array event list rejects the file on
  either route, and an unknown event name is ignored.
- Accepted beside a sibling that then ran (`plugin-hooks-valid-shapes`): a
  missing `type`, `exec` without `args`, `cwd`/`env`/`timeoutSec`, the
  `timeout` alias, a `matcher` (even an invalid regex or a number), an unknown
  field, `bash` and/or `powershell`, `command`, a `sessionStart` prompt hook
  and an `http` hook. The projector applies the rejection rules to authored
  hooks before merging them with the dispatcher's entries.
- A legacy plugin's skill and an Agent Plugins package's skill both loaded.

## Coexistence with Claude Code project hooks

Found by a consumer smoke test on 1.0.102 and reproduced on 1.0.101: in a
project that also targets Claude Code, **Copilot denied every shell call**.

| Question | Observation | Consequence |
| --- | --- | --- |
| Does Copilot run Claude's project hooks? | Yes. `claude-settings-probe.sh` (Linux, 1.0.101) ran a `SessionStart` entry from `.claude/settings.json` and from `.claude/settings.local.json`, attributed to `"repo settings"`, with a PascalCase payload. | Any repository with Claude project hooks is also a Copilot hook source. |
| Does Hooknostic's Claude entry run there? | No. Copilot runs `command` as a shell command and ignores `args`, so `{command:"node", args:[<dispatcher>]}` ran a bare `node` that read the payload as a script and exited 1. On `preToolUse` that failed closed: an allowed `echo` was refused with `Denied by preToolUse hook from "repo settings" (hook errored)`. The PascalCase tool name `Bash` matched the entry's `Bash\|PowerShell` matcher. | The entry must not reach Copilot at all. Copilot runs Hooknostic's own Copilot target from `.github/hooks`. |
| Can a settings file opt out? | One entry with `exec` beside `command`, or a non-numeric `timeoutSec`, made Copilot drop the file's whole `hooks` field: neither that entry, a valid sibling, nor a second event ran, and nothing failed closed. No Copilot setting turns off reading Claude's settings; `disableAllHooks` would also turn off Hooknostic's Copilot hooks. | |
| Does Claude tolerate the key? | `claude-tolerance-probe.mjs` on 2.1.238 and 2.1.306: an entry carrying either key still ran, and the same file's `env` value reached it, so the settings file was not rejected. | The Claude project integration writes `timeoutSec: "hooknostic: Claude Code only; …"` on every entry. A hand-written hook in the same `.claude/settings.json` therefore no longer runs under Copilot either. |
| Does it still hold on 1.0.123? | Changelog 1.0.115 changed how `.claude/settings.json` hooks load. `claude-settings-probe.mjs`, a cross-platform port of the shell probe (Windows, loopback model, isolated home), repeated every case and added two. Shell-string entries in `settings.json` and `settings.local.json` ran; the generated `command`+`args` form did not run as written; `exec` beside `command`, a non-numeric `timeoutSec`, and the entry the Claude project integration generates (its real code path) each dropped the file's whole `hooks` field, a sibling on another event included. By effect on a scripted shell call: with the generated entry the call ran; with the same entry minus `timeoutSec`, Copilot denied it, `Denied by preToolUse hook from "repo settings" (hook errored)`. | The guard is still load-bearing. A Copilot playback test now builds the entry through the Claude integration and asserts both halves (a control sibling runs, and beside the guarded entry nothing runs and the shell call is not denied), so a harness-watch build that changes either fails. |

## Re-probe on 1.0.123

`surface-probe.mjs` re-asks the hook-surface questions that the changelog
and hooks reference say moved after 1.0.101, with no model spend. Each mode runs
`@github/copilot@1.0.123` (a scratch `npm install --prefix`, selected with
`COPILOT_BINARY`) against a loopback model, with a private `COPILOT_HOME`, a
disposable git repository per session, `COPILOT_AUTO_UPDATE=false`, and BYOK
variables pointed at `127.0.0.1`. Captured 2026-12-08 on Windows 11.

```
node --experimental-strip-types .capture/copilot/surface-probe.mjs discover [modelId...] [--responses] [--experimental]
node --experimental-strip-types .capture/copilot/surface-probe.mjs tools [case...]
node --experimental-strip-types .capture/copilot/surface-probe.mjs promote
```

Three driver facts, each found by a run that went wrong first:

- **Inherited BYOK variables.** A `COPILOT_MODEL` other than the wire model
  replaces both `COPILOT_PROVIDER_WIRE_MODEL` and `COPILOT_PROVIDER_MODEL_ID`:
  the request names it and the tool set is the unknown id's, with or without
  a key command. One equal to the wire model, as the playback lane sets, leaves
  `COPILOT_PROVIDER_MODEL_ID` in effect (`gpt-5.4` got the GPT-5 tool set).
  `COPILOT_PROVIDER_API_KEY_COMMAND` is run per request beside an explicit
  `COPILOT_PROVIDER_API_KEY`. The first discovery runs inherited an account's
  `COPILOT_MODEL` and all reported its model id and one tool set; every drive
  and probe now starts from `withoutCredentials()` in
  `packages/cli/test/harness-playback.ts`, which drops every inherited
  `COPILOT_*` variable, in every spelling a child reads (any case on Windows),
  before setting its own. The
  exceptions are deliberate: `probe.mjs`, `interactive-skill-probe.mjs`,
  `interactive-compact-probe.mjs`, `transport-probe.mjs`,
  `project-transport-probe.mjs` and `interactive-approval-probe.mjs` without
  `--loopback` take their model from the environment's provider, which is
  their only route to one, so they still inherit it.
- **Shared caches.** The binary writes its search-index runtime and experiment
  cache under `%LOCALAPPDATA%\copilot` whatever `COPILOT_HOME` says, so the
  probe points `LOCALAPPDATA` at a scratch directory.
- **Responses wire.** The shared playback server's Responses stream follows
  Codex. Copilot answered every turn of it, text or tool, with "The model
  returned an empty response": its client reads the finished
  `response.output` of `response.completed`, which that stream leaves out. The
  probe has its own small Responses server that states each item in both
  places.

**Changed after the 1.0.123 observations.** To follow the shared capture
conventions (`.capture/README.md`), `surface-probe.mjs`,
`surface-probe-pty.mjs` and `claude-settings-probe.mjs` changed after the runs
recorded here, which were not repeated. They take `--scratch <dir>`, and each
case's folder goes there; the recorded runs used the temporary folder, as a
run without `--scratch` still does. Each case now also has its own scratch
account home in its folder, as "Account isolation" above describes; the
recorded runs shared one scratch `LOCALAPPDATA` and inherited the account's
`HOME`, `USERPROFILE`, `APPDATA` and XDG directories. An enclosing
Claude Code session's variables are now removed with `deleteClaudeNames`,
which on Windows also removes a mixed-case spelling such as
`Claude_Code_Entrypoint`. The probe's `LOCALAPPDATA` and `TERM` now replace
every inherited spelling of those names. `withoutCredentials()` removes a
listed credential in any spelling on every platform, as it did before. On the Windows
host that captured these runs, a child reads a name in any case, so the
session environment differs only where the host held a second spelling of a
name.

The hook commands changed after these runs too. The recorded runs quoted each
word of a shell-form progress entry and of the `subagent-stop` agent's scoped
Stop hook in double quotes, and spliced the agent's commands into single-quoted
YAML. A scratch path holding an apostrophe broke that YAML, and one holding a
double quote split a word. `hook-files.mjs` now quotes each word for the shell
that runs it, with POSIX or PowerShell single quotes, and writes JSON-encoded
YAML values. The recorded paths held neither character, so their commands ran
the same words.

### Tool sets per model id (`discover`)

The advertised tools depend on `COPILOT_PROVIDER_MODEL_ID` and the wire API:

| Model id | Wire | File edit tools | Search |
| --- | --- | --- | --- |
| `gpt-5.4`, `gpt-5.3-codex`, `gpt-5-codex` | completions | none (no `create`, `edit` or patch tool) | `rg` |
| `gpt-5.4`, `gpt-5.3-codex` | responses | `apply_patch`, a `custom` (freeform, lark grammar) tool | `rg` |
| `gpt-5-mini`, `gpt-4.1`, `gemini-2.5-pro`, `grok-code-fast-1`, an unknown id | completions | `create`, `edit` | `grep` |
| `claude-sonnet-4.5`, `claude-opus-4.5` | completions | `create`, `edit` | `grep`, plus `tool_search_tool` |

Every set also listed `powershell` and its background controls, `view`,
`glob`, `web_fetch`, `web_search`, `task`, `skill` and these tools that
1.0.101 did not: `lexical_code_search` and `semantic_code_search` (searches of
GitHub's remote code index, not the checkout), `read_agent`, `write_agent` and
`list_agents` (background agents), `fetch_copilot_cli_documentation`,
`dynamic_workflows_manage` and `session_store_sql`. They classify as `other`.
Every set also listed `run_dynamic_workflow`, a control 1.0.101 had too (tool
table above), and `sql`, which no 1.0.101 record mentions; both classify as
`other`, as any name the tool map does not list and that carries no `-` or `/`
does. Four tools of the built-in GitHub MCP server
(`github-mcp-server-get_copilot_space`, `-get_file_contents`,
`-list_copilot_spaces`, `-search_users`) carry MCP's `<server>-<tool>` form and
classify as `mcp`.
`--experimental` added `read_resource`, `extensions_reload` and
`extensions_manage`. The hooks reference's `str_replace_editor` was never
advertised. The full tool schemas are kept per run under
`captured/surface/1.0.123/discover/`.

### Tool payloads (`tools`)

One scripted call per case under `gpt-5.4` (the `apply_patch` cases on the
Responses wire), with camelCase and PascalCase tees on `preToolUse`,
`postToolUse`, `postToolUseFailure` and `permissionRequest`. Each patch
applied, by effect on the project files.

| Case | `preToolUse` | `PreToolUse` | `permissionRequest` |
| --- | --- | --- | --- |
| `apply_patch` add, update, update with move, delete, two files, an absolute path | `toolName: "apply_patch"`, `toolArgs` the patch string | `tool_name: "Edit"`, `tool_input` the patch string | one per file, `toolName: "edit"`, `toolInput: {file_path, diff}`; `file_path` absolute, the move's is the destination |
| `rg` | `toolName: "rg"`, `toolArgs: {pattern, paths, output_mode}` | `tool_name: "Grep"` | none (read tools short-circuit) |
| `create`, `edit` (`claude-sonnet-4.5`) | as on 1.0.101 (`path`) | `Write`, `Edit` | `toolName: "edit"`, `toolInput: {file_path, diff}`, for the create too |

The 1.0.123 `preToolUse` and `postToolUse` payloads now carry the tool call's
id: `toolCallId` in camelCase payloads and `tool_use_id` in PascalCase ones;
the captured `permissionRequest` payloads do not. 1.0.101 carried none. See "Tool call ids" below for the build that added it.

Consequences:

- `apply_patch` classifies as `file.edit` and `rg` as `file.read`
  (`toolmap.ts`). Before this, a GPT-5 session on the Responses wire edited
  files through a tool that classified as `other`, so a portable
  `match: { kind: "file.edit" }` guard never ran on it. The PascalCase names
  were already mapped.
- Neither gets a file view. `apply_patch`'s hook input is the patch text, not
  an object holding it, and `FileShapes` has no form for that; a PascalCase
  `Edit` carrying the string yields no view rather than a wrong one. A form
  for a whole-input patch would change what `tool.file`'s keys mean, so it
  is a proposal, not a change here.
- On `permission.request` every file write is `edit` with `file_path`, so
  the `edit` entry (`path`) gives no view there, and a create classifies as
  `file.edit` because that is the name the event states.

### Tool call ids (`tools call-ids`)

Which builds' tool events carry the tool call's id, and is it the same id
before and after one call? The `call-ids` case scripts two `view` calls in
one turn over the loopback model (completions, `gpt-5.4`), the model giving
them the ids `call_hkn_first` and `call_hkn_second`. camelCase and PascalCase
tees run on every tool event. Each build ran from its native executable
(`COPILOT_BINARY`), and the probe sets `COPILOT_AUTO_UPDATE=false` and a
scratch `LOCALAPPDATA`.

| Build | `preToolUse` / `postToolUse` | `PreToolUse` / `PostToolUse` |
| --- | --- | --- |
| 1.0.101, 1.0.105 | no id | no id |
| 1.0.106, 1.0.108, 1.0.110, 1.0.123 | `toolCallId`: each call's own, the same on its pre and post event | `tool_use_id`: the same |

On every build that carries it, the id is the one the model gave the call,
passed through, so how unique it is depends on the model provider. The two
`view` reads drew no `permissionRequest`, so these runs say nothing about one.
The permission requests observed carry no id: 1.0.123's captured writes
(`tools` above), and on 1.0.110 the two (camelCase and PascalCase) that the
`create-claude` case's create drew on 2026-12-13, each naming the create
`edit` with `{file_path, diff}` and no `toolCallId`, `tool_use_id` or other
call id, while that call's `preToolUse` and `postToolUse` carried the model's
id (record `copilot-permission-request-ids-1.0.110`). Whether a permission
request carries one on any other build or tool is not established. The first build was bisected
among npm releases: 1.0.105 sent none and 1.0.106 did (1.0.108 and 1.0.110
too).

1.0.108 was run again on 2026-12-11 (`tools call-ids`, Windows) to give that
step a record of its own. It matched 1.0.106: each call's own id before and
after, in both spellings, and no `permissionRequest`. Copilot was signed in to
the account through a stored login, and fetched its managed-settings policy
(empty). Every model request went to the local playback model; no Copilot
model credit was spent ([Account isolation](#account-isolation)).

It was run once more on 2026-12-13 without a sign-in
([Runs without a stored login](#runs-without-a-stored-login-2026-12-13)), with
the same result: each call's own id before and after, in both spellings, and
no `permissionRequest`. That run is `copilot-tool-call-ids-clean-1.0.108`,
cited beside `copilot-tool-call-ids-1.0.108`, which stays as written.

Without those settings, a run can test a different build than the one named.
The npm launcher, and also the native executable when auto-update is on,
starts the newest build cached under the account's
`%LOCALAPPDATA%\copilot\pkg`. Here, every older launcher's `--version`
reported 1.0.123 from the account's environment, and its own version under a
scratch `LOCALAPPDATA`.

Consequences:

- `tool.before.correlation.toolCallId` and `tool.after.correlation.toolCallId`
  are rated `exact` from 1.0.106 (`COPILOT_TOOL_CALL_ID_RANGE`), in a profile
  split there, each citing that profile's `call-ids` records
  (`copilot-tool-call-ids-<build>`). `permission.request` stays unrated.
- A target range reaching back before 1.0.106 resolves both fields absent.
  The adapter's decoder reads the id only where the target's range rates it:
  the generated shim settles this at build time, and `runtime.decode` from the
  invocation's `targetRange` (with none, it never reads it). So no target
  receives a field its build calls absent. `hooknostic dispatch` decodes no
  native payload: it takes a portable event, refuses a supplied
  `correlation.toolCallId` where the target's resolved matrix leaves it
  unrated (ADR-0027), and passes `targetRange` to `runtime.apply`. A test
  cannot hand such a target the field either.
- Fixtures `tool-after-rg` and `tool-after-pascal-rg` (1.0.123, the same
  session as `tool-before-rg`) and `tool-before-view` and `tool-after-view`
  (1.0.110, the first call of `call-ids`) pin the payloads. The playback lane
  repeats this two-call drive on any build whose profile rates the field.

### The drift session in both spellings (`drift-session-probe.mjs`)

Question: what does the harness-watch drift lane see from Copilot on Linux
now that tool events carry an id? The lane drives one session through
`scripts/drive-capture-session.mjs copilot`: camelCase tees, and the `rewrite`
playback, which makes one `bash` call. It compares each payload with every
committed fixture of the same variant (event and tool name) in
`fixtures/copilot/1.0`, the adapter's `fixtureDir`, whatever build the
fixture came from.

Procedure (2026-12-09, 1.0.123): the drift job's playback step as committed.
It ran on Docker Desktop's Linux engine with the job's `node:24.23.0-bookworm`
image, as the job's user, capabilities and mounts:
- a workspace built in a Linux container from the branch
  (`pnpm install --frozen-lockfile`, `pnpm run bundle`), mounted read-only;
- phase 1, with network: `npm install --global --ignore-scripts
  @github/copilot@1.0.123` into `/drift/prefix`, then
  `prepare-offline-playback.mjs copilot --version 1.0.123 --check-online`;
- phase 2, with `--network none`: `assert-no-network.mjs --offline`, then the
  driver. For the fixtures it ran `drift-session-probe.mjs /drift/drift-session`
  instead, which drives the same session with PascalCase entries added and
  writes `captured.json`. That file was copied to
  `captured/surface/1.0.123/drift-session/` for `surface-probe.mjs promote`.
  That run worked in the folder it was given. The probe has changed since, and
  the recorded run was not repeated:
  - it works in a fresh `copilot-XXXXXX` folder under the folder it is given,
    which it prints, as the driver does with a given `--scratch`, so the
    payloads' `cwd` gains that segment;
  - it takes that folder as `--scratch <dir>`, as the other Copilot runners
    do. The same run today is
    `drift-session-probe.mjs --scratch /drift/drift-session`, and a bare
    folder gets the usage message.

Results:
- **Before**, against the fixtures then committed: drift (exit 4).
  `preToolUse+bash` and `postToolUse+bash` each had `$.toolCallId` NEW.
  `postToolUse+bash`'s `toolResult.textResultForLlm` also compared as a string
  against `<volatile>` in `tool-after-bash`, whose command printed
  `/usr/bin/bash`, a path-shaped value. sessionStart, userPromptSubmitted,
  permissionRequest, agentStop and sessionEnd matched their 1.0.101 fixtures.
- **The probe's session**: harness exit 0, both spellings of every event. The
  `bash` call's `preToolUse` and `postToolUse` carried
  `toolCallId: "call_playback"`, and `PreToolUse` and `PostToolUse`
  `tool_use_id` the same, the playback model's id. `captured.json` SHA-256:
  `d6059d23cea72fee15d0b45194c0d95e296a34e7d78f4cd5257b3856d2c211cb`.
- **After** promoting `tool-before-watch-linux`, `tool-after-watch-linux` and
  their PascalCase pair: clean (exit 0) on 1.0.123, the same seven payloads.

Consequence: the four fixtures join `tool-before-bash` and `tool-after-bash`,
which stay. They pin the `posix` dialect by effect and the reference build's
shape. A Copilot record PR now needs the lane clean, and the Linux shell
exchange is.

### Hook progress lines (`progress`, `surface-probe-pty.mjs progress`)

Question: the hooks reference documents `{"type":"progress","message",
"temporary"?}` stdout lines as display-only timeline status, stripped before
the final answer is parsed. Is that a user-only notice channel for
`session.start.notify`, `turn.stop.notify` and `agent.stop.notify`?

Method: hooks on `sessionStart`, `preToolUse`, `subagentStop` and `agentStop`
print one kept and one temporary progress line, each carrying a nonce and
the hook's name, then a final answer. Only `sessionStart`'s answer carries
anything, an `additionalContext` marker, so only there does a run show
whether the answer was parsed; the other three answer `{}`. The first prompt runs an `explore` subagent through `task`. Headless
(`-p`, camelCase and PascalCase) and in the TUI (node-pty, the screen sampled
every 120 ms while each hook held its answer back for 2.5 s); each marker was
searched in stdout and stderr, on every sampled screen and the raw terminal
stream, in every file under `COPILOT_HOME`, and in every model request. The
hook ran in the form Hooknostic generates (`exec` + `args`, Node writing LF),
in that form with CRLF, and as a shell-form control (`powershell: & "node"
...`), the same command through the entry's shell string.

| Entry form | Progress lines | Model requests, session log | `sessionStart`'s answer after them |
| --- | --- | --- | --- |
| `powershell` (shell form) | shown: TUI timeline as `● <message>`, `-p` stdout | absent | applied (`additionalContext` reached the model) |
| `exec`, LF | shown nowhere | absent | dropped: no `hook.end` output, no context |
| `exec`, CRLF | shown nowhere | absent | dropped |
| `exec`, answer alone (control) | — | — | applied |

The progress lines behaved the same for every event and in both spellings.
Kept lines stayed in the timeline after the turn; the temporary ones from
different hooks did too, except that `sessionStart`'s temporary line was
replaced. The answer column is `sessionStart`'s alone: this probe cannot say
whether the `{}` the other events printed was parsed.

The `agentStop` and `subagentStop` answers are covered by the stop-notify
playback watch (`packages/cli/test/harness-playback.test.ts`,
`copilotStopNoticeWatch`), headless only, run on 1.0.101 and 1.0.123 on Windows
and in a Debian `node:24.23.0-bookworm` container on 2026-12-08. Each event has
a pair of sessions; the `subagentStop` pair runs an explore subagent through
`task`. In the watch session an `exec` entry printing a kept and a temporary
progress line and then `{decision: "block", reason}` showed neither line in
`-p` stdout or stderr or any model request, and its block forced no further
turn; a sibling answering `{systemMessage}` showed nothing either. In the
control session the same block alone, beside the same `systemMessage` sibling,
forced one more turn (a parent turn for `agentStop`, a subagent turn for
`subagentStop`) whose request carried the reason. So on `agentStop` and
`subagentStop` too, from an `exec` entry, a progress line is shown nowhere and
costs the hook its answer, on both builds and both platforms. `preToolUse`
answers after progress lines are unobserved. The same `subagentStop` entries in
the `powershell` shell form showed their progress line in `-p` output on
1.0.123 (`● <message>`).

The `subagentStop` sessions also showed that Copilot fires `agentStop` when a
subagent finishes, before `subagentStop`, on both builds; the payload, logged
on 1.0.123, carries the subagent's `agentId` as `sessionId`, with `agentType:
"explore"` and `parentAgentId`. A `{decision: "block"}` answer to that
`agentStop` did not keep the subagent going on either build: `subagentStop`
followed at once, no turn was added, and the reason reached no request. The `agentStop` pair therefore runs no subagent,
and the `subagentStop` pair registers no `agentStop` entry.

**Top-level and subagent `agentStop` (`turn.stop.prevent`).** The decoder maps
both `agentStop` calls to `turn.stop`; the subagent's carries
`correlation.agentId` and `parentAgentId` (fixture `turn-stop-subagent`, 1.0.101),
the top-level turn's neither. The `stop-prevent` playback drive
(`copilotSubagentStopBlockWatch`) pins the difference on 1.0.101 and 1.0.123, on
Windows and in a Debian container (2026-12-09). Two sessions run an explore
subagent, each with a native `agentStop` hook; one never blocks, the other blocks
only the subagent's `agentStop`. That block added no turn against the baseline,
and its reason reached no model request. Blocking the top-level `agentStop`
instead forced a turn that carried its reason. So `turn.stop.prevent` is
`approximate`: a prevention holds on the top-level turn only. A handler should
check `correlation.agentId`, and use `agent.stop.prevent` (`subagentStop`) to keep
a subagent going.

Consequence: the channel is user-only, but on 1.0.123 Copilot strips progress
lines only from a shell-form entry. Hooknostic generates `exec` entries, where
a progress line is never shown and, on `sessionStart`, `agentStop` and
`subagentStop`, costs the hook its answer, so the three `*.notify` cells stay
`unsupported`, now
with explicit rationales. Using the channel would mean generating a
shell-form entry for those events, which the 1.0.101 quoting failure of the
`command` form argued against; that is a decision for the owner, not a change
here. The shell form was probed on Windows only (`powershell`); Linux's `bash`
form was not.

### Prompt context (`prompt-context`)

Question: 1.0.101 dropped `userPromptSubmitted` `additionalContext`, so
`prompt.before.context.add` is emulated through `modifiedPrompt`. The
changelog says context from several such hooks reaches the model from 1.0.111,
and the hooks reference still says config-file `modifiedPrompt` is dropped.
What does each build deliver?

Method: one headless session per variant (`claude-sonnet-4.5`, completions),
a hook answering with nonce-marked fields, the first model request inspected
for each marker and its message, and the session log read. Variants:
`additionalContext` alone; two hooks each with one; `modifiedPrompt` alone;
both fields; the PascalCase top-level field; and the PascalCase
`hookSpecificOutput.additionalContext`. Run on 1.0.123, then on 1.0.111 and
1.0.110 (scratch installs) to place the change.

| Build | `additionalContext`, one hook | two hooks | `modifiedPrompt` | PascalCase top-level | `hookSpecificOutput` |
| --- | --- | --- | --- | --- | --- |
| 1.0.110 | reached the model | only the second hook's | replaced the prompt text | reached it | not probed |
| 1.0.111 | reached the model | both, in order | replaced the prompt text | reached it | not probed |
| 1.0.123 | reached the model | both, in order | replaced the prompt text | reached it | did not reach it |

Where it reached the model, the context was appended to the user's own message
as `\n\n<system_reminder>\n<context>\n</system_reminder>`, several hooks'
contexts joined by a blank line inside one reminder, after a `modifiedPrompt`
replacement when both were given. The session log recorded it in `hook.end`
and `user.message`.

Consequence: the profile splits at 1.0.111, the build that delivers every
hook's context and the first one these captures prove. From 1.0.111
`prompt.before.context.add` is `exact`, lowered to `additionalContext`; the
legacy profile keeps the `modifiedPrompt` emulation, which every probed build
still honours. Capability resolution takes the least capable level over a
range, so a target reaching back before 1.0.111 (the recommended
`>=1.0.101 <2` among them) stays emulated, and the generated shim decides its
channel at build time by the same test: native only for a range within
`>=1.0.111 <2`. `hooknostic dispatch` makes the same choice from the target's
range. A playback drive checks the native channel whenever the lane verifies
a build of 1.0.111 or later. Messages steered into a running turn (changelog
1.0.115) were not probed.

### Subagent stop guard (`subagent-stop`)

Question: the hooks reference says a custom agent's own scoped `Stop` hooks
stop counting after eight consecutive blocks, and its decision-control section
describes an eight-block runaway guard. On 1.0.101 a session-scoped
`subagentStop` hook blocked more than forty times. Does 1.0.123 bound it?

Method: the parent runs an `explore` subagent through `task`; a repository
`subagentStop` hook answers `{decision: "block", reason}` for its first forty
calls and `{}` after. The loopback model answers every subagent turn with
text, so only the hook keeps the subagent going. A second session gives a
custom agent (`.github/agents/probe.agent.md`) the same blocking hook as a
frontmatter `Stop` hook and runs it as the subagent.

Observation (1.0.123, Windows): the session-scoped hook was called 41 times,
and forty subagent requests followed a block; `stop_hook_active` was `false`
on the first call and `true` on every later one. The custom agent was
selected and ran, but its frontmatter `Stop` hook never started, so the
scoped guard could not be observed from `-p`; why it did not run is not
established.

Consequence: `agent.stop.prevent` stays `approximate`, its rationale now
naming 1.0.123: the eight-block guard does not bound the session-scoped hook
Hooknostic generates, and the canonical event has no `stop_hook_active`.

### Interactive approval (`interactive-approval-probe.mjs --loopback`)

Question: changelog 1.0.115 says Esc on a hook permission prompt now stops the
turn instead of letting the agent continue. What do Yes, No and Esc do on
1.0.123?

Method: the 1.0.101 pty driver, now able to script the call from the loopback
model. A `preToolUse` hook answers `permissionDecision: "ask"`; the scripted
shell call writes a marker file; the driver answers the dialog (`1. Yes`,
`2. No (Esc to stop)`) and reads the session log and the loopback's request
count. The loopback answers at once, so the driver no longer sends its second
Enter once the dialog is up: on the first loopback runs that Enter selected
Yes before the mode's own answer.

| Answer | Permission result | Command | After the answer |
| --- | --- | --- | --- |
| Yes | `approved` | ran | one more model request; the agent finished |
| No | `denied-interactively-by-user` | did not run | one more model request carrying "Denied by user via preToolUse hook prompt: approval probe"; the agent finished |
| Esc | `cancelled` ("Session aborted"), with an `abort` event (`user_initiated`) | did not run | no further request; the screen showed "Operation cancelled by user" |
| No, then Esc | as No | did not run | as No: the agent had continued before the Esc |

Consequence: `tool.before.requestApproval` stays `exact`. Each choice is the
user's, as the cell promises; the rationale now says No denies and lets the
agent continue while Esc denies and ends the turn.

### Approval and stop on 1.0.106 and 1.0.110 (2026-12-11)

Question: the profile for 1.0.106 to 1.0.110 inherited `tool.before.requestApproval`
`exact` and `turn.stop.prevent` `approximate` from the matrix the other lines
share, but no record observed either cell on those builds (ADR-0043).

Method: `interactive-approval-probe.mjs allow|no|esc --loopback` on Windows,
each build installed into a scratch npm prefix and selected with
`COPILOT_BINARY` (its native `copilot.exe`). The VS Code terminal this ran
from set `TERM_PROGRAM` and `VSCODE_*`, and Copilot then opened a
"Set up terminal" dialog before its prompt, so the probe never started. The
runs that completed removed those variables from the probe's shell first.

| Build | Yes (`allow`) | Esc (`esc`) | No (`no`) |
| --- | --- | --- | --- |
| 1.0.106, 1.0.110 | `approved`, the command ran, one more model request | `denied-interactively-by-user`, the command did not run, one more request carrying the denial: the agent continued | incomplete, twice: after Down and Enter the dialog stayed open on No |

**No, rerun on 2026-12-12** as a Windows user with no stored login (no
`Signed in to` line in any kept log):
- On 1.0.106 it timed out again with the dialog open, the cursor on No, and
  no reason field on screen. The session log's `permission.completed` was
  `denied-interactively-by-user` with no `feedback`. So the Enter, sent 300 ms
  after Down, was not taken, and the probe's closing `/exit` most likely
  selected No. On 2026-12-11 `feedback` was `"/exit"`, most likely the same
  closing `/exit` taken as feedback; whether a reason field was shown then is
  not established.
- On 1.0.110 the probe could not clear its folder (`EPERM`), most likely
  because the 1.0.106 run's process tree outlived its teardown.

The probe now waits on the screen before each key, confirms a No by the
session log, runs inside a Job Object from its creation and ends it, and retries
clearing its folder (`interactive-approval-probe.mjs` above). No ran again on
2026-12-13 and was inconclusive on both builds
([Runs without a stored login](#runs-without-a-stored-login-2026-12-13)).

So Esc on these builds denies and lets the agent continue, as 1.0.101 did, and
the 1.0.115 change (Esc ends the turn) is not yet in them. Copilot was signed
in to the account through a stored login, and fetched its managed-settings
policy (empty). Every model request went to the local playback model; no
Copilot model credit was spent ([Account isolation](#account-isolation); the
1.0.106 session logs show it, and 1.0.110's were overwritten by them).

No stop probe ran. `turn.stop.prevent`'s evidence, the 1.0.101 effect probe
and the `stop-prevent` playback drive, is from 1.0.101 and 1.0.123 only.

Consequence, as of 2026-12-11: `tool.before.requestApproval` stayed `exact`
in that profile, citing `copilot-interactive-approval-1.0.106` and `-1.0.110`
(Yes runs the call, Esc refuses it), and `turn.stop.prevent` was rated
`unsupported` there as an interim rating, until the stop probe and the No mode
ran on 1.0.106 and 1.0.110 as a Windows user with no stored login.

They ran on 2026-12-13
([Runs without a stored login](#runs-without-a-stored-login-2026-12-13)):
- `turn.stop.prevent` is `approximate` in that profile, citing
  `copilot-stop-prevent-1.0.106` and `-1.0.110`. The guard was verified on
  both builds, and that profile's rationale states what was observed there:
  nine blocks and eight continuations, then the turn ended. The rationale the
  profiles share states no guard count, since the 1.0.111 and later profile's
  evidence (the 1.0.123 playback) observed the top-level continuation and the
  ignored subagent block, but not a count; 1.0.101's profile states its own
  from the effect probe. From 2026-12-14 the 1.0.111 and later profile states
  its own too, from the stop probe on 1.0.111 and 1.0.123
  ([Runs without a stored login](#runs-without-a-stored-login-2026-12-14)).
- `tool.before.requestApproval` stays `exact`, citing the 2026-12-11 records
  and the clean ones, `copilot-interactive-approval-clean-1.0.106` and
  `-1.0.110`, which repeat Yes and Esc. No is still not established on these
  builds: Enter on No left the dialog unchanged on both, and the profile's
  rationale says so.
- The 2026-12-11 records stay as written (records are append-only), and the
  clean ones are cited beside them.

### Runs without a stored login (2026-12-13)

The probes #356 needed before merge, run as its probe list gives them.

How they were isolated:
- **A separate local Windows user with no stored GitHub login.** No
  credential or token variable was set, and no `--pass` was given. The only
  Copilot variable set was `COPILOT_BINARY`, set by the probe list to select
  the build; the runners read it themselves. Each launch drops every inherited
  `COPILOT_*` variable and credential from Copilot's environment, and refuses
  to start Copilot if one remains (`scripts/isolated-launch.mjs`).
- **The loopback playback model only.** No Copilot model credit was spent.
- **Each run's folders copied before anything could clean them**, and each
  kept run's Copilot process logs checked before the next run started
  (`scripts/copilot-account-check.mjs`): 103 Copilot process logs, every one account-checked, none with
  `Signed in to`, an account self-fetch or an account policy fetch (every
  policy line absent, source none).
- Each build was a native executable in its own scratch npm prefix,
  selected with `COPILOT_BINARY` (or first on `PATH` for a lane).

| Step | Build | Exit | Result | Record |
| --- | --- | --- | --- | --- |
| `surface-probe.mjs tools call-ids` | 1.0.108 | Copilot 0 | each call's own id, pre and post, both spellings | `copilot-tool-call-ids-clean-1.0.108` |
| `interactive-approval-probe.mjs no --loopback` | 1.0.106, 1.0.110 | probe 1 | inconclusive: `answer.outcome` `unchanged` | none |
| `interactive-approval-probe.mjs allow --loopback` | 1.0.106, 1.0.110 | probe 0 | `approved`, the command ran, one more model request | `copilot-interactive-approval-clean-<build>` |
| `interactive-approval-probe.mjs esc --loopback` | 1.0.106, 1.0.110 | probe 0 | `denied-interactively-by-user`, the command did not run, one more model request | `copilot-interactive-approval-clean-<build>` |
| `stop-prevent-probe.mjs` | 1.0.106, 1.0.110 | probe 0 | no problem; guard verified ([Stop prevention](#stop-prevention-stop-prevent-probemjs)) | `copilot-stop-prevent-<build>` |
| the Copilot playback lane | 1.0.106, 1.0.110, 1.0.123 | Vitest 0 | 106, 106 and 108 passed, none failed | none (not citable) |
| `surface-probe.mjs tools create-claude` | 1.0.110 | Copilot 0 | two permission requests, neither carrying an id | `copilot-permission-request-ids-1.0.110` |

**No on the dialog (2a).** The probe ran in its own Job Object (`job-launch.ps1`)
and confirmed each key on the screen. On both builds, after Down and Enter the
dialog was unchanged: the cursor on `2. No (Esc to stop)` and no reason field.
The probe recorded `unchanged` and exited 1, so the run is inconclusive, and
the reason-field follow-up did not run. No is not established on 1.0.106 or
1.0.110; on 1.0.101 and 1.0.123 it was. Whether these builds need a different
key to take No is open.

The kept terminal streams (`final.ansi`) show one more thing on both builds:
once the cursor was on No, Copilot showed the terminal's caret, placed at the
start of the No row's text, and hid it again on every redraw only to show it
there once more; with the cursor on Yes it stayed hidden. That is how a text
input draws its caret, so the No row may take typed text, with Enter on it
empty doing nothing. It is a lead, not a result: the 2026-12-11 run's
`feedback` of `"/exit"` fits it, but what that run showed on screen is not
known. `--no-plan` (approval-dialog.mjs `NO_PLANS`) lets the `no` mode answer
with other keys to test it: `digit` (`2` with the cursor on Yes), `down-lf`
(a line feed for Enter), `down-pause-enter` (Enter two seconds after the cursor
shows on No) and `down-note-enter` (a note typed on the No row, then Enter once
the selected No row shows it). The screen is read again immediately before
each key, and a key whose row is no longer selected is not sent. Each plan runs
in folders of its own. Every run records the session log's permission events
for the dialog's call as the answer settles (`answer.log`), and after teardown,
on every exit, `final.json`: the marker file, the build each `session.start`
reported, and every permission request and completion with its request and
call ids, kind and `decisionSource` (`reconcileSession`). A terminal whose
process exits while No settles is recorded as `exited`, never read from its
last frame. `final.json` is written inside the run's job; once the probe has
returned, after the job has ended and drained, `approval-reconcile.mjs
<probe folder> <out file>` reads the same session folder again, without
following links, so a batch can compare the two. These plans ran on
2026-12-14 ([Runs without a stored login](#runs-without-a-stored-login-2026-12-14)):
inconclusive on both builds under their fixed rules, with a lead recorded there.

**The lanes.** `HOOKNOSTIC_PLAYBACK=copilot` at 1.0.106, 1.0.110 and 1.0.123,
with `HOOKNOSTIC_PLAYBACK_VERSION` naming the build: the call-id test ("carries
each tool call's own id on its tool.before and tool.after"), the version pin,
`stop-prevent` and `stop-notify` passed at each. At 1.0.123 this needed the
native prompt-context case's launch fix in #356; the run before it failed only
that case, on the launch guard, before Copilot started. A playback result is
not a citable record (ADR-0043), and only harness-watch automation writes the
rolling playback record (ADR-0009), so the lanes are reported here and
nowhere else. They corroborate the call-id ratings and the stop probe.

### Runs without a stored login (2026-12-14)

Two questions, run as one batch on this branch's reviewed probe code, with
decision rules fixed and reviewed before the run:
- **A.** `turn.stop.prevent` from 1.0.111 had no citation (ADR-0043): the stop
  probe on that profile's floor, 1.0.111, and its newest validated build,
  1.0.123.
- **B.** What takes No on the 1.0.106 and 1.0.110 dialog, where Enter on No
  did nothing: four key plans on each build (`--no-plan`, above), after a
  control on 1.0.123 that must take No with Down and Enter.

How they were isolated:
- **A separate local Windows user with no stored GitHub login**, started once
  by the owner. Its first checks refused to go on unless it was that account,
  not elevated, with no stored GitHub, Copilot or Git credential, no login or
  token file, no variable that could carry a credential, and Git and npm
  unauthenticated. It ran only staged, hash-pinned scripts, from a folder only
  the owner could change, and the probe code from a bundle of the reviewed
  commit.
- **The loopback playback model only.** No Copilot model credit was spent.
- **Every probe attempt recorded before it started**, its whole folder kept
  after it and account-checked, and the check recorded; any failure there
  would have stopped the batch. 11 attempts: two stop-probe attempts of five
  headless sessions each, every session's own process log checked, and nine
  approval attempts of one session each. Their 19 Copilot process logs were
  checked during the run and all rechecked by the owner after collection:
  none with `Signed in to`, an account self-fetch or a policy fetch, and no
  Copilot home without a log.
- Temporary folders, the npm cache and the pnpm store private to the batch;
  each build a native executable in its own scratch npm prefix, selected with
  `COPILOT_BINARY`.

| Step | Build | Exit | Result | Record |
| --- | --- | --- | --- | --- |
| `stop-prevent-probe.mjs` | 1.0.111, 1.0.123 | probe 0 | no problem; guard verified ([Stop prevention](#stop-prevention-stop-prevent-probemjs)) | `copilot-stop-prevent-<build>` |
| `interactive-approval-probe.mjs no --loopback` (control, `down-enter`) | 1.0.123 | probe 0 | taken: `denied-interactively-by-user`, `decisionSource` `human_response`, in the log at settle and after the job drained; one more model request | none |
| the same, `--no-plan digit`, `down-lf`, `down-pause-enter` | 1.0.106, 1.0.110 | probe 1 | not taken: the dialog unchanged 15 s after the last key, the cursor on No; the log held the request and no completion, at settle and after the drain; no model request after the dialog | none |
| the same, `--no-plan down-note-enter` | 1.0.106, 1.0.110 | probe 4 | classed `reason-input` (below) | none |

**B, by the rules fixed before the run:** on 1.0.106 and 1.0.110 three plans
were not taken and one was classed `reason-input`, so both builds are
inconclusive. No stays not established on these builds, and
`tool.before.requestApproval` stays `exact` there (Yes and Esc are cited): no
record, and no rating or rationale change.

**What `down-note-enter` showed: an observation, not a result.** On both
builds, after Down, the note `HKNNOTE` typed onto the selected No row, and
Enter:
- the dialog closed;
- at settle, the session log already held the completion of the dialog's
  request (the same request and call ids): `denied-interactively-by-user`,
  `decisionSource` `human_response`, with the note as its feedback;
- the tool did not run (it reported a denial, and the marker file was never
  written), and the agent made one more model request, which carried the note;
- the reconcile after the job drained matched.

The probe classed this `reason-input` (exit 4) because its reason-line check
(`reasonPrompt`) matched the word "feedback" in the timeline line that reports
the denial, which reads "Denied by user via preToolUse hook prompt: approval
probe. The user provided the following feedback: HKNNOTE". No reason field
opened. Under the fixed rules that class is not taken, and the verdict stays
inconclusive.

Read with the three plans that were not taken, and with the caret drawn on the
No row (above), it suggests that on these builds the No row is a text input,
and No is taken only with a typed reason: Enter, a line feed, the choice's
number, or Enter after a pause, on the empty row, did nothing. That is a lead
for a future probe whose rules are fixed before it runs (for instance, one that
ranks a closed dialog with a matching human denial at settle ahead of any new
line, or whose reason-line check ignores the timeline's denial line), not a
result of this one.

### Stop prevention (`stop-prevent-probe.mjs`)

**Run on 1.0.106 and 1.0.110 on 2026-12-13, and on 1.0.111 and 1.0.123 on
2026-12-14** (results below). It runs only as
a Windows user with no stored GitHub login.
The Copilot binary can consult the account's stored Windows credentials
whatever model the run points it at: a loopback model keeps model credit
unspent, but does not keep Copilot from signing in. The process-log check
below only detects a sign-in after it has happened, so it cannot replace that
user ([Account isolation](#account-isolation)).

Question: on a given build, does a native `agentStop` block hold for the
top-level turn, is it ignored for a subagent, and does an eight-block guard
end a run of blocks? This capture checks the guard count as well as the
effect of a single block. In playback (`scripts/capability-evidence-drives.mjs`):
- `stop-prevent` requires the reason in the third request only and checks
  the ignored subagent block against a session without a block;
- `stop-notify` is partial evidence for `turn.stop.prevent`, as the drive
  table lists it. Its native control session shows a top-level block forcing
  one turn that carries its reason, and it runs an explore subagent for its
  separate `subagentStop` control. It does not test the eight-block guard.

Method: five headless sessions over the loopback model (`claude-sonnet-4.5`,
completions). Each has one native `agentStop` hook that appends every payload
it receives and the answer it emits to its log (`stop-prevent.mjs`,
`STOP_HOOK_SOURCE`).

| Session | Script | Hook | Holds when |
| --- | --- | --- | --- |
| `top-baseline` | text | never blocks | the hook ran for the top-level stop |
| `top-block-once` | text | blocks the first top-level stop | it emitted one block, the run made exactly one agent request more than the baseline, and that request, and no earlier one, carries the reason |
| `top-guard` | text | blocks every top-level stop, up to 40, each reason numbered | reported, not required: correlated block→continuation pairs, continuations, calls, `stop_hook_active` per call |
| `sub-baseline` | explore subagent through `task` | never blocks | a subagent `agentStop` (with `agentId`, `agentType`, `parentAgentId`) and a top-level one fired |
| `sub-block` | the same | blocks only a payload naming `agentId` | it emitted a block on the subagent's stop, blocked no top-level one, made **exactly** the baseline's number of agent requests, and no request carries the reason |

Each block's reason carries its number (`[block 1]`, `[block 2]`, ...). The
guard counts as verified only when all of these hold:
- each of the eight requests after the baseline's is matched to the block
  that caused it, its newest block reason being that block's;
- the turn then ends, with no ninth request;
- no request before the first block carried a block reason;
- the playback server reported no error;
- every call after the first was marked `stop_hook_active`.

A retry or resent request repeats a block number, and a continuation missing
its reason carries an older one. Either breaks the chain, so neither counts as
a turn. Otherwise the profile's rationale for that build leaves the guard out,
and `guard.unverified` says why. A playback error in any session is also a
problem in the verdict.

Safeguards:
- **Scratch install.** `COPILOT_BINARY` must be a native build under
  `--prefix`, never the global install (`assertScratchInstall`). That is
  checked before `surface-probe.mjs` runs `--version`.
- **Fresh folders.** The run gets a fresh folder under `--scratch`
  (`freshRunFolder`), and each session its own Copilot launch and
  `COPILOT_HOME` (`copilotEnv`, through `copilotEnvironment`).
- **Halt after each session.** Its `COPILOT_HOME` must hold a process log
  showing no sign-in and no account or policy fetch
  (`scripts/copilot-account-check.mjs`), checked first, whatever Copilot's
  exit; then Copilot must have exited 0. Otherwise the probe stops before the
  next session, a failed account check with exit 5, which no verdict gives.
- **Exit code.** The probe exits 0 only when the verdict
  (`evaluateStopPrevent`) finds no problem. A verdict with none supports
  `turn.stop.prevent` `approximate` for that build.

What it writes:
- each session's requests, hook records and verdict, in the run folder and in
  `captured/surface/<build>/stop-prevent/<run>/`;
- the session folders, Copilot's logs included, stay in the run folder.

Results, 2026-12-13, as a Windows user with no stored login
([Runs without a stored login](#runs-without-a-stored-login-2026-12-13)):

| Build | Probe exit | Top-level block | Subagent block | Guard | Problems |
| --- | --- | --- | --- | --- | --- |
| 1.0.106, 1.0.110 | 0 | holds: exactly one agent request more than `top-baseline`, and only it carries the reason | ignored: exactly `sub-baseline`'s agent requests, none carrying the reason | verified: nine calls and nine blocks, eight continuations, each correlated to its block, then the turn ended; `stop_hook_active` on calls 2 to 9; no playback error | none |

Each build kept five Copilot process logs, none with a sign-in or an account
or policy fetch. Records `copilot-stop-prevent-1.0.106` and `-1.0.110`
(`live-probe`, this README) report these runs, and the 1.0.106 to 1.0.110
profile's `turn.stop.prevent` cites them at `approximate`, and states this
count in its own rationale.

Results, 2026-12-14, as a Windows user with no stored login
([Runs without a stored login](#runs-without-a-stored-login-2026-12-14)), on
the 1.0.111 and later profile's floor and its newest validated build:

| Build | Probe exit | Top-level block | Subagent block | Guard | Problems |
| --- | --- | --- | --- | --- | --- |
| 1.0.111, 1.0.123 | 0 | holds: exactly one agent request more than `top-baseline`, and only it carries the reason | ignored: exactly `sub-baseline`'s agent requests, none carrying the reason | verified: nine calls and nine blocks, eight continuations, each correlated to its block, then the turn ended; `stop_hook_active` on calls 2 to 9; no playback error | none |

Each session's own Copilot home kept a process log, none with a sign-in or an
account or policy fetch. Records `copilot-stop-prevent-1.0.111` and `-1.0.123`
(`live-probe`, this README) report these runs, and the 1.0.111 and later
profile's `turn.stop.prevent` cites them at `approximate`, and states this
count in its own rationale.

### Root and child continuation flags

**Live probe, 2026-12-20.** Copilot CLI 1.0.101, 1.0.106, 1.0.128 and
1.0.129, Linux x64 (Ubuntu under WSL2), `-p`, loopback only. Run the
[playback suite](../harness-playback/README.md) with each build, selecting
`-t 'preventing the first stop|stop-time notifications'`. The generated
hook traces both the raw `stop_hook_active` and the optional SDK field.

- In `stop-prevent`, the script makes a tool call and completes it.
  Only the third agent request contained the generated hook's reason.
  The two root `agentStop` invocations reported `false`, then `true`.
- In `stop-notify`, the reply-only control instead has a **different**
  native entry request the continuation. The generated hook saw the
  same root transition.
- The `subagentStop` control adds exactly one child request with the
  requested reason. The child's two `subagentStop` payloads carried
  `false`, then `true`, but the child's `agentStop` carried `false`
  **both times**. All four events carried the child's id.

Copy the boolean only on a root `agentStop`. On the child's `turn.stop`
it would misidentify continued work as an initial response. Its separate
`agent.stop` retains the flag in `raw`.

### Stop transcript (`stop-transcript-probe.mjs`)

**Run on Windows 11, 2026-12-18, on 1.0.101, 1.0.105, 1.0.106, 1.0.110,
1.0.111, 1.0.123, 1.0.126 and 1.0.129**, each a native build in its own
scratch `npm install --prefix`, selected with `COPILOT_BINARY`. The date is
the capture host's local one; the events' own timestamps are UTC and read
2026-12-19. The builds cover the three profile ranges: their floors (1.0.101,
1.0.106, 1.0.111), the last build of the first two (1.0.105, 1.0.110), and
three later builds. The same eight builds were then run on Linux, in a
container ([On Linux](#on-linux), at the end of this section). Everything
before that subsection is the Windows runs', and every count in it is theirs.

Question: `turn.stop.lastMessage` is unrated, because the `agentStop` payload
carries no message text. Issue #422 reports that on 1.0.129 the file the
payload's `transcriptPath` names already held the turn's final
`assistant.message` when the hook started, in 5 of 5 stops. What does that
file hold when the hook starts, on which builds and in which cases, and which
of its events are this stop's turn?

```
COPILOT_BINARY=<build in prefix> node .capture/copilot/stop-transcript-probe.mjs --prefix <npm prefix> --scratch <dir> [--repeat <n>] [--latency <ms>] [--hook-delay <ms>] [case or group...]
node .capture/copilot/compile-stop-transcript.mjs [--replace] [--from <dir>]
```

Naming no case runs every headless one. The `tui` cases need a terminal and
run only when named. The compile writes nothing when it finds no run, or
would drop a build or case the committed file holds, unless given
`--replace`.

How the runs were isolated, as the `patch-rewrite` runs were:
- **Offline mode.** Every Copilot start the probe makes, `--version`
  included, sets `COPILOT_OFFLINE=true`. These runs were made as the Windows
  user whose stored login [Account isolation](#account-isolation) describes.
- **Each session's own launch and `COPILOT_HOME`** (`isolation.mjs`), a fresh
  run folder under `--scratch`, and a build that `assertScratchInstall`
  accepts. The model is the loopback server; no Copilot model credit was spent.
- **The checks.** After each Copilot process, the session's process logs must
  show no sign-in and no account or policy fetch (`assertNoCopilotAccount`),
  and must report `Running in offline mode`. Otherwise the session is recorded
  as discarded and the probe stops with exit 5. No session was discarded: 565
  sessions, 678 Copilot processes and 678 process logs, each reporting offline
  mode, `no authenticated GitHub host available` and a policy with
  `source=none`.
- **Earlier runs.** 38 sessions in 8 runs came first, while the probe was
  being written: the runs that found the two settings below, and three whose
  TUI driver never submitted its prompt. They ran the same way and are not in
  the file. Read afterwards, their 42 process logs reported offline mode, and
  none showed an account.

Method. Each case is one session against a scripted loopback model
(`stop-transcript-model.mjs`): one or two headless `-p` processes, the second
resuming the first's session with `--resume=<id>`, or for the `tui` cases one
interactive process with its prompts typed in turn. Every model step says a
marker of its own, so a read is judged against what the model said. The stop
hook is a native entry in the generated form (`"type":"command"`,
`"exec":"node"`, `args`). It reads its payload, then at once reads the file
the payload names and keeps those exact bytes. For 1.5 s it samples the
file's size every few milliseconds, records each change and keeps the file at
the first four, then reads it again. The model's `claude-sonnet-4.5` id runs
on the completions wire, and `gpt-5.4` on the Responses wire.

Two settings matter, each found by a run that went wrong first:
- **`--latency <ms>`** holds each model step's answer back. The loopback
  model answers at once, which no real model does. The recorded runs used
  1500 ms, and a set with none.
- **`--hook-delay <ms>`** holds the hook's first read back, to stand for a
  hook program that starts more slowly than this one.

The compiled runs are in `stop-transcript-observations.json`, with the
account's name redacted in every path. It has one entry per platform and
build (`platform`: `win32`, `linux`), from the platform each run's own
`summary.json` states.

After these runs the probe changed in three places:
- it builds each start's environment in the call that starts Copilot, where
  it had built it one call earlier, for the same folder and with the same
  settings;
- it imports the terminal host at the top, where it had imported it when a
  `tui` case began;
- `readSnapshot` reads an empty file as no line. Before, it read it as one
  line that did not parse. No kept read was empty.

After those edits, on 2026-12-18, the `baseline` group was run once more on
1.0.129 (`--latency 1500 --repeat 1 baseline`, Windows, offline; every process
log reported offline mode, and the probe exited 0). It made five stops. Each
first read came 67 to 77 ms after the payload's timestamp and lacked the
stop's events; each read that held them came at 102 to 106 ms; and the rule
gave the expected reply in all five. Its records were kept outside
`captured/`, so they are not in the compiled observations, and no count in
this section includes them. The other groups and builds were not run again.

`scripts/copilot-stop-transcript-probe.test.mjs` tests the hook program, the
rules and the redaction, on trimmed reads of the 1.0.129 runs.

#### Timing: the transcript is written about 100 ms behind

Copilot writes `events.jsonl` in batches. On every build, a hook that read
the file as soon as it had its payload read it too early:

| Timing | Stops (first entry), all eight builds | What the first read held |
| --- | --- | --- |
| model latency 1500 ms, no hook delay | 489 | 484 lacked the stop's own events, the turn's final `assistant.message` among them; they were readable within 1.5 s. 5 held them: `tui` stops whose first read came 113 to 167 ms after the payload's timestamp |
| model latency 1500 ms, hook delay 400 ms | 120 | all held them |
| no model latency, no hook delay | 120 | 96 found no file (`ENOENT`): the first stop of a session. 24 found the file without the stop's events: the stop of a resumed process |

Times are measured from the payload's `timestamp`, over the 609 stops whose
hook did not delay:
- the hook process started 30 to 139 ms after it (median 41 to 43 ms per
  build);
- in the 604 stops whose first read was too early, that read came at 47 to
  98 ms, and the stop's own events were readable at 101 to 130 ms (medians
  104 to 112 ms per build);
- in the other 5, the first read came at 113 to 167 ms and held them.

Those ranges are over both timings without a hook delay. The profile's
records (`copilot-stop-transcript-<build>`) quote each build's own ranges
over its latency-1500 stops only, the ones their counts are of. The two
timings differ at the edges on two builds:
- 1.0.105: the earliest too-early read with the model answering at once came
  at 63 ms, and with latency 1500 at 64 ms (64 to 82 ms);
- 1.0.126: with latency 1500 the stop's events were readable at 101 to
  108 ms; one stop with the model answering at once, which had found no
  file, read them at 113 ms.

In all 604, the first change to the file after that read brought the stop's
own events, and the file then ended with the final `assistant.message`,
`assistant.turn_end` and the `hook.start` of this very stop. In 5 of the 96
stops that found no file, the file was first seen empty, a few milliseconds
before its content. Once a read held the stop's `hook.start`, nothing more
was appended while the hook ran, in all 761 hook calls: the last read, 1.5 s
after the first, was the same size.

These runs did not reproduce the issue's 5 of 5. Its runs used a real model
and a hook that read at once, and how long after the stop that hook's first
read came is not known. One reading consistent with both: a hook whose first
read comes later than about 110 ms after the stop finds the final message, as
every such read here did, and a faster one, such as this probe's, reads a
file that ends before it. A real model was driven afterwards, and its
streaming changed nothing ([With a real model](#with-a-real-model)).

A read that came too early is not merely short. The last `assistant.message`
with text in it was:
- an earlier step's text (the preamble before a tool call);
- **the previous prompt's reply**, in a resumed session and in a `tui`
  session's second prompt;
- the reply the first stop was blocked on, at the stop after a block;
- a subagent's reply, at the parent's stop;
- the parent's preamble, at the subagent's stop.

Restricting the search to events after the last `user.message` does not cure
it: with no model latency the second prompt's own `user.message` was not in
the file yet either, and that rule returned the previous prompt's reply.

No read caught a line half written: all 1,878 reads kept (first, each change,
last) ended with a newline, and every line parsed as JSON.
All 1,021 `assistant.message` events in the sessions' final transcripts had a
string `content`.

#### What marks this stop in the transcript

One `hook.start` event records each stop, whichever entries are configured
(`agentStop`, `Stop`, or both, which share it). Its `data.hookType` is
`agentStop`, and `data.input` is the camelCase payload whole, `timestamp`
included:

```json
{"type":"hook.start","data":{"hookInvocationId":"…","hookType":"agentStop","input":{"sessionId":"<session>","transcriptPath":"<COPILOT_HOME>\\session-state\\<session>\\events.jsonl","stopReason":"end_turn","stop_hook_active":false,"cwd":"<project>","timestamp":1797640667350}},"id":"…","timestamp":"2026-12-19T00:37:47.350Z","parentId":"<the assistant.turn_end's id>"}
```

In every read that held the `hook.start` whose `data.input.timestamp` is the
payload's, the events before it were the turn's, whole: the rule below gave
the model's own text there in every stop. A PascalCase `Stop` payload states
the same instant as an ISO string (`"timestamp":"2026-12-19T00:37:47.350Z"`),
and its path under `transcript_path`: the same file. A `Stop` entry beside
`agentStop` ran after it had finished.

The events of one model step, on every build (1.0.129 shown, ids shortened;
`agentMode` is there from 1.0.106):

```json
{"type":"assistant.turn_start","data":{"turnId":"1","interactionId":"<interaction>","agentMode":"interactive"},"id":"…","timestamp":"…","parentId":"…"}
{"type":"assistant.message","data":{"messageId":"…","originatingMessageId":"<the user.message's messageId>","model":"hooknostic-playback","content":"<the step's text>","toolRequests":[],"interactionId":"<interaction>","turnId":"1","rte":false,"apiCallId":"chatcmpl-hkn-2"},"id":"…","timestamp":"…","parentId":"…"}
{"type":"assistant.turn_end","data":{"turnId":"1"},"id":"…","timestamp":"…","parentId":"<the assistant.message's id>"}
```

- **A turn here is one model step**, not one prompt. `turnId` counts the
  steps of a prompt from `"0"`, and a tool call's step ends before the next
  begins. `interactionId` names the prompt.
- **`data.content` was a string in every event**, empty for a step that only
  calls tools and for an empty reply. A step's text beside its tool calls is
  in the same event's `content`, with the calls in `toolRequests`.
- **Reasoning is not in `content`.** It is in `data.reasoningText` on the same
  event: on the completions wire from the stream's `reasoning_text` (a
  `reasoning_content` field sent beside it was not recorded), on the
  Responses wire from a reasoning item's summary, with `reasoningOpaque` and
  `reasoningBlocks`.
- **One other event carried a model's text**: the `tool.execution_complete`
  of a `task` call, whose `data.result.content` is the subagent's reply. It
  is a tool result in the parent's turn, not a message.
- **The Responses wire, from 1.0.123**, writes a step that holds a text item
  and a call item as two `assistant.message` events, with `chunkIndex` and
  `chunkCount`: the text, then the call with `content` `""`. A step with one
  message item is one event without them, a reasoning item beside it
  included. Up to 1.0.111 every step was one event, as on the completions
  wire.
- **A subagent's events are in the parent's file**; the subagent has none of
  its own, and its payload's `transcriptPath` names the parent's. Each of its
  events carries a top-level `agentId`, the payload's `agentId`, on every
  build. The top-level agent's events carry none. Its `assistant.turn_start`,
  `assistant.turn_end` and `hook.start` also carry `data.parentToolCallId`;
  its `assistant.message` does so only up to 1.0.111. Up to 1.0.111 a
  subagent's events had an `interactionId` of their own; from 1.0.123 they
  share the parent's.
- **A blocked stop's continuation is a `user.message`** whose `content` is
  the block's reason, with `data.delivery: "queued"` and a new
  `interactionId`. 1.0.129 marks it with a top-level
  `__copilotAgentStopContinuation: true`; earlier builds do not.
- **Links.** In all 761 hook calls the stop's `hook.start` had the
  `assistant.turn_end` before it as its `parentId`, and that turn end had the
  step's last `assistant.message` as its `parentId`.

#### The rule the runs support

For a stop's payload and the file it names:

1. Find the `hook.start` whose `data.hookType` is `agentStop` and whose
   `data.input.timestamp` is the payload's `timestamp` (as milliseconds). If
   the file does not exist or does not hold it, read again shortly, up to a
   bound; past the bound the message is absent.

   The probe's rule matched on the timestamp alone, and that is what ran.
   Read afterwards, the raw runs also show the stop's agent in that event,
   in all 761 hook calls:
   - every subagent stop's `hook.start` carried the payload's agent id
     twice, as its top-level `agentId` and as `data.input.agentId` (41 of
     41);
   - every top-level stop's carried neither (720 of 720);
   - `data.input.sessionId` was the payload's session id in all 761;
   - no two `hook.start` events shared a timestamp in any read, so the
     timestamp alone found the right one every time.

   The adapter's reader requires the agent and the session to agree as well
   ([What the adapter's reader does](#what-the-adapters-reader-does), below).
2. Take the events before it that carry the same top-level `agentId` as that
   `hook.start`: none, for the top-level agent.
3. Among them, take the last `assistant.turn_end` and the
   `assistant.turn_start` before it. If a `user.message` follows that turn
   start, the stop's own prompt has no finished step: absent.
4. The last `assistant.message` with a non-empty string `content` between
   that turn start and turn end is the message. If none has text: absent.

No stop fired with a model step open. Read afterwards from the sessions'
final transcripts, every `hook.start` of a stop had an `assistant.turn_end`
as its `parentId`, and that turn end had the same agent's last
`assistant.message` as its own: 729 of 729 such events on Windows (the 761
hook calls; a `Stop` entry beside `agentStop` shares the event) and 721 of
721 on Linux (753 hook calls). The nearest step event of the agent before the
`hook.start` was an `assistant.turn_end` every time, never an
`assistant.turn_start`.

On the first read that held the stop's `hook.start`, this rule matched what
the model had said in every stop that stated an expectation, on every build.
What it and the other rules gave, the builds agreeing unless a row says
otherwise:

| Case | This rule | Last text anywhere in the file | Last text after the last `user.message` |
| --- | --- | --- | --- |
| text; tool call then text; preamble and tool call then text | the final reply | the same | the same |
| resumed session, second prompt; `tui`, second prompt | the second reply | the same | the same |
| the last step's reply is empty, after a preamble and a tool call | absent | the preamble | the preamble |
| resumed session whose second prompt ends on an empty reply | absent | **the first prompt's reply** | absent |
| the stop after a block (text, or tools then text) | the continuation's reply | the same | the same |
| the stop after a block, the continuation's reply empty | absent | **the blocked reply** | absent |
| subagent's stop (text, or a tool call then text) | the subagent's reply | the same | the same |
| parent's stop after a subagent | the parent's final reply | the same | the same |
| parent's stop after a subagent, the parent's final reply empty | absent | **the subagent's reply** | **the subagent's reply** |
| Responses wire; reasoning on either wire | the final reply | the same | the same |
| `Stop` entry, alone or beside `agentStop` | the final reply | the same | the same |

For a turn whose last step said nothing, the turn's earlier text is also
available: the last text among the same agent's events after its last
`user.message` gave the preamble in the third row and nothing in the others.
At the second stop 1.0.123 and later fire after an empty reply (below), this
rule gave absent again, and the last text anywhere was still the preamble.

Three cases fire stops the rule answers with absent, or fire none:
- **An empty reply.** `agentStop` fires, on every build. What follows
  differs:
  - where the prompt's steps had called no tool, the session ended with
    `session.error` and `-p` exited 1 (`errorCode: "empty_turn"` from
    1.0.123);
  - where an earlier step had called a tool, the process ended without an
    error up to 1.0.111. From 1.0.123 Copilot added a `user.message` of its
    own (`Your previous response was empty. Please provide a concise summary
    of the work you completed and its result.`), asked the model again, and
    fired `agentStop` a second time; the second empty reply ended with that
    `session.error`. `-p` then exited 1 on 1.0.123 and 1.0.126, and 0 on
    1.0.129 (three sessions a build).
- **A failed model request** (HTTP 400, or 500 after five retries, on the
  first step, after a tool call, or on a resumed session's prompt): no
  `agentStop` fired, on any build, and `-p` exited 1. The transcript holds
  `assistant.turn_start`, `assistant.turn_end` with no `assistant.message`
  between them, and `session.error`.
- **An interrupted turn** was not driven here. On 1.0.123 Ctrl+C in the TUI
  fired no hook (`.capture/interrupt`).

Consequences:
- The evidence supports reading `turn.stop.lastMessage` from the transcript on
  all three profile ranges, each with a run on its own builds, as an emulation:
  the file is Copilot's own session log, whose format no document states.
- The read must wait for the stop's own `hook.start`, never take the file as
  it stands. A hook that does not wait reports nothing, or an earlier
  message, depending on how fast it starts.
- The search must be bounded by that `hook.start`, the agent and the model
  step. "The last message with text" reports another turn's or another
  agent's text in the three cases in bold. The adapter bounds it by the
  events' own links, not by a scan for the step (below).
- A subagent's `agentStop` also decodes to `turn.stop`; the rule gives the
  subagent's own reply there.
- The profile now rates `turn.stop.lastMessage` `emulated` on all three
  ranges, on these runs: one `copilot-stop-transcript-<build>` record per
  build probed, and one `copilot-stop-transcript-linux-<build>` record for
  the Linux runs below, each cited by the profile whose range holds its
  build. The
  generated hook process reads the file only when a `turn.stop` hook declares
  the field. It looks again every 20 ms until the read holds the stop's own
  `hook.start`, starts no wait once 1 s has passed since its first look, and
  reads at most the file's last mebibyte
  (`packages/adapter-copilot/src/transcript-read.ts`). The build adds that
  second to the `agentStop` entry's `timeoutSec` for such a hook. Five of
  these stops are fixtures (`fixtures/copilot/1.0`, the
  `turn-stop*-transcript` rows).

##### What the adapter's reader does

The four steps above are the probe's rule, and what the probe ran. The
adapter's reader (`packages/adapter-copilot/src/transcript.ts`) does not scan
for the step. It follows the events' own links, because a scan that crosses a
boundary it failed to see answers a shape nobody captured. Three experiments
on the kept runs, each a change made in memory to what was captured:

| Change | Stops or reads | The scan (steps 2 to 4) | The links |
| --- | --- | --- | --- |
| The final step's `assistant.turn_start` removed | 1,450 stops | the wrong text in 16 (every `empty-final` stop: the preamble); the right one in 513; absent in 921 | the stop's own message in 1,352, absent in the 98 whose final step said nothing; none wrong |
| The final step removed, its `hook.start` kept | 1,450 stops | an earlier step's text in 353 | absent in all 1,450 |
| An earlier stop's timestamp, of the same agent, put in the payload of an early read that held that stop | 256 reads | the earlier stop's text in 238 | not settled in all 256 |

The reader's rule:

1. **The marker** is the last `hook.start` with `data.hookType` `agentStop`
   whose `data.input` states the payload's `timestamp` (as milliseconds), its
   `sessionId` (`session_id`), and its agent: `data.input.agentId` and the
   event's top-level `agentId` both the payload's `agentId` (`agent_id`), and
   both absent for a top-level stop. A payload that states no timestamp or no
   session id is not looked for at all.
2. **Nothing unread after it, and not an ended invocation.** Every line after
   the marker is parsed. A `hook.end` there with the marker's
   `data.hookInvocationId` means that hook has finished. The marker is then
   an earlier stop's, and the read is not settled: this stop's own may not be
   written yet. A line there that is not a JSON object, and text after the
   last newline, leave the read not settled as well: either may be that
   `hook.end` half written, and the next look reads it whole. So does a
   `user.message`, `assistant.turn_start`, `assistant.message` or
   `assistant.turn_end` of the stopping agent after the marker: the agent has
   gone on, so that stop is over even with its `hook.end` missing. A marker with
   no invocation id, which no run shows, is declined without a wait.
3. **The links.** The event whose `id` is the marker's `parentId` must be an
   `assistant.turn_end` of the same agent. The event whose `id` is that one's
   `parentId` must be an `assistant.message` of the same agent. Both must
   state `data.turnId`, a string, and the same one.
4. **Nothing newer between.** From the linked message to the marker, no line
   may be the stopping agent's `user.message`, `assistant.turn_start`,
   `assistant.message`, or an `assistant.turn_end` other than the linked
   one, nor a line that is not a JSON object. Other agents' events, hook
   events and the agent's other events there are passed over.
5. **The message** is that event's `data.content` when it is a non-empty
   string. An empty one is absent.

Any break is absent, never the nearest text: an id that is missing or names
no event in the read, an event of another type or another agent, a line that
mentions a linked id and does not parse, a linked event before the bytes
read. The reader does not require the marker to be the file's last line.

What a read costs. A line is handed to `JSON.parse` only when it begins with
`{` and ends with `}`, and only where the rule reads it: a line that mentions
`hook.start` and `agentStop`, on the way back to the marker; every line after
the marker; a line that mentions a linked id; and every line between the
linked message and the marker but the linked turn end's. That is three
parses on a read as captured that holds the stop. It is not bounded by what
the file holds, so it is bounded by count: one call parses at most 2,048
lines, and with those spent it answers not settled if no marker was accepted
yet, and absent otherwise. A file of lines that are not wrapped in braces
costs no parse; a mebibyte of lines that are, and are not JSON, costs 2,048.
An `agentStop` `hook.start` line was 603 bytes or more with its newline in
the kept reads (3,853 of them), so a mebibyte holds at most 1,738.

The second and fourth steps, the turn ids as a requirement and the budget
were added on 2026-12-19, after a review built inputs the rule as first
committed answered wrongly: a `hook.end` cut short or written with an escape
(`hook.end`), which let an earlier stop's reply through, and a marker or
a turn end whose `parentId` led back to an earlier prompt's events. None is a
captured shape. What the kept reads say of the facts those steps rest on is
in the list below; the experiments' inputs were made in memory, as the three
above were.

What the raw runs show of the facts this rests on, read afterwards on every
build and both platforms:

- **The session.** `data.input.sessionId` was the payload's session id in all
  761 hook calls on Windows, all 753 on Linux and all 32 with a real model. A
  subagent's stop states the subagent's own id as its session, in the payload
  and in `data.input` alike.
- **What ties a `hook.end` to its `hook.start`.** Every `agentStop`
  `hook.start` carried a string `data.hookInvocationId`, and the session's
  final transcript held exactly one `hook.end` with it: 729 of 729 on
  Windows, 721 of 721 on Linux, 32 of 32 with a real model. Each was the next
  line, with the `hook.start`'s `id` as its `parentId`.
- **A stop's `hook.end` comes after its hooks.** No read a hook made held the
  `hook.end` of its own stop: none of the 3,707 reads with the loopback
  model, none of the 96 with a real one. A `Stop` entry beside `agentStop`
  shares the one `hook.start`, and ran after the first entry had finished:
  its 64 reads (32 on each platform) held the `hook.start` and no `hook.end`.
- **An earlier stop has ended.** Whenever a read held an earlier `agentStop`
  `hook.start` of the same agent, it held that one's `hook.end` too: 839 of
  839 times (420 on Windows, 419 on Linux), and 15 of 15 with a real model.
- **The turn.** Both linked events stated `data.turnId`, a string, and the
  two agreed, at every `hook.start`, and in every kept read that held a
  marker and its links (2,706 with the loopback model, 64 with a real one).
- **Nothing follows the marker.** In every read that held the stop's
  `hook.start` it was the last line (the same 2,770 reads), and every read
  ended with a newline: all 3,803, none ending inside a line. Every line of
  every read was a JSON object, wrapped in braces, and none was blank.
- **Nothing lies between the message and the marker but the turn end.** In
  those 2,770 reads the linked `assistant.turn_end` was the only line
  between the linked `assistant.message` and the `hook.start`. So no capture
  shows another agent's event, a hook event or any other line there: passing
  those over is the reader's policy, not a captured case.

Run over every kept read (2026-12-19), the reader gave the probe's rule's
answer on each: the same reads settled, with the same message or none.

| Reads | Kept | Not settled | A message | Absent | Differ from the probe's rule |
| --- | --- | --- | --- | --- | --- |
| Loopback model, Windows | 1,878 | 508 | 1,272 | 98 | 0 |
| Loopback model, Linux | 1,829 | 493 | 1,239 | 97 | 0 |
| Real model, Windows | 90 | 30 | 60 | 0 | 0 |
| Real model, Linux | 6 | 2 | 4 | 0 | 0 |

Every settled read of a stop that states an expectation gave it: 1,352 on
Windows and 1,318 on Linux. The other 18 on each platform are of the second
stop 1.0.123 and later fire after an empty reply, for which the cases state
none; the reader gave absent there, as the probe's rule did. All 64 settled
real-model reads gave the message the final transcript links to. No read
lost a message to the stricter rule.

Run again over the same 3,803 reads on the rule as amended that day (steps 2
and 4, the turn ids, the budget): every answer was the one the rule gave
before, read for read, so the table stands and no message was lost. No read
cost more than three parses.

Not driven: macOS; a model on GitHub's own provider, which the issue used,
and a real model on the Responses wire or in the TUI (one real model was
driven, on one endpoint: [With a real model](#with-a-real-model)); a turn
with parallel subagents or a background agent; a custom
agent; a stop after compaction; a session longer than two prompts; a host
under heavy load, where the 100 ms may stretch (four Linux stops below were
readable only at 150 to 171 ms); and builds after 1.0.129.

#### On Linux

**Run on 2026-12-18 (2026-12-19 UTC), on the same eight builds**, in Debian 12
containers of `node:24.24.0-bookworm`, the playback job's image, on Docker
Desktop's Linux engine (29.6.2, kernel 5.15 under WSL2), as the image's
unprivileged user with no capabilities, as the drift job starts its
containers. `stop-transcript-linux.sh` is the procedure:

```
IMAGE=node:24.24.0-bookworm
COMMON="--rm --init --user node --cap-drop ALL --security-opt no-new-privileges
  --mount type=bind,src=<checkout>,dst=/workspace,readonly
  --mount type=volume,src=hkn-stop-transcript,dst=/st"
docker run --rm --user root --mount type=volume,src=hkn-stop-transcript,dst=/st $IMAGE chown node:node /st
docker run --network bridge $COMMON $IMAGE bash /workspace/.capture/copilot/stop-transcript-linux.sh prepare <version>...
docker run --network none --dns-option timeout:0 --dns-option attempts:1 \
  -e HKN_NO_NETWORK_UID=1000 -e HOOKNOSTIC_PLAYBACK_NETWORK=none \
  $COMMON $IMAGE bash /workspace/.capture/copilot/stop-transcript-linux.sh run <version> [step...]
docker run --network none $COMMON --mount type=bind,src=<folder>,dst=/out $IMAGE \
  bash /workspace/.capture/copilot/stop-transcript-linux.sh export
```

Method, where it differs from the Windows runs:
- **Nothing Linux in the checkout.** The checkout is mounted read-only. With
  the network on, `prepare` copies it to a Docker volume, installs its
  dependencies there (node-pty, for the `tui` cases) and installs each build
  with `npm install --prefix /st/builds/<version> --ignore-scripts`. The
  positive network control (`scripts/assert-no-network.mjs --online`) passed
  first.
- **Sessions without network.** `run` starts under `--network none`, and
  `assert-no-network.mjs --offline` must pass before the probe starts: only
  the loopback interface, every public address unreachable, DNS failing. It
  passed in every container. The loopback model needed no change.
- **The container's own filesystem.** The sessions and their transcripts are
  on the volume, never on a bind mount of the Windows host.
- **The same probe and steps**: `baseline` five times at latency 1500, three
  times with the hook delayed 400 ms, three times with no latency; the other
  groups once at latency 1500; `tui` twice. The terminal host worked in the
  container.
- **Offline mode and the checks**, as on Windows, though a container holds no
  stored login. No session was discarded: 560 sessions, 672 Copilot processes
  and 672 process logs, each reporting offline mode, `no authenticated GitHub
  host available` and a policy with `source=none`.
- **Platform in the records.** Each run's `summary.json` states the platform
  the probe ran on, `linux` here and `win32` in the Windows runs, as it always
  did. The compile now makes one entry per platform and build, and never
  counts the two together. The eight Windows entries are the same after the
  Linux runs were added as before.
- **A shared host.** Up to three builds ran side by side, and the host was
  also running another session's test suite and a playback container at
  times. Each step's log records the container's load average, 0.18 to 1.95
  on 32 processors where a step began or ended. Two timing differences below
  were therefore run again while the host was quiet (4 to 11 % of its
  processors busy, sampled every five seconds).

Runs not in the file:
- **A first attempt at 1.0.101, 1.0.110 and 1.0.129 was set aside whole.**
  The script then removed the unpacked runtimes of every build's sessions
  after each step, the ones other containers were still running among them.
  One session's Copilot failed to start (`Failed to load package index …
  native runtime library not found`) and left no process log, so the probe
  stopped that run with exit 5. Three resumed processes and one `tui` session
  on 1.0.110 also failed in that attempt, and none did in the runs that
  replaced it. The script now keeps each build's
  sessions in a folder of that build's own and cleans only there. The 172
  sessions of that attempt are not used. Their other 206 process logs
  reported offline mode, and none showed an account.
- A first check of three cases on 1.0.129 (three sessions), before it.
- The two repeats on a quiet host, below (48 sessions). Their 58 process logs
  reported offline mode, and none showed an account.

**Results: the file is written behind on Linux too, by the same 100 ms.**
At latency 1500 with no hook delay, first-entry stops, times from the
payload's `timestamp`:

| Build | Stops | First read too early | Their first read at | Stop's events readable at | First read held them | Hook process started at |
| --- | --- | --- | --- | --- | --- | --- |
| 1.0.101 | 59 | 59 | 19 to 91 ms | 101 to 171 ms | 0 | 3 to 71 ms |
| 1.0.105 | 59 | 59 | 19 to 81 ms | 102 to 164 ms | 0 | 3 to 61 ms |
| 1.0.106 | 59 | 59 | 19 to 29 ms | 102 to 111 ms | 0 | 4 to 7 ms |
| 1.0.110 | 59 | 59 | 20 to 32 ms | 101 to 112 ms | 0 | 4 to 9 ms |
| 1.0.111 | 59 | 58 | 20 to 28 ms | 100 to 111 ms | 1, read at 112 ms | 5 to 94 ms |
| 1.0.123 | 62 | 58 | 21 to 97 ms | 101 to 110 ms | 4, read at 109 to 124 ms | 5 to 107 ms |
| 1.0.126 | 62 | 58 | 20 to 92 ms | 101 to 110 ms | 4, read at 106 to 126 ms | 5 to 109 ms |
| 1.0.129 | 62 | 60 | 20 to 94 ms | 101 to 109 ms | 2, read at 109 and 112 ms | 5 to 92 ms |

- With the hook delayed 400 ms, every first read held the stop's events (120
  of 120, read at 420 to 594 ms).
- With no model latency, 87 of 120 stops found no file, 23 found it without
  the stop's events, and 10 held them at once, read at 102 to 149 ms (five on
  1.0.123, three on 1.0.126, two on 1.0.129).
- Over all three timings, no read before 100 ms held a stop's events: the
  latest first read without them came at 98 ms, and the earliest first read
  with them at 102 ms.

What was the same as on Windows, compared build by build:
- **The write.** In all 580 hook calls whose first read was too early, the
  first change to the file brought the stop's own events, and the file then
  ended with the final `assistant.message`, `assistant.turn_end` and the
  stop's `hook.start`. Two of the 87 stops that found no file saw it empty
  first. Once a read held the `hook.start`, nothing more was appended while
  the hook ran, in all 753 hook calls. All 1,829 reads kept ended with a
  newline, with every line parsing, and all 1,012 `assistant.message` events
  had a string `content`.
- **The shapes.** For every case on every build, the session's event sequence
  is the one the Windows run of that build recorded, and the events the rule
  reads have the same keys, top-level and in `data`. The four payloads
  (`agentStop` and `Stop`, top-level and subagent) have the same keys. The
  path is a POSIX one, `<COPILOT_HOME>/session-state/<session>/events.jsonl`,
  under `transcriptPath`, and the same file under `transcript_path` in all 24
  sessions with both entries.
- **The stop's mark.** `hook.start`'s `data.input.timestamp` was the
  payload's in all 753 hook calls, and no two shared one. Every subagent
  stop's carried the payload's agent id twice, top-level and in `data.input`
  (40 of 40), every top-level stop's neither (713 of 713), and
  `data.input.sessionId` was the payload's in all 753.
- **The rule.** It gave what the model had said in all 744 hook calls that
  stated an expectation, and absent in the same cases as on Windows. Each
  case's row in the table above reads the same on Linux, build for build.
- **Failed requests** fired no `agentStop` on any build, and `-p` exited 1.
- **Build differences** fall on the same builds: the Responses wire's two
  events from 1.0.123, Copilot's own message after an empty reply from
  1.0.123, and each case's exit codes.

What differed, all of it timing:
- **The hook starts sooner.** Where nothing held it back, the hook process
  started 3 to 9 ms after the payload's timestamp, and its first read came
  at 19 to 32 ms. On Windows the process never started before 30 ms (median
  41 to 43 ms a build) and the earliest read came at 47 ms. So on Linux a
  hook that reads at once is further ahead of the write, about 80 ms.
- **From 1.0.123, the first stop of a headless process starts its hook
  late.** Counting hook starts of 30 ms or more, over the stops whose hook
  did not delay:

  | Build | First stop of a `-p` process | Later stops of a process, subagent stops, `tui` stops |
  | --- | --- | --- |
  | 1.0.101 to 1.0.110 | 0 of 228 | 4 of 68: the four `tui` stops below |
  | 1.0.111 | 1 of 57 (94 ms) | 0 of 17 |
  | 1.0.123 | 57 of 57 (34 to 132 ms) | 0 of 20 (5 to 7 ms) |
  | 1.0.126 | 57 of 57 (35 to 109 ms) | 0 of 20 (5 to 8 ms) |
  | 1.0.129 | 22 of 57 (up to 105 ms) | 1 of 20 (63 ms) |

  It is the build, not the load: 1.0.129 ran beside 1.0.101 and 1.0.110,
  which showed none. Run again on a quiet host, side by side, `baseline` at
  latency 1500 gave 24 of 25 stops at 29 to 92 ms on 1.0.126 and none of 25
  on 1.0.110 (5 to 6 ms). The Windows runs show no such step between builds.
  Why is not established. It is why some headless first reads held the
  stop's events on these builds: they came after 100 ms.
- **Four `tui` stops were readable only at 150 to 171 ms**: the first stop
  of three sessions on 1.0.101 and one on 1.0.105. Their hook started at 48
  to 71 ms, and the stop's events landed about 100 ms after that. Two other
  builds were running beside each. Run again alone on a quiet host, the
  same eight sessions gave hook starts of 3 to 5 ms and events readable at
  104 to 109 ms in all twelve stops. So load is the likely cause, not an
  established one. No Windows stop was readable later than 130 ms.

Consequence: none for the rule. Linux has the same lag and the same shapes,
so the same wait for the stop's own `hook.start` applies, and the slowest
stop seen here, 171 ms, is well inside the adapter's 1 s. The profile cites
these runs beside the Windows ones, one `copilot-stop-transcript-linux-<build>`
record per build, and its rationale no longer lists Linux as not established.

#### With a real model

Question: every run above used the loopback model, which answers whole and
at once, or after a fixed wait. Issue #422's runs used a real model, whose
reply streams. Does streaming change what the file holds when the hook
starts: is the message written sooner, or piece by piece, or the hook started
later?

**Run on 2026-12-18 (2026-12-19 UTC), on 1.0.129, 1.0.101 and 1.0.110 on
Windows 11 and on 1.0.129 in the Linux container**, against
`halogen-qwen3.8-flash-next` through the owner's OpenAI-compatible BYOK
endpoint, on the completions wire, streaming. It is not GitHub's provider:
no Copilot model and no account was used.

```
COPILOT_BINARY=<build in prefix> node .capture/copilot/stop-transcript-provider-probe.mjs --prefix <npm prefix> --scratch <dir> --pass COPILOT_PROVIDER_BASE_URL,COPILOT_PROVIDER_API_KEY,... [--repeat <n>] [case...]
node .capture/copilot/compile-stop-transcript-provider.mjs [--replace]
```

`stop-transcript-probe.mjs` passes nothing on, and stays so. This is a runner
of its own, `stop-transcript-provider-probe.mjs`, with the same hook program
and the same rules (`stop-transcript.mjs`).

How the runs were made:
- **The provider by name.** Copilot gets only the variables `--pass` names,
  read from the runner's own environment: `COPILOT_PROVIDER_BASE_URL`,
  `_TYPE` (`openai`), `_WIRE_API` (`completions`), `_API_KEY`, `_MODEL_ID` and
  `_WIRE_MODEL` (both the model's id), and the two token limits. No value was
  on a command line.
- **Offline mode still.** Every start sets `COPILOT_OFFLINE=true` after the
  passed variables, and the same process-log checks apply. Offline mode works
  with an endpoint that is not on loopback: every session completed, and all
  32 process logs reported offline mode, `no authenticated GitHub host
  available` and a policy with `source=none`, with no sign-in and no account
  or policy fetch.
- **The key.** After each session the runner searches every file the session
  left, and the session's own record, for the passed key's value, before it
  keeps anything. It was in none: not in Copilot's logs, its session state,
  the hook's reads or the records.
- **One session at a time**, 27 in all: 32 Copilot processes, 32 stops, and 43
  model steps, each one streamed completion by Copilot's own
  `session.usage_record`.
- **On Linux** the container ran with the network on (`--network bridge`),
  since the endpoint is not on loopback, so without the no-network check
  (`stop-transcript-linux.sh provider`).
- Each session's unpacked runtime is removed once its checks are done.

Method. A real model cannot be scripted, so each prompt asks for a marker
line, and what the model said is established apart from the hook's reads, in
two ways: what `-p` printed on stdout, and the message the stop's own
`hook.start` leads to by `parentId` in the session's final transcript. While
each Copilot process ran, the runner also read the transcript every 20 ms and
kept each change, with the moment it saw it. Five cases: a short reply; a long
one (about 350 words, then the marker line); a tool call then a reply; a
preamble beside a tool call, then a reply; and a second prompt in a resumed
session. Each three times on 1.0.129, once on 1.0.101 and 1.0.110, and the
long and preamble cases once on Linux. The compiled runs are in
`stop-transcript-provider-observations.json`, a file of their own:
`stop-transcript-observations.json` is unchanged.

The model did as asked in every session: every reply held its marker line,
the preamble came beside the call in one step, and the tool case's call came
with no text.

**Results: streaming changed nothing about what a read finds.**

| Build | Stops | First read lacked the stop's events | Hook process started at | First read at | Stop's events readable at |
| --- | --- | --- | --- | --- | --- |
| 1.0.129, Windows | 18 | 18 | 37 to 43 ms | 65 to 73 ms | 102 to 107 ms |
| 1.0.101, Windows | 6 | 6 | 40 to 47 ms | 66 to 77 ms | 105 to 114 ms |
| 1.0.110, Windows | 6 | 6 | 36 to 40 ms | 64 to 70 ms | 103 to 107 ms |
| 1.0.129, Linux | 2 | 2 | 6 ms | 24 and 25 ms | 104 ms |

- **The message was first seen whole, after the stream ended.** The streams
  lasted 6 to 9 s for the short replies and 17 to 56 s for the long ones
  (2,077 to 2,286 characters of reply, 636 to 4,614 output tokens, 156 to
  4,151 of them reasoning). While a step streamed, the file did not change: the
  longest stretch without a change seen was 55.8 s. Each of the 43 steps left
  one `assistant.message`, first seen 107 to 153 ms after its own timestamp,
  whole, in the change that also brought the step's `assistant.turn_end`.
- **No partial message and no delta event was seen.** Every change the runner
  saw was an append that ended on a line end, 4 or 5 a process. The event
  types are the loopback runs' own; none is a delta.
- **What the 20 ms sampling can and cannot show.** The runner read the file
  every 20 ms, so a change it saw is what the file gained between two reads,
  not one write. These runs show that no read found a message in part, and
  that a message and its turn end were never seen apart. They do not show
  that Copilot wrote each message in one physical write: several writes
  inside one 20 ms interval look the same.
- **The same lag at the stop.** All 32 immediate reads lacked the stop's
  events, and they were readable 102 to 114 ms after the payload's timestamp.
  The hook started no later than in the loopback runs, and the file was
  written no sooner. Nothing was appended after the stop's `hook.start` in any
  of the 32, and all 96 reads kept ended with a newline, every line parsing.
- **An immediate read was wrong here too.** The last message with text in it
  was absent in 21 of the 32, the preamble in 6, and the previous prompt's
  reply in 5.
- **The rule gave what the model said, in all 32.** Its answer was the whole
  of what `-p` printed in the 21 stops of one-step turns, and the end of it
  in the 11 where a tool call's lines came first. It was the message the
  `hook.start` leads to by `parentId` in all 32, through an
  `assistant.turn_end` each time.
- **Reasoning stayed out of `content`.** All 43 messages carried
  `reasoningText`, 24 to 14,759 characters, and a string `content`; no content
  held a `<think>` tag. In six short final steps the two were the same
  string, the asked marker line: the model's whole reasoning was that line.
  There `-p` printed the line once.
- **The shapes are the loopback runs'.** For each case, the event order is
  that of the loopback run of the same build and platform. The events the
  rule reads have no key those runs lacked, and the payload has the same
  keys. What differs is values: the model's id in `data.model` and in
  `session.model_change`, the provider's completion and tool call ids, the
  token counts, and the stream's times in `session.usage_record` (`duration`,
  `timeToFirstTokenMs`, `interTokenLatencyMs`).

So the issue's 5 of 5 at an immediate read did not reproduce with a real
model either, on its own build and platform: 18 of 18 immediate reads there
lacked the final message. Streaming does not explain it. What these runs
leave is when that hook's first read came, which the issue does not say, or
something of GitHub's own provider, which was not driven.

Covered: one model, one OpenAI-compatible endpoint, the completions wire,
headless `-p`, one build in each profile range on Windows and the newest on
Linux. Not covered: a model on GitHub's own provider (the issue's event
carries `providerId: "copilot"`, which no event here has); a real model on
the Responses wire, in the TUI, with a subagent, after a blocked stop, or
replying with nothing; and any other real model or endpoint.

Consequence: none for the rule or the reader. The wait for the stop's own
`hook.start` is needed with a real model exactly as with the loopback one.

#### The dispatcher's looks

Question: the probes above read the file with a hook of their own. How does
the adapter's generated hook fare in real sessions: on which look does its
wait (`packages/adapter-copilot/src/transcript-read.ts`) hold the stop, and
how long does it wait?

This measures the shim's wait, not a harness fact, so it has no validation
record. **Run on 2026-12-18 and 2026-12-19**, on the reader as first
committed, which found the stop by the same `hook.start`, with the same poll
and bound, and then six stops again on the reader as it stands (below).

How it was measured:
- **The trace.** With `HOOKNOSTIC_DEBUG=1` the shim writes one line a stop:
  `stop transcript held this stop on look N, after W ms`. Copilot keeps only
  a hook's parsed stdout (`hook.end`), so that line is in nothing a session
  leaves.
- **A scratch-side drive, not committed.** It reused the playback harness's
  own build and launch (`buildPlaybackArtifact`, `startModelPlayback`,
  `playbackLaunch` and `runLaunched` in
  `packages/cli/test/harness-playback.ts`), and preloaded a recorder into each
  hook process (`NODE_OPTIONS=--import`) that kept its stdin, its stderr with
  the time of each write, and its exit code.
- **The first look's time** is the time the trace line was written, less the
  wait it reports, less the payload's timestamp.
- **The preload's own cost.** It adds 5 to 7 ms to a Node start on Windows and
  4 to 5 ms on Linux (medians of 40 starts). A hook without it looks that
  much sooner.

**With the loopback model.** The lane's `rewrite` script (a shell call, then
a reply). A run is one build on one platform at one latency, a row of the
table: 20 sessions, and 5 more whose first stop is blocked once, so 25
sessions and 30 stops. At a model latency of 1,500 ms, 12 and 4: 16 sessions
and 20 stops; a loopback proxy held each completion back, the playback model
having no delay of its own. Windows 11 with Node 24.20.0, and Linux in a
`node:24.24.0-bookworm` container, loopback only
(`scripts/without-network.sh`). Ten runs: 205 sessions (123 on Windows, 82 on
Linux), one Copilot process and one process log each, and 250 stops. All 205
process logs reported offline mode and no sign-in. (This paragraph said 164
until 2026-12-19. The runs' own records count 25 or 16 logs a run, each
offline and none signed in, 205 in all; 164 is what four of the five build
and platform pairs come to, at 41 sessions a pair, and how it was arrived at
is not recorded.)
Times are milliseconds after the payload's timestamp, as
minimum/median/maximum.

| Platform, build, latency | Stops | Held on look | Not held | Waited, ms | Hook process began | First look | Held at |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Windows 1.0.101, 0 | 30 | 1: 6, 2: 24 | 0 | 1/23/26 | 26/39/60 | 82/97/115 | 103/118/127 |
| Windows 1.0.101, 1,500 | 20 | 1: 1, 2: 19 | 0 | 1/23/25 | 37/40/47 | 88/100/107 | 104/122/130 |
| Windows 1.0.110, 0 | 30 | 1: 5, 2: 25 | 0 | 1/22/25 | 35/39/50 | 81/97/114 | 104/117/123 |
| Windows 1.0.110, 1,500 | 20 | 1: 5, 2: 14, 3: 1 | 0 | 1/22/42 | 33/40/48 | 77/99/111 | 103/115/125 |
| Windows 1.0.129, 0 | 30 | 1: 4, 2: 26 | 0 | 1/23/31 | 35/38/44 | 86/97/110 | 106/117/130 |
| Windows 1.0.129, 1,500 | 20 | 1: 5, 2: 15 | 0 | 1/22/26 | 35/41/50 | 80/97/113 | 103/116/124 |
| Linux 1.0.101, 0 | 30 | 4: 9, 5: 21 | 0 | 60/81/82 | 3/4/5 | 37/42/48 | 104/121/124 |
| Linux 1.0.101, 1,500 | 20 | 4: 13, 5: 7 | 0 | 60/61/82 | 3/4/5 | 38/44/52 | 103/111/125 |
| Linux 1.0.129, 0 | 30 | 4: 21, 5: 9 | 0 | 60/61/81 | 4/5/6 | 38/42/49 | 101/105/122 |
| Linux 1.0.129, 1,500 | 20 | 4: 18, 5: 2 | 0 | 61/61/82 | 5/5/6 | 39/43/47 | 102/105/121 |

Every stop carried the script's reply as its `lastMessage`, and every hook
process exited 0. The late hook start the Linux runs above show from 1.0.123
did not appear in these: none of the 50 Linux stops on 1.0.129.

**With a real model.** A plugin built with `hooknostic build` (package
delivery) whose `turn.stop` hook declares `lastMessage` and writes down what
it was handed, loaded with `--plugin-dir`. The model, the endpoint and the
offline rules are those of [With a real model](#with-a-real-model). Five
prompts: a short reply; a long one, about 350 words and then a marker line; a
tool call then a reply; a preamble beside a tool call, then a reply; and a
second prompt in a resumed session. Three times each on 1.0.129 and once each
on 1.0.101 and 1.0.110, on Windows: 25 sessions, one at a time. The resumed
case is one session run by two Copilot processes, each with its own stop, so
30 Copilot processes and 30 stops, which the table counts. (This paragraph
said 27 sessions until 2026-12-19: the number of session logs the drive
kept, these 25 and the control's two, below.)

| Build | Prompt | Stops | `lastMessage` is the reply `-p` printed | and the message the `hook.start` links to | Held on look | Waited, ms |
| --- | --- | --- | --- | --- | --- | --- |
| 1.0.129 | short | 3 | 3 | 3 | 2: 3 | 21/22/23 |
| 1.0.129 | long | 3 | 3 | 3 | 1: 2, 2: 1 | 1/1/22 |
| 1.0.129 | tool call, then a reply | 3 | 3 | 3 | 2: 3 | 22/22/23 |
| 1.0.129 | preamble beside a tool call, then a reply | 3 | 3 | 3 | 1: 2, 2: 1 | 1/1/22 |
| 1.0.129 | two prompts, the second resumed | 6 | 6 | 6 | 1: 2, 2: 4 | 1/22/26 |
| 1.0.101 | all five | 6 | 6 | 6 | 2: 5, 3: 1 | 22/22/42 |
| 1.0.110 | all five | 6 | 6 | 6 | 1: 3, 2: 3 | 1/21/24 |

- **All 30 were held**: on look 1 in 9, look 2 in 20 and look 3 in 1, after 1
  to 42 ms. The hook process began 38 to 46 ms after the payload's
  timestamp, first looked at 83 to 111 ms, and held the stop at 102 to
  131 ms.
- **The message was the reply, exactly.** `-p` prints the reply and two
  newlines, after any earlier step's text and tool line. That reply equalled
  `lastMessage` character for character in all 30, the long ones (2,094 to
  2,544 characters) whole. It was also the message the stop's own
  `hook.start` links to in the session's final transcript, in all 30.
- **No reasoning.** The model's reasoning text was in every session's
  transcript and in no `lastMessage`.
- **The sessions were unaffected**: every Copilot process and every hook
  process exited 0, one hook process a stop, and nothing of the trace reached
  Copilot's stdout.
- **The control.** The same plugin without the declaration, two sessions on
  1.0.129, a Copilot process and a stop each: no `lastMessage`, and no look.
- **Offline, and the key.** All 32 process logs, the 30 processes above and
  the control's two, reported offline mode, no authenticated GitHub host and
  a policy with no source. The provider's key
  was read in the drive's own process and set only in the Copilot child's
  environment; every kept file was searched for its value, which was in none.

**On the reader as it stands** (the links, the session and the ended
invocation; 2026-12-19): the same plugin, rebuilt, on 1.0.129 on Windows, the
five prompts once each, six stops. All six were held, on look 1 in one and
look 2 in five, after 1 to 24 ms. The first look came 94 to 101 ms after the
payload's timestamp, and the stop was held at 102 to 125 ms. `lastMessage`
was the reply `-p` printed and the message the `hook.start` links to in all
six, the long reply (2,163 characters) whole, with no reasoning text in any.
The rebuilt plugin's `agentStop` entry had `timeoutSec: 11`, and the
control's 10. All six process logs reported offline mode, and the key's
value was in no kept file.

Not run again through Copilot on the rule as amended later that day (what
follows the marker, the turn ids, nothing newer between, the parse budget,
the build's gate). What stands in for it is the replay above: that rule gave
the earlier rule's answer on all 3,803 kept reads, and on the final
transcripts of the 30 real-model stops here, cut after each stop's
`hook.start`, it gave what the shim had handed the hook in all 30.

What this shows, and what it does not:
- **On Windows the hook's own start uses up most of the 100 ms.** Its process
  began 26 to 60 ms after the timestamp and first looked at 77 to 115 ms, so
  it held the stop on its first or second look, its third in two stops, and
  waited at most 42 ms.
- **On Linux it starts sooner and waits longer.** The process began at 3 to
  6 ms and first looked at 37 to 52 ms, so it needed four or five looks and
  waited 60 to 82 ms.
- **Either way the stop was held 101 to 131 ms after the timestamp**, and
  none of the 286 stops was missed or came near the 1 s bound.
- **Not covered**: a host under load; macOS; a real model on Linux; a
  subagent's stop, or the TUI, through the shim; builds other than these; a
  plugin whose bundle starts faster or slower than these; and a stop that
  reaches the bound.

### Plugin hooks and the sandbox (`plugin-env`)

Question: the hooks reference says repository, user and plugin command hooks
run inside the session sandbox, and that "a plugin hook can write to its data
directory (`$COPILOT_PLUGIN_DATA`)". On 1.0.101 a plugin hook saw
`PLUGIN_ROOT` but no `PLUGIN_DATA`. What does the generated dispatcher's
process get on 1.0.123, and what may it write?

Method: a `--plugin-dir` package laid out as Hooknostic generates one
(Agent Plugins `plugin.json`, `com.github.copilot/hooks/hooks.json` running
`exec: "node"` with `${PLUGIN_ROOT}/runtime/env-probe.mjs <event>`). On
`sessionStart` and `preToolUse` the script records its environment and cwd
and tries a write in the data directory, the plugin root, the project, the
temp directory, and a directory outside all of them (this checkout's ignored
`captured/`). Its record also rides back as `sessionStart`
`additionalContext`, so a blocked log write still leaves the result in the
model request. Run once plain and once with `--sandbox` (Windows 11; the
`EPERM` results show the sandbox was enforced).

| | Plain | `--sandbox` |
| --- | --- | --- |
| `PLUGIN_ROOT`, `COPILOT_PLUGIN_ROOT`, `CLAUDE_PLUGIN_ROOT` | the plugin directory | the same |
| `COPILOT_PLUGIN_DATA`, `CLAUDE_PLUGIN_DATA` | `$COPILOT_HOME/plugin-data/_direct/<hash>` | the same |
| `PLUGIN_DATA` | unset | unset |
| also set | `COPILOT_PROJECT_DIR`, `CLAUDE_PROJECT_DIR`, `COPILOT_HOOK_DIR` (the hooks file's folder), `COPILOT_HOOK_DEPTH=1`, `COPILOT_CLI=1` | the same |
| cwd | the plugin root | the plugin root |
| write: data directory, project, temp | ok | ok |
| write: plugin root, outside | ok | `EPERM` |

Consequence: no code change. The generated dispatcher reads the plugin root
and writes nothing, so it runs as before inside the sandbox, as it did here.
A portable handler that writes files is held to the data directory, the
project and temp when the user turns the sandbox on; Hooknostic surfaces
`ctx.plugin.root` but no data directory to handlers, so naming one for hooks
(from `COPILOT_PLUGIN_DATA`) would be a proposal of its own. Copied installs
(`installed-plugin-probe.mjs`) and Linux were not re-probed.

### Lifecycle and trust notes (`trust`, `surface-probe-pty.mjs session-end`, `subagent-response`)

Three changelog claims, each checked on 1.0.123 by effect, and one documented
policy that was not:

- **Plugin hooks in an untrusted folder** (changelog 1.0.119). A repository
  `sessionStart` hook and a `--plugin-dir` one, run once with `--trust-folder`
  and `COPILOT_ALLOW_ALL=true`, once with neither (`COPILOT_ALLOW_ALL=1`
  approves tools without trusting the folder): trusted, both ran; untrusted,
  only the plugin's did. Trust stays a prerequisite of project delivery only;
  `docs/installing-artifacts.md` says so.
- **`sessionEnd` before the first prompt** (changelog 1.0.115). A TUI session
  closed with `/exit` before any prompt fired neither `sessionStart` nor
  `sessionEnd`; a control that sent one prompt fired both, `reason:
  "user_exit"`. The pair stays balanced; the `session.end.observe` rationale
  says so.
- **`subagentStop` `modifiedResponse`** (hooks reference only). A hook
  answering `{modifiedResponse: <marker>}` replaced the subagent's own text in
  the task result the parent's next request carried; the original was absent
  from it, and `-p` printed the replacement. No capability id names a
  subagent-result rewrite, so this stays evidence for a proposal.
- **Enterprise policy.** The hooks reference documents
  `strictPluginOnlyCustomization` (blocks standalone user and repository
  hooks; the 2026-11-16 changelog extends it to skills, custom agents, MCP
  servers and extensions) and `allowManagedHooksOnly` (only managed hooks and
  hooks of plugins managed settings require). Probing them needs managed
  settings, so they are recorded as doc-derived prerequisites in
  `docs/installing-artifacts.md` and `docs/project-integration.md`.

## Linux cache folder

**Drift run 49413878041, 1.0.126, Linux, 2026-12-14.** The playback drive's
session ran, and its hooks recorded all seven events. Then the drive failed
(exit 6) because Copilot had written into the launch's XDG folder, which the
drive watches as the account's (`sentinelFolders` in
`scripts/drive-capture-session.mjs`). The error listed ten files relative to
that folder and cut the rest:

- `cache/Microsoft/DeveloperTools/deviceid`
- `cache/copilot/marketplaces/.auto-update.lock`
- `cache/copilot/pkg/linux-x64/.session-operation-locks/1.0.126.lock`
- `cache/copilot/pkg/linux-x64/1.0.126/.extraction-complete`, and the first
  files of the unpacked runtime beside it (`LICENSE.md`,
  `animations/banner.json.gz`, `app.js`, `assets/copilot.*`)

Which other files followed, there or in the XDG config, data or state folders,
is not known. The error now counts them and names their folders.

**The unpacked runtime is not new in 1.0.126.** This comes from the published
package source, which is weaker provenance than a capture. The npm launcher
`@github/copilot` only starts the platform package's native binary. In the
loader inside that binary, `@github/copilot-linux-x64` 1.0.122 and 1.0.126 use
the same rule. The cache root is:

- `~/Library/Caches/copilot` on macOS;
- `%LOCALAPPDATA%\copilot` on Windows (`~/.cache/copilot` without it);
- `${XDG_CACHE_HOME:-~/.cache}/copilot` elsewhere.

The runtime goes in `<root>/pkg/<platform>-<arch>/<version>/`, ending with
`.extraction-complete`. `COPILOT_PKG_CACHE_HOME` or `COPILOT_CACHE_HOME` moves
`pkg`, but no drive sets either. It was first seen here because no Linux
Copilot drift had run since the drive began watching the XDG folder. The last
one before was run 48382602688, on 1.0.124, and its drive completed.

**Not established:**
- whether earlier builds wrote the marketplaces lock or the device id on Linux.
  Both come from the binary's compressed application payload, which was not
  read.
- whether Copilot writes the device id through `@vscode/deviceid`. The path
  matches that package's rule (0.1.6, published source):
  `${XDG_CACHE_HOME:-$HOME/.cache}/Microsoft/DeveloperTools/deviceid` on Linux,
  and a registry value under the current user on Windows, not a file. If
  Copilot uses it, a Windows run writes the id into the running account's
  registry, which no environment variable moves.

The id was written with `--disable-client-telemetry` in effect. It is not
Copilot's own cache: the same file is shared by any tool that follows that rule.

**What the drive does now.** On Linux, `$XDG_CACHE_HOME/copilot` is Copilot's
own cache folder (`copilotCacheFolder`), as `%LOCALAPPDATA%\copilot` is on
Windows. The drive requires a cache there, and the sentinel leaves that one
folder to Copilot. The rest of the XDG folder is still watched, so the device
id still fails the drive. macOS has no drive run and keeps the strict rule.

**The shapes.** The drive's own flatten and comparator were run offline on
this run's seven captured payloads, against `fixtures/copilot`. The verdict
was `clean`.

**The device id: the owner decided on 2026-12-14.** The drive allows exactly
one file: `$XDG_CACHE_HOME/Microsoft/DeveloperTools/deviceid`, in the launch's
XDG cache folder (`copilotDeviceIdFiles`). This replaces the earlier rule
above that the device id still fails the drive. The exemption has the same
shape as PowerShell's startup-cache files (`shellStateFiles`):

- Only Copilot's drive by the Linux rule gets it. Copilot by the macOS or
  Windows rule fails on the file, and so do Claude Code and Codex, whose
  drives watch the launch's XDG folder. OpenCode's drive does not watch that
  folder at all: its XDG folders are its own, and its sentinel is only
  `home/AppData`.
- It holds only for a regular file at that path that resolves where it is
  spelled. Anything else there is still a write:
  - another file in `DeveloperTools`, or a sibling name such as `deviceid2` or
    `deviceid.tmp`;
  - a folder named `deviceid`, empty or not;
  - a link named `deviceid`;
  - `DeveloperTools` as a link.

Provenance:
- **Observed write:** drift run 49413878041 (CI, Linux, 1.0.126), the error
  quoted above.
- **What writes it:** weaker provenance only. The path matches
  `@vscode/deviceid` 0.1.6 (published package source). Copilot's use of that
  package is inferred from the path, not established.
- **Windows:** not verified. That package keeps the id in a registry value
  under the current user, not in a file. If Copilot uses it on Windows, the
  drive cannot see the write: no sentinel folder holds it, and no environment
  variable moves it, so a Windows run writes to the running account's
  registry. Windows is unchanged.
- **macOS:** no drive run, and the rule stays strict.

The ten-file limit belonged to the old report, which named the first ten
writes and dropped the rest. The exemption covers only what that report showed.
A fresh drive checks the whole tree of every watched folder, so a drift run
on 1.0.126 may still find writes that report did not show, there or in the XDG
config, data or state folders.

## Declined events

- `errorOccurred` and `userPromptTransformed` are captured and declined: no
  portable event names a generic error or a pre-model prompt transformation.
- `notification` is captured and declined (Linux, 1.0.101): a background
  shell finishing while the agent ran another command produced
  `notification_type: "shell_completed"`, and a background subagent produced
  `agent_idle`. Both payloads state `hook_event_name: "Notification"`. A
  shell whose output the agent read with `read_bash` raised none. No portable
  event names an asynchronous status notice.

## Not established

- Any host without a native platform package.
- The `permission_prompt`, `elicitation_dialog` and `shell_detached_completed`
  notification types; the event is declined whatever its type.
- From the 1.0.123 re-probe: why a custom agent's frontmatter `Stop` hook did
  not run for it as a `-p` subagent; prompt hooks on a message steered into a
  running turn (changelog 1.0.115); progress lines, the sandbox and the
  Claude-settings exclusion on Linux; and enterprise managed settings.
- On 1.0.106 to 1.0.110: No on the hook permission dialog. Four key plans
  were inconclusive under their fixed rules on 2026-12-14; the lead they left
  (No taken only with a typed reason) is in
  [Runs without a stored login](#runs-without-a-stored-login-2026-12-14).
  Stop prevention there ran on 2026-12-13 and is cited.
- Whether any `permissionRequest` other than 1.0.123's captured writes
  carries a tool call id.
- For the stop transcript
  ([Stop transcript](#stop-transcript-stop-transcript-probemjs)): macOS; a
  model on GitHub's own provider, and any real model but the one driven, on
  the Responses wire, in the TUI, or with a subagent; why the issue's hook
  found the final message at once; how far behind the file is
  written on a heavily loaded host, and why about 100 ms; why, on Linux from
  1.0.123, the first stop of a headless process starts its hook 30 ms or more
  after the payload's timestamp (up to 132 ms); a turn with parallel or
  background subagents, a custom agent, or a
  stop after compaction; an interrupted turn on any build but 1.0.123; and
  whether `events.jsonl` keeps this format, which no document states.
