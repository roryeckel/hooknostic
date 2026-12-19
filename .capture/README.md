# Capture projects

Each directory here holds one capture procedure, and its `README.md` records
the question, method, observation, and consequences
(`.agents/skills/harness-capture/SKILL.md`). This page holds the conventions
every procedure shares, whatever harness it drives.

A **capture runner** is a script that starts a harness session to record what
the harness does: the drivers and probes in these directories, and the drift
driver `scripts/drive-capture-session.mjs`. A **tee** is the hook, plugin, or
extension inside that session that writes the records.

## `--scratch <dir>`: where the harness runs

A runner's `--scratch` option names the folder its harness process runs in.

- `scripts/drive-capture-session.mjs` treats the folder as the caller's: each
  run makes a fresh folder under it, `<scratch>/<harness>-XXXXXX`, copies the
  tees there and runs the Claude, Codex, Copilot, OpenCode v1 or Pi session
  there, and prints it (`[drift] ... scratch=<folder>`). Without the option,
  the driver makes a new temporary folder. For OpenCode v2 the driver hands
  the folder to `opencode-v2/drive.mjs` as its `HKN_CAPTURE_ROOT`, under which
  the drive makes its own run folder, `hooknostic-v2-XXXXXX`, and prints it
  (`{"root": ...}`). That session runs in `<run>/project`, and its records go
  to `<run>/captured`. Nothing the caller placed in the folder is emptied or
  read, and no earlier run's records are. With `--capture-manifest <file>`
  the driver names this run's capture folder in that file, relative to the
  file's own folder (`{"harness", "captured"}`). It claims the path before
  anything runs and refuses one that already exists. Without the option it
  writes no manifest. harness-watch passes a path of its own and stages the
  folder it names (`scripts/stage-drift-capture.mjs`).
- `pi/run-capture.mjs [probe] [--scratch <dir>]` runs Pi there. Without the
  option, Pi runs in a new folder in the run's temporary root, never the
  checkout. It reads `--scratch` as the other Pi runners do (`scratchOption` in
  `pi/isolated-pi.mjs`).
- `pi/probe-tool-failures.mjs`, `pi/probe-console-close.mjs`,
  `pi/probe-abort-prevent.mjs`, and `pi/probe-settle-delivery.mjs` run each case
  in a new subdirectory of their own under it, and leave it there. Without
  the option, each case runs in a temporary folder that is then removed.
- `pi/probe-sessions.mjs` does the same, and its `stop-prevent-*` sessions
  require the option. Its version check, git check, and the generated
  extension's build also run in folders of their own under it.
- `copilot/drift-session-probe.mjs --scratch <dir>` requires the option. As
  the driver does, it works in a fresh `copilot-XXXXXX` folder under it and
  prints it. It reads `--scratch` as the other Copilot runners do (`takeScratch`
  in `copilot/scratch-option.mjs`), and a bare folder argument gets its usage
  message.

A runner resolves a relative `--scratch` and a relative record folder against
its own working folder, then passes absolute paths to anything that runs
somewhere else. A relative path read in the scratch folder, or by a child in
the checkout, would name a different folder.

The drift driver, the playback lanes, and the runners this convention has
reached (`pi/run-capture.mjs`, `pi/probe-features.mjs`, `shell-dialects/drive.mjs`,
`mcp-child-path/probe.mjs`, `agent-plugin-mcp-placeholders/probe.mjs`,
`opencode-v2/drive.mjs`, `codex-model-request/`, the Codex runners
`scripts/codex-runner-launches.test.mjs` lists, and the Claude Code runners
`scripts/claude-runner-launches.test.mjs` lists (through
`.capture/claude-launch.mjs`, which keeps Claude Code's Git Bash locator), and
the Copilot runners `scripts/copilot-runner-launches.test.mjs` lists (through
`copilot/isolation.mjs`'s `copilotLaunch` and `copilotEnvironment`, which also
drop `GH_*`, `GITHUB_SERVER_URL` and `GITHUB_API_URL`), all of which take
each start's environment from `launchedEnvironment`) start every harness, version probe
and `git init` in a launch built by `scripts/isolated-launch.mjs`
(`docs/testing.md`, "How a launch is isolated"): its own home, application
data, temp, git config, XDG and harness state folders, a working folder of its
own, and none of the inherited credentials, harness or host settings
(`OPENCODE*` included), `GIT_*`, `NODE_*`, `XDG_*`, proxies or record
locations. For the driver and the lanes those folders are in
`<project>.homes/<harness>/`, beside the project, not in it: OpenCode
snapshots the project's work tree into its data home, and would take in its
own state with it. OpenCode otherwise keeps each session in the store of the
user running it, so every OpenCode drive fails unless its own data home holds
the session. The driver also fails a Claude, Codex or Copilot drive that ran
but left no session in its own state folder, or that wrote a file into the
launch's home or XDG folders, which stand in for the account's.
`scripts/opencode-capture-runners.test.mjs` runs the OpenCode runners that need
no paid model as an OpenCode host would start them.

The folder matters on Windows. There, `cross-spawn` looks a command up in the
working folder before `PATH`, and it ignores
`NoDefaultCurrentDirectoryInExePath`, which `cmd.exe` honours
(`packages/testkit/src/command-lookup.ts`). So a test that gives
`pi/run-capture.mjs` its own `pi` passes an empty `--scratch` folder, and the
runner never finds a `pi` in the checkout (`scripts/pi-drift-driver.test.mjs`).

## `HKN_CAPTURE_DIR`: where a tee writes its records

- **A tee with no runner** reads `HKN_CAPTURE_DIR`. When it is unset, the tee
  writes to its own default, `captured/` beside itself. This covers the
  command-hook tees (`claude/capture.mjs`, `codex-capture/capture.mjs`), the
  Stop-output probes (`claude-output/probe.mjs`, `codex-output/probe.mjs`),
  the OpenCode v1 plugin (`opencode-capture/hooknostic-capture.js`), and the Pi
  extension (`pi/hooknostic-capture.ts`).
- **A runner that owns its run** decides its tee's folder and passes it down,
  so an inherited value never reaches the tee unless the runner chose it. The
  choices:
  - Most runners whose tee needs a folder set `HKN_CAPTURE_DIR` to one they
    built.
  - The drift driver's launch clears it for its Claude, Codex, Copilot, and
    OpenCode v1 sessions, and so do the runners that
    reuse its drive functions or its tee templates. Those tees then record
    beside themselves in the scratch folder; Copilot's takes its folder as an
    argument. Clearing leaves a default session's environment exactly as it
    was. Setting a value would add a variable the harness has never run with.
    On Windows, where names are case-insensitive, every spelling is cleared.
  - The drift driver's Pi and OpenCode v2 lanes set it, like other runners,
    both to `<run>/captured` in the run's own folder. For v2,
    `opencode-v2/drive.mjs` sets it to `captured/` in the fresh run folder it
    makes under its `HKN_CAPTURE_ROOT`. That is not the `<run>/project` folder
    the session runs in.
  - `pi/run-capture.mjs` treats its caller's `HKN_CAPTURE_DIR` as its own
    choice and passes it on as an absolute path. Without one, it uses
    `pi/captured-<probe>/`.
- Copilot's tee (`copilot/tee.mjs`) takes its folder as its first argument
  instead. The runner writes that folder into each hook entry.

## Removing variables from a harness's environment

Before it starts a harness, a runner removes the host's model credentials and
the variables that would make the harness a child of another session. It
removes them with `scripts/environment-names.mjs`, not `delete env[NAME]`:

- `withoutNames(env, names)` returns a copy without them, and
  `deleteNames(env, names)` removes them in place, from `process.env` as well.
  A name is a string, or a RegExp for a family such as `/^CLAUDE_/`. The
  `except` option keeps a name that a pattern would remove.
- On Windows a child reads a name in any case, so an inherited
  `Openai_Api_Key` reaches it as `OPENAI_API_KEY`. There, both functions
  remove every spelling, and a pattern ignores case. Elsewhere, names are exact
  unless the caller passes `caseInsensitive: true`, which removes every
  spelling on every platform.
- An enclosing agent session marks the processes it starts with AI_AGENT and
  TRACEPARENT (`SESSION_MARKERS`). The shared builders of a harness's
  environment remove both, so the harness does not run as that session's
  child: the two shared filters below, the launches
  (`scripts/isolated-launch.mjs`, and the Copilot runners' launches over it in
  `copilot/isolation.mjs`), the playback lane's Copilot and helper builders
  (`packages/cli/test/harness-playback.ts`), and
  pi's `isolatedPiEnvironment`. A runner with a list of its own removes them
  itself: `SESSION_MARKERS` in that list, in a builder exported from a module
  without side effects (its `environment.mjs`, or
  `scripts/probe-environments.mjs` for the Vitest probes), so a test can call
  it. A read that otherwise passes this process's environment on, such as a
  `--version`, gets `withoutSessionMarkers(process.env)`. A shell script runs
  `unset AI_AGENT TRACEPARENT` before it starts anything.
  `scripts/session-markers.test.mjs` calls each such builder and pins each
  runner it lists to it. Build a new runner's environment with a shared
  builder, or do the same.
- For an enclosing Claude Code session's variables, use one of the two shared
  filters. `withoutClaudeSession(env)` removes CLAUDECODE, AI_AGENT,
  TRACEPARENT, and every CLAUDE_* name. `deleteClaudeNames(env, others)`
  removes every name that starts CLAUDE, AI_AGENT and TRACEPARENT, plus
  `others`. Both keep Claude Code's Git Bash locator,
  `CLAUDE_CODE_GIT_BASH_PATH`, on every platform (on Windows in any spelling),
  because it is the host's shell configuration, not session state. With
  `caseInsensitive: true` both remove every spelling on POSIX as well, as the
  playback lane's Claude PTY drives and the Copilot surface probe ask.
- The drift driver's `withoutCredentials()` and `driveEnvironment()` use them,
  so a runner that reuses either one follows the same rule. Its credential
  list is `CREDENTIAL_NAMES` there. The driver's own drives no longer use
  them: they run in a launch (`scripts/isolated-launch.mjs`), which removes
  credentials by name, shape and selector and much more besides.
- A child that needs no secret gets `withoutSecrets(env)`: `CREDENTIAL_NAMES`,
  every name `CREDENTIAL_SHAPE` matches (key, token, secret, password,
  credential, `_AUTH`), `CREDENTIAL_SELECTORS` (names that select or locate
  credentials, such as `AWS_PROFILE` and `AWS_CONFIG_FILE`), and
  `withoutClaudeSession`. Harnesses read credentials under names no list keeps
  up with: pi alone reads some forty. `withoutCredentials()` still removes
  only `CREDENTIAL_NAMES`.

## What a run keeps, and what it leaves behind

Two kinds of folder outlive a run, and only one of them is meant to.

- **Kept on purpose: capture records and an inspected scratch.** A runner's
  records (`captured*/` beside the runner, or the folder `HKN_CAPTURE_DIR` or
  `--out` names) are evidence: they stay until someone promotes or deletes
  them (`pi/run-capture.mjs` refuses to write over an earlier run's; the
  drift driver empties its own `captured/` in the scratch it prepares). A
  folder the caller named with `--scratch` is the caller's, so the drift
  driver leaves it, with its session's homes in `<scratch>.homes` beside it,
  and the Pi probes leave their case folders in it, for inspection. The drift driver also keeps the temporary scratch it makes
  without `--scratch` and prints its path: the comparison's inputs are there.
- **Left behind by accident: a test's scratch.** A test, a lane or a
  runner's own temporary folder (`hooknostic-*`, `hkn-*` under the system
  temporary folder) is removed when it ends, the launch's `.homes` folder with
  it. One that survives is debris from a run that was killed or whose harness
  still held a file: Windows refuses to remove a folder a process has open,
  and the cleanup's retries end. It is safe to delete once no test, lane or
  capture is running; it is no record, and nothing reads it again.
- **Run folders under a folder you named.** A drift run given `--scratch`
  leaves `<scratch>/<harness>-XXXXXX` (and `<scratch>/<harness>-XXXXXX.homes`
  beside it) for every run, and `opencode-v2/drive.mjs` leaves
  `hooknostic-v2-XXXXXX` under its `HKN_CAPTURE_ROOT` (or
  `HKN_PLAYBACK_ARTIFACT_DIR`). Each run reads only its own, so reusing the
  folder is harmless, but they accumulate there until you delete them: remove
  those run folders, or the whole folder, when no drive is running.

## Older runners' own folder options

Many runners predate these conventions. Most build a new temporary folder for
each run and take no option for it. Others name where they run or write in
their own way:

- `--project <dir>` (the folder Pi runs in, as `--scratch` means) and
  `--output <file>`: `pi/probe-completion.mjs`.
- `--output=<dir>`: `skill-directory/compare-codex-paths.mjs`.
- A `<root>` argument: `opencode-v2-audit/session-get/probe.mjs`.
- `HKN_CAPTURE_ROOT`: `opencode-v2/drive.mjs` and `shell-dialects/drive.mjs`.
  `file-tools/promote.mjs` takes an `opencode-v2/drive.mjs` root as its
  argument.
- `HKN_PLAYBACK_ARTIFACT_DIR`: `opencode-v2/drive.mjs`, the folder its
  temporary root goes in.
- `HKN_CAPTURE_ARTIFACT_DIR`: `opencode-disabled-mcp/drive.mjs`, likewise.
- `HKN_PI_FEATURE_OUTPUT`, `HKN_PI_SESSION_OUTPUT`, `HKN_PI_MCP_OUTPUT`: the
  Pi feature, session, and MCP probes.
- `HKN_RAW_DIR`: `opencode-v2-plugin-throw/drive.mjs`.
- `HOOKNOSTIC_CAPTURE_OUT` (a file): `codex-code-mode/probe.test.ts` and
  `codex-worktree-hooks/probe.test.ts`.
- `HOOKNOSTIC_PROBE_OUT` (a file): `codex-hook-failure/probe.test.ts`.
- `HNE`: the `network-egress` probes and lanes.

Options that name an input are not listed here: a harness binary, another
checkout (`HKN_REPO`), or the ripgrep cache (`HKN_RIPGREP_DIR`). A later change
can bring the options above onto `--scratch` and `HKN_CAPTURE_DIR`. New
runners use those two from the start.

## MCP servers changed after their observations

Several runners start a hand-written MCP server for the harness to connect
to. Those servers changed in two steps after the runners' committed
observations were recorded, and the observations were not re-run:

1. **Moved into files, unchanged.** Servers that a runner held as a string
   or a function moved into their own files, so
   `packages/cli/test/mcp-peers.test.ts` can start them. Their replies were
   unchanged.
2. **Replies changed.** Every server now answers the way a legacy (MCP
   2025-11-25 or earlier) server must:
   - A request it does not serve, `server/discover` included, gets JSON-RPC
     error -32601. Before, most returned an empty success result.
   - A Streamable HTTP server also answers a request whose
     `MCP-Protocol-Version` it does not support with a plain 400.
     `initialize` now answers the version asked for only when the server
     supports it, else 2025-11-25 (`packages/cli/test/mcp-legacy-http.mjs`).

Each runner's committed observations were recorded with the earlier replies,
before step 2, and were not re-run against the changed servers. Which of
those observations a harness would record differently today is not
established. A re-run is a new capture, not a replay.

| Runner | Server files | Moved in step 1 | What step 2 changed |
| --- | --- | --- | --- |
| `agent-plugin-mcp-placeholders` | `record-server.mjs` (stdio), `mcp-answer.mjs` (HTTP) | both, from `probe.mjs` and `package-remote.test.ts` | stdio: -32601 instead of `{}`; HTTP: the same, plus the 400 and version negotiation |
| `claude-mcp-env-spelling` | `record.mjs` (stdio) | from `probe.mjs` | -32601 instead of `{}` |
| `claude-project-mcp-environment` | `recorder.mjs` (stdio), `mcp-answer.mjs` (HTTP) | both, from `stdio.test.ts` and `probe.test.ts` | as above |
| `codex-project-mcp` | `mcp-answer.mjs` (HTTP) | from `startup.mjs` | -32601 instead of `{ tools: [] }` for every method but `initialize`; the 400 and version negotiation |
| `copilot` | `probe-mcp-server.mjs` (stdio), `mcp-transport-server.mjs` (Streamable HTTP and HTTP+SSE) | the stdio server, from `probe.mjs` | stdio: -32601 instead of `{}`; Streamable HTTP: the 400, and `initialize` negotiates instead of always answering 2025-06-18 (its unserved methods already got -32601) |
| `mcp-child-path` | `probe/record.mjs` (stdio) | no, it was already a file | -32601 instead of `{}` |
| `pi-mcp` | `recording-server.mjs` (stdio), `http-endpoint.mjs` (HTTP) | the HTTP endpoint, from `probe.mjs` | stdio: -32601 instead of `{}`; HTTP: the same, plus the 400 and version negotiation |
