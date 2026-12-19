# Codex Stop / SubagentStop notice probe

Question: does a Codex `Stop` or `SubagentStop` hook's `systemMessage` reach the
**user**, and does it stay out of every model request? Codex's documentation
now says it is "surfaced as a warning in the UI". The 0.148.0 capture
(`.capture/codex-output`) found it rendered nowhere, but only `codex exec` was
driven then, and the TUI's rendering of hook messages changed in 0.153.0 and
0.162.0. This is the stop-time companion of `.capture/codex-session-start`.

**Live-probed on codex-cli 0.148.0, 0.171.0 and 0.175.0 on Windows, 2026-12-09,
over the loopback playback model.** Scratch `npm install --prefix` builds, each
checked with `--version`. No model credits were spent.

## Method

```bash
HOOKNOSTIC_CODEX_BIN=<path to codex.exe> \
  node --experimental-strip-types .capture/codex-stop-notice/drive.mjs \
  [--scratch <dir>] [--surface exec|tui|subagent|tui-subagent|all] [variant...]
```

Each surface gets a fresh scratch folder, made in `--scratch` or the OS temp
folder, holding the project, a `CODEX_HOME` (playback provider, project trust,
`[windows] sandbox = "unelevated"`), and the hooks' records, which they write to
`HKN_CAPTURE_DIR`, set by the runner to that folder. The project's
`.codex/hooks.json` has a `Stop` and a `SubagentStop` hook. With variant
`notify` each answers `{systemMessage: "HKN-NOTICE-<hex>-<event>"}`. With
`invalid`, the control, each answers a field the `additionalProperties: false`
schema rejects. The probe's environment drops inherited harness settings and
credentials in any letter case, and an inherited `HKN_CAPTURE_DIR`
(`../codex-model-request/runner.mjs`, `.capture/README.md`).

- **exec**: `codex exec` once with the default output and once with `--json`;
  stdout and stderr are searched for the nonce.
- **tui**: the interactive TUI under node-pty, read through a headless xterm
  screen; two prompts, so the second request shows whether the first turn's
  notice joined the history. `--no-daemon` where the build has it.
- **subagent** and **tui-subagent**: the same, with the model scripted to call
  `spawn_agent` once, so a child's `SubagentStop` runs.

Every request the playback server recorded is searched for the nonce.

## Results

The same on all three builds, except for how the TUI draws the notice:

| Event | Surface | Shown to the user? | In a model request? |
| --- | --- | --- | --- |
| Stop | `codex exec` (human-readable) | **no** (`hook: Stop Completed` only) | no |
| Stop | `codex exec --json` | **no** | no |
| Stop | TUI | **yes**, under the turn's reply | no, including the next turn's request |
| SubagentStop | `codex exec` | **no** | no |
| SubagentStop | TUI | **no**: the subagent's spawn and reply rendered, the hook ran, its notice did not | no |

The TUI line is `• Stop (completed) says: HKN-NOTICE-…-Stop` on 0.148.0 and
`↳ Hook · HKN-NOTICE-…-Stop` on 0.171.0 and 0.175.0.

The `invalid` control logged `hook: Stop Failed` in exec and drew no notice in
the TUI, so `Completed` on the `notify` variant means the body validated.

`SubagentStop` ran under `--dangerously-bypass-hook-trust` on every build, with
the parent's `session_id` and the child's `agent_transcript_path`. That
contradicts the 0.151.0 observation in `docs/testing.md` that a child does not
inherit the bypass. `spawn_agent` returns at once, so the parent's turn and the
child run side by side, and nothing orders the parent's `Stop` against the
child's `SubagentStop`; in these captures the `Stop` came first on every build.
This probe did not test `SubagentStart`, and nothing here changes the
`agent-subagent` scenario.

## Consequences

- `turn.stop.notify` is rated `approximate` in both Codex profiles, as
  `session.start.notify` is: TUI only, model-invisible (ADR-0036's 2026-12-09
  amendment). The legacy profile's rating rests on 0.148.0 alone; the builds
  between 0.148.0 and 0.171.0 were not probed.
- `agent.stop.notify` stays `unsupported`, now on this evidence: the hook runs
  and its notice renders nowhere.
- The playback lane's Codex `stop-notify` drive asserts the rest of the cell:
  the generated `Stop` hook answers with the notice as its `systemMessage`,
  `codex exec` does not show it, and neither that turn's requests nor those of
  a turn resumed with `codex exec resume` carry it. The TUI half is this
  probe's.

## Files

- `drive.mjs` runs the probe. Its captures (`captured/<version>/<variant>/`,
  git-ignored) hold stdout and stderr, TUI viewport snapshots and raw terminal
  output, every playback request and the hook log.
- `evidence.mjs <version>...` reduces the captures to `evidence.json`, the
  committed record: exit codes, which hooks fired, Codex's hook status lines,
  where each nonce appeared, and the TUI line that showed it. Every string in it
  passes through a redaction that rewrites the account segment of any home
  path, in every spelling the captures use (backslashes, escaped backslashes,
  slashes, path slugs), to `user`. `--account <name>` names an account to
  redact beside those it finds.
- `check-redaction.mjs [--scratch <dir>] <version>...` reruns the reducer on
  copies of the captures with the account renamed to `Jane.Doe`, `Two Words`
  and `Ann O'Brien`, with and without `--account`. It fails if the output
  differs from the real one or a planted line keeps the name in a path. The
  copies go in a folder of their own in `--scratch`, or in the OS temp folder,
  and are removed when it ends.

`evidence.json` came from captures taken before the drive took `--scratch` and
`HKN_CAPTURE_DIR`. Then every scratch folder was in the OS temp folder, and the
hook appended to a file named by `HKN_PROBE_LOG` (the same
`notice-probe.jsonl` in the same scratch folder). So Codex and its hooks ran
with `HKN_PROBE_LOG` where they now get `HKN_CAPTURE_DIR`. The environment's
other names and the records' contents are unchanged. `config.toml` now quotes
its paths as TOML basic strings (`../codex-model-request/runner.mjs`); the
captures' temporary paths held no apostrophe, so the configuration Codex read
is the same. The captures were not rerun after these changes.
