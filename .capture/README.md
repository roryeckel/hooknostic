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

- `scripts/drive-capture-session.mjs` copies the tees into the scratch folder
  and runs the Claude, Codex, Copilot, OpenCode v1, and Pi sessions there.
  Without the option, the driver makes a new temporary folder. One lane
  differs. For OpenCode v2 the driver hands the folder to
  `opencode-v2/drive.mjs` as its `HKN_CAPTURE_ROOT`. That session runs in
  `<scratch>/project`, and its records go to `<scratch>/captured`.
- `pi/run-capture.mjs [probe] [--scratch <dir>]` runs Pi there. Without the
  option, Pi runs from the checkout root.

A runner resolves a relative `--scratch` and a relative record folder against
its own working folder, then passes absolute paths to anything that runs
somewhere else. A relative path read in the scratch folder, or by a child in
the checkout, would name a different folder.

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
  - The drift driver clears it (`driveEnvironment()`) for its Claude,
    Codex, Copilot, and OpenCode v1 sessions, and so do the runners that
    reuse its drive functions or its tee templates. Those tees then record
    beside themselves in the scratch folder; Copilot's takes its folder as an
    argument. Clearing leaves a default session's environment exactly as it
    was. Setting a value would add a variable the harness has never run with.
    On Windows, where names are case-insensitive, every spelling is cleared.
  - The drift driver's Pi and OpenCode v2 lanes set it, like other runners,
    both to `<scratch>/captured`. For v2, `opencode-v2/drive.mjs` sets it to
    `captured/` in its `HKN_CAPTURE_ROOT`, which is the scratch folder. That
    is not the `<scratch>/project` folder the session runs in.
  - `pi/run-capture.mjs` treats its caller's `HKN_CAPTURE_DIR` as its own
    choice and passes it on as an absolute path. Without one, it uses
    `pi/captured-<probe>/`.
- Copilot's tee (`copilot/tee.mjs`) takes its folder as its first argument
  instead. The runner writes that folder into each hook entry.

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
