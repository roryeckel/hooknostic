# Codex CLI `model` canonical for 0.177.4's approvals

ADR-0049's table rates `permission.request`'s `model.id` on Codex "from 0.171
except 0.175.0", from the retained 0.174.0 payload. 0.177.4 is a build of that
row, but belongs to the `CODEX_TOOL_CWD_RANGE` profile, so the rating there is
scoped to `CODEX_MODEL_0177_RANGE` (0.177.4,
`packages/adapter-codex/src/profile.ts`). Model eligibility follows the ADR's
table, not the builds the tool.cwd profile groups.

`packages/cli/test/model-canonicals.test.ts` writes it with the adapter's own
decoder (`HKN_WRITE_CANONICAL=1`) and checks it otherwise; the contract suite
holds it to that decode (`modelCanonicals`).

| Canonical | Source |
| --- | --- |
| permission-request-workdir | **captured** 0.174.0 on Windows (2026-12-08), `../../0.148/permission-request-workdir.input.json` (`.capture/codex-hook-ask`, over the loopback model), decoded for 0.177.4: top-level `model` `"hooknostic-playback"`, copied verbatim as `model.id`. No 0.177.4 approval payload was retained; the row's evidence is 0.174.0's, recorded as `codex-model-0.174.0` in the profile for the other builds from 0.171. |
