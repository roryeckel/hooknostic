# OpenCode 2.x `model` canonicals for `>=2.2.0 <3`

Captured `context` callbacks in the parent directory, decoded for the profile
`>=2.2.0 <3` (`packages/adapter-opencode/src/v2/profile.ts`), which rates
`model.id` and `model.provider` on `model.request.before` from `context` only
(ADR-0049). They differ from the parent's canonicals only by `model` and
`harness.version`.

`packages/cli/test/model-canonicals.test.ts` writes them with the adapter's own
decoder (`HKN_WRITE_CANONICAL=1`) and checks them otherwise; the contract suite
holds each to that decode (`modelCanonicals`).

| Canonical | Source |
| --- | --- |
| context-watch-linux | **captured** 2.4.1 on Linux, harness-watch run 45213265898 (the parent README gives the artifact): `event.model` is `{id: "hooknostic-playback", providerID: "playback"}`. |
| context-watch-linux-246 | **captured** 2.4.6 on Linux, harness-watch dry run 48231874915: the same `event.model`. |
| context-watch-linux-267 | **captured** 2.6.7 on Linux, harness-watch run 52316105847: the same `event.model`. |

No `title`, `generate` or `compaction` callback, and no
`session.compaction.ended` event, was retained on a build of this range, so a
`model.request.before` one of those callbacks dispatches carries no `model`
here, and `context.compact.before` and `context.compact.after` carry none.
