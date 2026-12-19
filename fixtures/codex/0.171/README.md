# Codex CLI fixtures from 0.171.0 on

Hook payloads for events the 0.148.0 reference build does not fire, from the
builds of `CODEX_MODEL_REQUEST_RANGE` (`>=0.171 <1`,
`packages/adapter-codex/src/profile.ts`). They live apart from
`fixtures/codex/0.148` because the adapter contract and the playback lane's
fixture replay read that directory against the reference build, where
`model.request.before` is not observable. `decode.test.ts` decodes these.

- `*.input.json` — native hook stdin payload.
- `*.canonical.json` — expected canonical event from `decode()` **minus `raw`**
  and `harness.version`, which the test supplies.

**One redaction.** The capturing machine's Windows account name is replaced with
`user` in `cwd` and `transcript_path`, as in `fixtures/codex/0.148`.

Provenance:

| Fixture | Source |
| --- | --- |
| pre-model-request-sampling | **captured** 0.175.0 on Windows (2026-12-08), `.capture/codex-model-request` scenario `cadence`, over the loopback playback model: the `PreModelRequest` before a turn's first sampling request (`kind: "sampling"`, `attempt_number: 1`). |
| pre-model-request-compaction | **captured** 0.175.0, scenario `compact`: the `PreModelRequest` before the auto-compaction request (`kind: "foreground_compaction"`), induced by a response reporting more input tokens than `model_auto_compact_token_limit`. |
| pre-model-request-retry | **captured** 0.175.0, scenario `retry`: the second attempt of a request whose first attempt the probe's proxy answered with HTTP 500 (`attempt_number: 2`, the first attempt's `request_id`). |
| post-model-request | **captured** 0.175.0, scenario `cadence`: the `PostModelRequest` after the first sampling request (`status: "completed"`, `token_usage`, `response_id`). **Declined**: no portable event names a model response, so `decode()` throws `CodexDecodeError` with that reason and there is no canonical. |

The model's replies were scripted; the hook payloads are verbatim. The 0.164.0
payload, recorded in `.capture/codex-model-request`, has no `kind`,
`attempt_number`, `request_id` or `thread_id`, and that build ran no hook around
the compaction request, so it is not a fixture of this range.
