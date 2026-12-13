# Claude Code: from which build do exec-form hook entries run?

Question: the Claude adapter generates every hook entry in exec form,
`{ "type": "command", "command": "node", "args": [<runtime>] }`, in plugin
`hooks/hooks.json` and in project `.claude/settings.json`. A probe for another
question (`.capture/hook-on-failure` on the `feat/native-on-failure` branch)
found no exec-form entry running on 2.0.0, 2.0.77, 2.1.0 or 2.1.100, while the
profile claimed `>=2.0 <3` and the recommended range was `>=2.1 <3`. Which
build is the first to run them, on each route?

Claude Code's CHANGELOG for 2.1.139: "Added hook `args: string[]` field (exec
form) that spawns the command directly without a shell, so path placeholders
never need quoting".

**Live-probed on Windows, 2026-12-09, over the loopback playback model**, on
Claude Code 2.0.0 (`cli.js`, run under Node), 2.1.100, 2.1.138, 2.1.139,
2.1.200 and 2.1.238, each a scratch `npm install --prefix` install, with an
isolated `CLAUDE_CONFIG_DIR`. No model credits.

Every run recorded here, the 2.1.139 and 2.1.138 `--generated` runs
included, used the drive's earlier environment filter. That filter was
case-sensitive: it removed names starting `CLAUDE` (keeping the Git Bash
locator, `CLAUDE_CODE_GIT_BASH_PATH`) and `AI_AGENT`. It would have passed a
mixed-case spelling of a session marker, which a Windows child reads as the
marker, and `TRACEPARENT`. Its `--version` and `--help` reads ran with the
drive's full environment. The drive now filters every start of Claude through
`withoutClaudeSession` (`environment.mjs`). The observations below are those
earlier runs', unchanged and not recaptured.

## Method

```bash
node .capture/claude-exec-form/drive.mjs --bin <claude.exe|cli.js>
node .capture/claude-exec-form/compile.mjs
```

One `claude -p` run per route: project `.claude/settings.json`, and plugin
`hooks/hooks.json` through `--plugin-dir` where the build has the flag. Each
route registers two entries on SessionStart, UserPromptSubmit and PreToolUse:
the exec form above with `args: [<probe>, <event>, "exec"]`, and a shell-form
control, `node "<probe>" <event> shell`. The probe writes a marker naming its
event, its form and the arguments it received. The scripted model makes one
Bash call, so PreToolUse has a call to fire on. An exec marker is the
observation: the entry ran with its args.

These hand-written entries name the probe by an absolute path. The entries the
adapter generates differ: their one argument goes through a placeholder, and
the project entry carries a non-numeric `timeoutSec` (the marker that keeps
GitHub Copilot CLI from running it). `--generated` drives those instead:

```bash
node .capture/claude-exec-form/drive.mjs --bin <claude.exe> --generated
```

It builds `examples/context-injection` (SessionStart and PreToolUse hooks) with
the CLI. The plugin route loads that build's `hooks/hooks.json`, whose args are
`${CLAUDE_PLUGIN_ROOT}/runtime/hooknostic.mjs`. The project route writes the
adapter's own `projectIntegration` entries to `.claude/settings.json`, as `sync`
does: args `${CLAUDE_PROJECT_DIR}/.hooknostic/artifacts/claude/runtime/hooknostic.mjs`,
plus `timeoutSec`. Only the runtime file is replaced, by a probe that records
its event and the script path the placeholder expanded to. Each run's
`entries.json` holds the entries used.

## Observed

`observations.json` holds every run.

| Build | Project settings, exec form | Plugin `hooks.json`, exec form | Shell-form control |
| --- | --- | --- | --- |
| 2.0.0 | **never ran** | no `--plugin-dir` flag | ran on all three events |
| 2.1.100 | **never ran**; `[stdin]:1` | **never ran**; `[stdin]:1` | ran |
| 2.1.138 | **never ran**; `[stdin]:1` | **never ran**; `[stdin]:1` | ran |
| 2.1.139 | **ran** on all three events, args intact | **ran**, args intact | ran |
| 2.1.200 | ran | ran | ran |
| 2.1.238 | ran | ran | ran |

`[stdin]:1`: the build's stream reported the hook failing as a non-blocking
error, `[stdin]:1` followed by the hook payload. The `args` were dropped and
`node` ran alone, reading the payload from stdin as a script. 2.0.0 is weaker
evidence: no exec marker was written, but its stream reported no hook error at
all, so the `[stdin]:1` failure is not shown there, and it has no
`--plugin-dir`, so only the project route was tried.

The generated entries (`--generated`):

| Build | Project settings, `${CLAUDE_PROJECT_DIR}` and `timeoutSec` | Plugin `hooks.json`, `${CLAUDE_PLUGIN_ROOT}` |
| --- | --- | --- |
| 2.1.138 | **never ran**; `[stdin]:1` | **never ran**; `[stdin]:1` |
| 2.1.139 | **ran** on SessionStart and PreToolUse; the probe ran as the project's `.hooknostic/artifacts/claude/runtime/hooknostic.mjs` | **ran** on both; the probe ran as the plugin's `runtime/hooknostic.mjs` |

## What this establishes

- 2.1.139 is the first build that runs exec-form entries, on both routes the
  adapter writes. The hand-written runs place the boundary between 2.1.138 and
  2.1.139. The generated runs show the adapter's own entries crossing it: on
  2.1.139 they ran, with `${CLAUDE_PROJECT_DIR}` and `${CLAUDE_PLUGIN_ROOT}`
  expanded and the project entry's non-numeric `timeoutSec` accepted, and on
  2.1.138 they failed the same way. Below 2.1.139 every generated hook
  silently never runs, and a guard fails open.
- The generated runs replace the runtime file with a probe, so they show the
  entries start the runtime where it is installed, not the runtime's own
  behaviour on 2.1.139; playback covers that on the reference build.
- The shell form runs on the older builds, but this probe shows only that a
  simple quoted path works on Windows; it says nothing about quoting
  `${CLAUDE_PLUGIN_ROOT}` with spaces or special characters across shells.

## Consequences recorded in the adapter

- The recommended range, the capability profile and the agent-plugin projector
  profile all start at 2.1.139; the project component profiles follow the
  recommended range. The capability profile's 2.1.139 validation record is the
  anchor, and `profile-floor.test.ts` holds every Claude range to it.
- A target range reaching below 2.1.139, such as the former recommendation
  `>=2.1 <3`, fails the build with HN203; `doctor` reports an installed build
  below it as `outside-validated`.

## Not established

- macOS and Linux (the floor is a CHANGELOG-dated feature, not a platform
  behaviour, but only Windows was probed).
- Builds between 2.1.100 and 2.1.138 other than those two, and between 2.0.0
  and 2.1.100; the CHANGELOG and the 2.1.138/2.1.139 pair place the boundary.
- The generated entries on builds other than 2.1.138 and 2.1.139, and on
  events other than SessionStart and PreToolUse. The hand-written entries
  covered UserPromptSubmit too.
