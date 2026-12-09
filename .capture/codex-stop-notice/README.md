# Codex Stop / SubagentStop notice probe

Question: does a Codex `Stop` or `SubagentStop` hook's `systemMessage` reach the
**user**, and does it stay out of every model request? Codex's documentation
now says it is "surfaced as a warning in the UI". The 0.148.0 capture
(`.capture/codex-output`) found it rendered nowhere, but only `codex exec` was
driven then, and the TUI's rendering of hook messages changed in 0.153.0 and
0.162.0. This is the stop-time companion of `.capture/codex-session-start`.

**Live-probed on codex-cli 0.171.0 and 0.175.0 on Windows, 2026-12-09, over the
loopback playback model.** Scratch `npm install --prefix` builds, each checked
with `--version`. No model credits were spent.

## Method

```bash
HOOKNOSTIC_CODEX_BIN=<path to codex.exe> \
  node --experimental-strip-types .capture/codex-stop-notice/drive.mjs \
  [--surface exec|tui|subagent|tui-subagent|all] [variant...]
```

Each surface gets a fresh scratch project and `CODEX_HOME` (playback provider,
project trust, `[windows] sandbox = "unelevated"`). The project's
`.codex/hooks.json` has a `Stop` and a `SubagentStop` hook. With variant
`notify` each answers `{systemMessage: "HKN-NOTICE-<hex>-<event>"}`. With
`invalid`, the control, each answers a field the `additionalProperties: false`
schema rejects. The probe's environment drops inherited harness settings and
credentials case-insensitively.

- **exec**: `codex exec` once with the default output and once with `--json`;
  stdout and stderr are searched for the nonce.
- **tui**: the interactive TUI under node-pty, read through a headless xterm
  screen; two prompts, so the second request shows whether the first turn's
  notice joined the history. `--no-daemon` where the build has it.
- **subagent** and **tui-subagent**: the same, with the model scripted to call
  `spawn_agent` once, so a child's `SubagentStop` runs.

Every request the playback server recorded is searched for the nonce.

## Results

The same on both builds:

| Event | Surface | Shown to the user? | In a model request? |
| --- | --- | --- | --- |
| Stop | `codex exec` (human-readable) | **no** (`hook: Stop Completed` only) | no |
| Stop | `codex exec --json` | **no** | no |
| Stop | TUI | **yes**, under the turn's reply: `↳ Hook · HKN-NOTICE-…-Stop` | no, including the next turn's request |
| SubagentStop | `codex exec` | **no** | no |
| SubagentStop | TUI | **no**: the subagent's spawn and reply rendered, the hook ran, its notice did not | no |

The `invalid` control logged `hook: Stop Failed` in exec and drew no notice in
the TUI, so `Completed` on the `notify` variant means the body validated.

`SubagentStop` ran under `--dangerously-bypass-hook-trust` on both builds, with
the parent's `session_id` and the child's `agent_transcript_path`. `spawn_agent`
returns at once, so the parent's turn and the child run side by side: in
`codex exec` the parent's `Stop` came before the child's `SubagentStop` on
0.175.0 and after it on 0.171.0. That contradicts the
0.151.0 observation in `docs/testing.md` that a child does not inherit the
bypass. This probe did not test `SubagentStart`, and nothing here changes the
`agent-subagent` scenario.

## Consequences

- `turn.stop.notify` is rated `approximate` from 0.171.0
  (`CODEX_MODEL_REQUEST_RANGE`), as `session.start.notify` is: TUI only,
  model-invisible. The legacy profile keeps `unsupported` on 0.148.0's
  evidence. Builds between 0.148.0 and 0.171.0 were not probed for this.
- `agent.stop.notify` stays `unsupported`, now on this evidence: the hook runs
  and its notice renders nowhere.
- The playback lane's Codex `stop-notify` drive builds for the lane's version,
  so from 0.171.0 the generated `Stop` hook emits a `systemMessage`. The drive
  asserts that headless output and every model request lack it; the TUI half is
  this probe's (ADR-0036).

The captures (`captured/<version>/<variant>/`, git-ignored) hold stdout and
stderr, TUI viewport snapshots, every playback request and the hook log.
