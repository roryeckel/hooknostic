# OpenCode 2.x `model` canonicals for `>=2.0.17 <2.0.29`

Captured inputs in the parent directory, decoded for the profile
`>=2.0.17 <2.0.29` (`packages/adapter-opencode/src/v2/profile.ts`), which rates
`model.id` and `model.provider` on `model.request.before` (from the `context`,
`title`, `generate` and `compaction` callbacks), `context.compact.before` (from
`compaction`) and `context.compact.after` (from the `session.compaction.ended`
bus event, emitted as `harness.nativeEvent` `event`) (ADR-0049). They differ
from the parent's canonicals only by `model` and `harness.version`. They live
apart because the adapter contract reads the parent against the recommended
range, which reaches `>=2.0.29 <2.2.0`, where no payload is retained.

`packages/cli/test/model-canonicals.test.ts` writes them with the adapter's own
decoder (`HKN_WRITE_CANONICAL=1`) and checks them otherwise; the contract suite
holds each to that decode (`modelCanonicals`).

| Canonical | Source |
| --- | --- |
| context, title, generate, compaction, compaction-ended | **captured** 2.0.17 on Windows (2026-09-26), the parent's inputs of the same names: `event.model` (or the bus event's `data.model`) is `{id: "hooknostic-playback", providerID: "playback"}`, with `variant` on generate, compaction and the bus event. |
| context-max-tokens | **captured** 2.0.22 on Linux (2026-10-04), the parent's input: the same `event.model`. |
| compaction-model-request | **captured** 2.0.17 on Windows (2026-09-26): the parent's `compaction` input, the same payload, decoded as `model.request.before`, as the shim runs it for a hook on that event. Its `.enrichment.json` names that event, which the decoder reads as the hint to do so. |

`id` and `providerID` are copied verbatim as `model.id` and `model.provider`;
`variant` stays in `raw`. The `compaction` callback decodes as
`context.compact.before`, and as `model.request.before` (`compaction-model-request`)
for a hook on that event, from the same payload. Every request used the one loopback
model, so whether a title, generate or compaction request reports another model
than the agent's is not established.
