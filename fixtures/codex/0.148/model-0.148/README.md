# Codex CLI `model` canonicals for `>=0.140 <0.171`

Captured 0.148.0 inputs in the parent directory, decoded for
`CODEX_LEGACY_RANGE` (`packages/adapter-codex/src/profile.ts`), which rates
`model.id` on eight events (ADR-0049). They differ from the parent's canonicals
only by `model`. They live apart because the adapter contract reads the parent
against the recommended range, which reaches profiles that rate fewer events.

`packages/cli/test/model-canonicals.test.ts` writes them with the adapter's own
decoder (`HKN_WRITE_CANONICAL=1`) and checks them otherwise; the contract suite
holds each to that decode (`modelCanonicals`).

| Canonical | Source |
| --- | --- |
| session-start, prompt-submit, pre-tool-bash, post-tool-bash, stop | **captured** 0.148.0 on Windows (2026-08-20), headless (`.capture/codex`): top-level `model` `"gpt-5.3-codex-spark"` |
| permission-request | **captured** 0.148.0 on Windows (2026-12-08), interactive TUI over the loopback model (`.capture/codex-hook-ask`): `model` `"hooknostic-playback"` |
| pre-compact-auto, post-compact-auto | **captured** 0.148.0 on Windows (2026-12-09), headless auto-compaction over the loopback model (`.capture/codex-model-request`): `model` `"hooknostic-playback"` |

Each value is the configured model name, copied verbatim as `model.id`. Codex
states no provider. The parent README gives each run in full.
