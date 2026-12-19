# Codex CLI `model` canonicals for the model-request builds other than `CODEX_TOOL_CWD_RANGE`

Captured 0.174.0 inputs in the parent directory, decoded for
`CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE` (`packages/adapter-codex/src/profile.ts`),
which rates `model.id` on `tool.before`, `tool.after` and `permission.request`
only (ADR-0049). They differ from the parent's canonicals only by `model`.

`packages/cli/test/model-canonicals.test.ts` writes them with the adapter's own
decoder (`HKN_WRITE_CANONICAL=1`) and checks them otherwise; the contract suite
holds each to that decode (`modelCanonicals`).

| Canonical | Source |
| --- | --- |
| pre-tool-workdir, post-tool-workdir, permission-request-workdir | **captured** 0.174.0 on Windows (2026-12-08), over the loopback model (`.capture/codex-tool-cwd` and `.capture/codex-hook-ask`; the parent README describes the runs): top-level `model` `"hooknostic-playback"`, copied verbatim as `model.id`. |

This range's `SessionStart`, `UserPromptSubmit`, `Stop` and `PreModelRequest`
are recorded with `model` only as key lists, without values
(`.capture/codex-tool-cwd/observations.json`, `.capture/codex-model-request`),
which back no rating.
