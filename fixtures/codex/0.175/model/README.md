# Codex CLI `model` canonicals for 0.175.0's non-tool events

Captured 0.175.0 payloads decoded for `CODEX_MODEL_0175_RANGE` (0.175.0,
`packages/adapter-codex/src/profile.ts`). Within the `CODEX_TOOL_CWD_RANGE`
profile, `model.id` on `session.start`, `prompt.before`, `turn.stop` and
`model.request.before` is rated for 0.175.0 only, from these payloads
(ADR-0049's table): 0.177.4, the profile's other build, retained none. The
profile's tool events' canonicals are the parent directory's and
`../../0.177`'s.

- `*.input.json` (here): native hook stdin payloads.
- `pre-model-request-*`: their inputs are `../../0.171`'s.
- `*.canonical.json`: the decode for that range **minus `raw`** and
  `harness.version`, written by `packages/cli/test/model-canonicals.test.ts`
  (`HKN_WRITE_CANONICAL=1`), which checks them otherwise; the contract suite
  holds each to that decode (`modelCanonicals`).

**One redaction**, already applied in the observation file the payloads were
taken from: the capturing machine's Windows account name is `user` in `cwd` and
`transcript_path`.

| Fixture | Source |
| --- | --- |
| session-start, prompt-submit, stop | **captured** 0.175.0 on Windows (2026-12-09), byte for byte the `SessionStart`, `UserPromptSubmit` and `Stop` payloads of the `normal` case in `.capture/interrupt/observations-codex-0.175.0.json` (interactive TUI, loopback model): top-level `model` `"hooknostic-playback"`. |
| pre-model-request-sampling, pre-model-request-compaction, pre-model-request-retry | **captured** 0.175.0 on Windows (2026-12-08), `../../0.171`'s inputs (`.capture/codex-model-request`): top-level `model` `"hooknostic-playback"`. |

Each value is copied verbatim as `model.id`; Codex states no provider. 0.177.4,
the profile's other build, retained no payload of these events, so their
ratings rest on 0.175.0's alone.
