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
isolated `CLAUDE_CONFIG_DIR` and no inherited `CLAUDE*` variables. No model
credits.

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
`node` ran alone, reading the payload from stdin as a script. 2.0.0's stream
reports no hook output, but no exec marker was written there either.

## What this establishes

- 2.1.139 is the first build that runs this adapter's entries, on both routes
  it writes. Below it every generated hook silently never runs, and a guard
  fails open.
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
