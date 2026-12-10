# Codex model-request and compaction hooks

Questions:

1. Codex 0.164.0 added `PreModelRequest` and `PostModelRequest` (openai/codex
   PR #55144: "observation only", output diagnostic, matchers ignored). Does
   `PreModelRequest` fit the portable `model.request.before` event ("before
   each request to the model ... a single user turn produces several",
   ADR-0016)? How often does it fire, on retries and on compaction requests,
   and which handler keys does Codex refuse there?
2. Does a `PreCompact` hook answering `continue: false` skip the compaction
   (upstream `core/src/compact.rs` returns `TurnAborted` before compacting), or
   only halt the turn, as the profile said?

**Live-probed on Windows, 2026-12-08 and 2026-12-09, over the loopback
playback model.** Builds were scratch `npm install --prefix` installs, each
checked with `--version` before use: 0.148.0, 0.163.0, 0.164.0, 0.165.0,
0.166.0, 0.169.0, 0.170.0, 0.171.0, 0.172.0, 0.173.0, 0.174.0 and 0.175.0. No
model credits were spent.

## Method

```bash
HOOKNOSTIC_CODEX_BIN=<path to codex.exe> \
  node --experimental-strip-types .capture/codex-model-request/drive.mjs [--scratch <dir>] [scenario...]
```

Each scenario gets a fresh scratch folder, made in `--scratch` or the OS temp
folder, holding the project, a `CODEX_HOME` (playback provider, project trust,
`[windows] sandbox = "unelevated"`, analytics off), and the tee's records. The
project has a `.codex/hooks.json` of teeing hooks, and the scenario runs one
`codex exec` with `--dangerously-bypass-hook-trust`. Every hook logs its label
and stdin payload into `HKN_CAPTURE_DIR`, which the runner sets to the scratch
folder, then answers as the scenario says. The probe's environment drops
inherited harness settings and credentials in any letter case, and an inherited
`HKN_CAPTURE_DIR` (`runner.mjs`, `.capture/README.md`). A proxy in front of the
playback server can answer a chosen sampling request (one that offers tools)
with HTTP 500, or report 20,000 input tokens for one.

| Scenario | Set-up |
| --- | --- |
| `cadence` | `UserPromptSubmit`, `PreModelRequest`, a second `PreModelRequest` with `matcher: "NoSuchMatcher"`, `PostModelRequest`, `PreToolUse`, `PostToolUse` and `Stop` tees; a turn with one tool call. |
| `retry` | The proxy fails the first sampling request; `request_max_retries = 0`, `stream_max_retries = 2`, so a retry is a new attempt rather than transport recovery inside one (codex-rs `hook_runtime/sampling.rs`). |
| `compact` | The first response reports usage above `model_auto_compact_token_limit = 10000`, so Codex compacts before its next request. |
| `compact-stop` | As `compact`, with `PreCompact` answering `{continue: false, stopReason}`. |
| `directives` | Five `PreModelRequest` handlers answer `{decision: "block"}`, `{continue: false}`, `hookSpecificOutput.additionalContext`, `{systemMessage}`, and exit 2 with stderr; a `PostModelRequest` answers `{decision: "block"}`. Each string carries a nonce. |
| `keys` | `PreModelRequest` handlers plain, with `onFailure: "block"`, and with `async: true`, beside a `UserPromptSubmit` control. |

`promote.mjs` writes reviewed captures to `fixtures/codex/0.171` and
`fixtures/codex/0.148`.

The captures recorded here were taken before the drive took `--scratch` and
`HKN_CAPTURE_DIR`. Then every scratch folder was in the OS temp folder, and the
tee appended to a file named by `HKN_TEE_LOG` (the same `tee.jsonl` in the same
scratch folder). So Codex and its hooks ran with `HKN_TEE_LOG` where they now get
`HKN_CAPTURE_DIR`. The environment's other names and the records' contents are
unchanged. `config.toml` now quotes its paths as TOML basic strings
(`runner.mjs`); the captures' temporary paths held no apostrophe, so the
configuration Codex read is the same. The captures were not rerun after these
changes.

## Results

**Cadence.** On every build probed from 0.164.0 (`cadence` on 0.164.0, 0.171.0
and 0.175.0; the sampling requests of `compact` on the rest), one
`PreModelRequest`/`PostModelRequest` pair surrounds each sampling attempt. A turn with one tool call gets two,
`PreModelRequest` after `UserPromptSubmit` and before the request, and the
matcher handler runs every time: matchers are ignored. 0.163.0 has neither
event; unknown keys in `hooks.json` are ignored there and the other hooks run.

**Retries.** On 0.164.0, 0.171.0 and 0.175.0, the failed first attempt got a
pair (`PostModelRequest` with `status: "failed"` and Codex's error text), and
the retry got its own. From
0.171.0 the two carry one `request_id` and `attempt_number` 1 and 2.

**Compaction.** The auto-compaction request is where the builds differ:

| Builds | Around the compaction request | Payload |
| --- | --- | --- |
| 0.164.0, 0.165.0, 0.166.0, 0.169.0, 0.170.0 | **nothing**: `PreCompact`, then the request, then `PostCompact` | `session_id`, `turn_id`, `cwd`, `transcript_path`, `model`; Post adds `status`, `error`, `token_usage` |
| 0.171.0, 0.172.0, 0.173.0, 0.174.0, 0.175.0 | a pair with `kind: "foreground_compaction"`, between `PreCompact` and `PostCompact` | adds `kind`, `request_id`, `attempt_number`, `thread_id`; Post adds `response_id` |

**Output is diagnostic.** On 0.164.0, 0.171.0 and 0.175.0, none of the
`directives` answers changed anything: both requests were sent, no nonce
reached a request or `codex exec`'s output, and exit 2 only logged
`hook: PreModelRequest Failed`. A `PostModelRequest` block was ignored too; it
is the only `PostModelRequest` answer driven.

**Handler keys.** `keys` ran on 0.164.0, 0.165.0, 0.166.0, 0.172.0, 0.173.0,
0.174.0 and 0.175.0. `async: true` handlers ran on all of them. An
`onFailure: "block"` handler ran on 0.164.0 to 0.172.0; from 0.173.0 Codex
refuses it at load (`warning: onFailure:block requires a synchronous hook that supports
blocking in <hooks.json>`) and skips only that handler. codex-rs applies the
same refusal to `PostModelRequest`, `SessionEnd` and any async command hook
(`hooks/src/engine/discovery.rs:657-663` at rust-v0.173.0); `PostModelRequest`
was not driven with it. Hooknostic's generated entries carry only `type`,
`command` and `timeout`.

**`PreCompact` `continue: false`.** On 0.148.0, 0.164.0, 0.165.0, 0.170.0,
0.171.0 and 0.175.0 it skips the compaction: the compaction request is never
sent and `PostCompact` never runs. It also interrupts the turn: `hook: PreCompact
Stopped`, `turn interrupted`, no further request, no `Stop`, and `codex exec`
exits 1. The `stopReason` appeared nowhere in the output. Answered `{}`, the
compaction ran (`context compacted`).

## Consequences

- `model.request.before.observe` is rated `approximate` from 0.171.0, the first
  build that runs the hook before every request driven, compaction included
  (`CODEX_MODEL_REQUEST_RANGE`). Not `exact`: a memory-consolidation agent's
  requests run only managed and executor-scoped hooks, never user, project,
  session-flag or plugin ones (codex-rs `hooks/src/registry.rs:167-170` and
  `hooks/src/engine/mod.rs:177-194` at rust-v0.171.0, `209-226` at
  rust-v0.175.0; a source read). 0.164.0 to 0.170.x hook sampling requests
  only, so they stay in the legacy profile without the cell. Rating them
  `approximate` in a third profile is the alternative left to the owner.
- `model.request.before.context.add` is stated `unsupported`, from the
  `directives` scenario.
- `PostModelRequest` is declined: no portable event names a model response.
- `context.compact.before.block` is rated `approximate` in both profiles: the
  compaction is skipped, as the portable effect means, but the turn ends too.
  Only automatic compaction was driven; a manual `/compact` was not.
- The playback lane's Codex compaction drive uses the same recipe, which needs
  no context fill (`docs/testing.md`).

## Not established

- macOS and Linux; only Windows was probed.
- Requests made by a subagent (`agent_id`, `agent_type`) or a
  memory-consolidation agent, which upstream gives a filtered hook set.
- `kind: "background_compaction"`, which no scenario produced.
- Manual `/compact` with `PreCompact` `continue: false`.

The captures (`captured/<version>/<scenario>/`, git-ignored) hold each run's
`hooks.json`, tee log, proxy log, recorded requests, stdout and stderr.
