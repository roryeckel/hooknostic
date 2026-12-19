# A Copilot stop's reply, cross-spawn 8, and prerelease targets

0.16.0 adds GitHub Copilot CLI's `turn.stop.lastMessage` as an emulated field
read from the session event log, builds cross-spawn 8.0.0 into `runProcess`
and the generated MCP launcher, and fixes prerelease target ranges and
prerelease release flags. It also brings Claude Code's npm runtime-package
check in line with npm and records third-party notices in the shipped
packages.

Every generated target changes. Rebuild every target and re-sync any project
integration; Windows projects that start batch files through `runProcess` or
MCP servers through aliases should read the Windows bullets below.

## Upgrading from 0.15.x

- **Upgrade the SDK and CLI together, then rebuild every target and re-sync a
  project integration.** Keep `@hooknostic/sdk`, `@hooknostic/agent-plugin`,
  and the `hooknostic` CLI on the same release; `check`, `build`, `sync`,
  `verify` and `doctor` warn HN110 when the CLI and the project's SDK differ.
  To upgrade:

  ```sh
  npm install --save-dev @hooknostic/sdk@0.16.0 hooknostic@0.16.0
  ```

  Every generated artifact changes: generated hook runtimes embed the SDK's
  `NOTICE`, the MCP launcher bundles cross-spawn 8.0.0, and the Copilot shim
  gains the stop-transcript reader. A project synced with 0.15.x reports its
  files as modified until it is synced again.

- **Windows: `runProcess` and batch files.** `runProcess` now uses
  cross-spawn 8.0.0's own batch quoting and validation built into the SDK. A
  `.cmd` or `.bat` file whose own path holds `^` or `%` is refused as a `spawn`
  failure and starts nothing: move or rename it. An argument holding a line
  break is still refused for a batch file, so pass multi-line text through the
  `input` option or a temporary file. Other paths or arguments cross-spawn 8
  refuses now fail before anything starts, naming `cmd.exe` and cross-spawn's
  reason ([details](writing-hooks-safely.md#run-subprocesses-with-runprocess),
  [ADR-0050](decisions/0050-third-party-code.md)).

- **Windows: MCP servers through the generated launcher.** The launcher starts
  a server with cross-spawn 8.0.0, which it bundles; its build refuses any
  cross-spawn outside `>=8.0.0 <9.0.0-0` with HN301. On Windows it reports
  cross-spawn 8's refusals in its own words, without a stack, and exits 1
  having started nothing: a command holding a double quote, `^`, `%` or a line
  break, or ending in a dot or space; an argument holding a line break; and an
  App Execution Alias such as `python3` or `winget`, whose `stat` lookup throws
  `EACCES` (cross-spawn #217). Declare the plain path of the real program, for
  example a virtual environment's `Scripts\python.exe` or a python.org
  install, with no quotes, `^` or `%` in it and no dot or space at its end.

- **Claude Code plugin runtime packages: the build-time npm check now matches
  npm.** `validateNpmRuntimePackage` takes each dependency edge's verdict from
  arborist 10.0.5's `dep-valid`, matching npm 10, 11 and 12. A name listed
  under both `dependencies` and `peerDependencies` is one dependency edge; a
  required peer locked inside the package that needs it is refused (`PEER
  LOCAL`); `*` and empty overrides leave each edge its own spec;
  `acceptDependencies` ranges are accepted, and a non-string value is refused.
  Two rules remain stricter on purpose: the lockfile's root must declare
  exactly the manifest's dependencies, and a git spec must resolve to a git
  URL at the commit it pins. Run `npx hooknostic check` before deploying: a
  lockfile the old check accepted or refused can flip
  ([ADR-0012](decisions/0012-claude-plugin-runtime-dependencies.md)).

## What is new

- **GitHub Copilot CLI: `turn.stop.lastMessage` is emulated.** No stop payload
  carries the turn's text, so when a `turn.stop` hook that applies to the
  target declares the field, the generated shim reads the session event log
  the payload names (`transcriptPath`, or `transcript_path` in the PascalCase
  `Stop` format). It looks every 20 ms for at most 1 s until the log holds the
  stop's own `hook.start`, then follows its links—`hook.start` to the agent's
  `assistant.turn_end` to its final `assistant.message`—and takes that
  message's text. A subagent's `agentStop` yields the subagent's reply, read
  from its parent session's file. The field is absent where the final step has
  no text, a link is missing or broken, the file is missing, unreadable,
  changed under the read or does not hold the stop in time, a linked event
  lies before the last 1 MiB, or judging a read would parse more than 2,048
  lines. A plugin whose hooks do not declare the field pays no read and no
  wait; when one does, the `agentStop` entry's `timeoutSec` adds the 1 s wait
  to the hooks' budgets and `runtime.processAllowanceMs`. The debug trace
  reports how the stop transcript read went when the file was looked at
  ([capture record](../.capture/copilot/README.md),
  [ADR-0027](decisions/0027-event-field-fidelity.md)).

- **Prerelease target ranges and prerelease releases.** `rangeWithin` now
  reads a target and a supported range as capability resolution does
  (ADR-0043): a target naming a prerelease holds every build in its bounds, so
  `1.2.0-beta.1` is within `>=1.0.0`; a prerelease of the build a range starts
  at stays outside; and a target holding no build is within nothing. Builds
  and checks that refused a prerelease target they should have accepted now
  pass. The release draft also marks any SemVer prerelease version (any hyphen
  in the validated version) as a GitHub prerelease, matching the npm `next`
  dist-tag; `0.x.y-next.1` is no longer drafted as a normal release.

- **Third-party notices.** Third-party code that Hooknostic builds in or
  translates is now recorded with its origin, version and licence
  ([ADR-0050](decisions/0050-third-party-code.md)). The SDK publishes a
  `NOTICE` for `parsePatchPaths` from OpenAI Codex; core and adapter-opencode
  carry notices for the Codex worktree check and OpenCode's `Wildcard.match`,
  which the CLI's `THIRD_PARTY_NOTICES.txt` and a generated OpenCode module
  include; and a hook that calls `runProcess` bundles cross-spawn 8.0.0's two
  files and its MIT notice. agent-plugin's runtime-package check bundles
  arborist 10.0.5's `dep-valid` and `from-path` with its licence, sourced
  from the `npm-12` devDependency. The published SDK and agent-plugin install
  no new dependencies.

- **Toolchain updates.** pnpm 12.29.0, ESLint 10.17.0, Prettier 3.10.3,
  typescript-eslint 8.76.0, `@types/node` 22.20.8, `minimatch` ^11.0.13,
  `@modelcontextprotocol/server` ^2.5.0 and LiteLLM 1.113.6. Sourcing arborist
  from `npm-12` cleared the open `tar` advisories in `pnpm-lock.yaml`
  ([dependency notes](dependencies.md)).

## Limits

- **`turn.stop.lastMessage` is emulated, and not established everywhere.**
  macOS was not captured. A real model was driven on an OpenAI-compatible
  endpoint over the completions wire, streaming; a model on GitHub's own
  provider had one report of five immediate reads that held the message, which
  that run did not reproduce. Nor were a real model on the Responses wire, in
  the TUI, with a subagent or after a blocked stop, a host under load, an
  interrupted turn, parallel or background subagents, a custom agent, a stop
  after compaction, a session longer than two prompts, or builds after 1.0.129
  beyond the scheduled playback. A log format change that stops writing the
  stop's `hook.start` costs each declaring stop the wait and the field; one
  whose links keep their shape but change meaning could go undetected. What
  Copilot does to an `agentStop` hook that outlives its `timeoutSec` is not
  captured.

- **A generated MCP launcher cannot start an App Execution Alias on Windows**
  until cross-spawn fixes its lookup (cross-spawn #217): declare the real
  program's path. The batch-file rules and `cmd.exe` limits for `runProcess`
  and the launcher are in
  [writing hooks safely](writing-hooks-safely.md#run-subprocesses-with-runprocess).

- **The two stricter runtime-package rules are deliberate:** the lockfile's
  root must declare exactly the manifest's dependencies, and a git spec must
  resolve to a git URL at the pinned commit. A lockfile that passed the check
  may fail when npm itself would refuse it, and one refused earlier may now
  pass ([ADR-0012](decisions/0012-claude-plugin-runtime-dependencies.md)).

Start with the [README](../README.md); the [release runbook](releases.md)
describes preparation, draft creation, and publication.
