# pi `model` canonicals (1.10.0 on)

Two captured 1.10.0 `before_agent_start` inputs in the parent directory,
decoded for `PI_MODEL_RANGE` (1.10.0 and later 1.x builds,
`packages/adapter-pi/src/profile.ts`), the range within the `>=1 <2` profile
for which `model.id` and `model.provider` are rated on `prompt.before`
(ADR-0049). They differ from the parent's
canonicals only by `model`, and keep `harness.version` 1.10.0, the build each
input's enrichment names, as the parent's do. They live apart because the
adapter contract reads the parent against the recommended range, which reaches
1.x builds before 1.10.0, where the field is not rated.

`packages/cli/test/model-canonicals.test.ts` writes them with the adapter's own
decoder (`HKN_WRITE_CANONICAL=1`) and checks them otherwise; the contract suite
holds each to that decode (`modelCanonicals`).

| Canonical | Source |
| --- | --- |
| before-agent-start-1.10, before-agent-start-isolated-1.10 | **captured** 1.10.0 on Windows (2026-12-14), the parent's inputs and README section "pi 1.10.0 `before_agent_start`"; the Linux drift capture (harness-watch run 49413878041) matched the isolated one. `event.systemPromptOptions.model` is `{id, name, provider}`, each `"hooknostic-playback"`. |

`id` and `provider` are copied verbatim as `model.id` and `model.provider`;
`name`, a display name, stays in `raw`. `before-agent-start-custom-1.10` carries
the model too, but the adapter declines that event (a custom-message run has no
user prompt), so it has no canonical.
