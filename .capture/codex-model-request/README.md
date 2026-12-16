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
node --experimental-strip-types .capture/codex-model-request/drive.mjs \
  [--bin <codex.exe>] [--expect-version <x.y.z>] [--out <dir>] [--scratch <dir>] [scenario...]
```

`--bin` names the build. Without it the drive takes `HOOKNOSTIC_CODEX_BIN`,
then `codex` on PATH. `--expect-version` refuses any other build. `--out` is
where `<version>/<scenario>/` goes, by default `captured/` here (git-ignored).
The `precompact-*` scenarios run only when named, and only with `--bin`,
`--expect-version` and `--scratch`.

Each scenario gets a fresh scratch folder, made in `--scratch` or the OS temp
folder, holding the project, a `CODEX_HOME` (playback provider, project trust,
`[windows] sandbox = "unelevated"`, analytics off), and the tee's records. It
also holds a home, a temp folder and Codex's SQLite folder. Every child the
drive starts, `codex --version` and `git init` included, runs with HOME,
USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP, CODEX_HOME and CODEX_SQLITE_HOME
there. `runner.mjs` sets them, after removing every inherited spelling. Before
each child starts, the drive checks that:

- each is set once, in that spelling, to exactly the value the runner chose for
  that case, so another case's folder is refused;
- each resolves inside the scratch folder by canonical location, with
  junctions, symbolic links and 8.3 short names followed (`..` is refused);
- the child has a working folder inside the scratch folder. `codex --version`,
  the `where`/`which` lookup and `git init` each get one of their own.

`runner.mjs` also removes inherited families, in every spelling on Windows,
before it sets the case's own values:

- `GIT_*`, then sets `GIT_CONFIG_NOSYSTEM=1` and an empty `GIT_CONFIG_GLOBAL`
  file in the case folder;
- `NODE_*`, then sets `NODE_V8_COVERAGE` to the empty string. Node copies a
  parent's value into a child whose environment lacks that exact key, and an
  empty value turns coverage off;
- the proxy variables, in any letter case on every platform;
- the cloud credential selectors and the provider settings Codex's binary
  names: `AWS_*`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_*`,
  `CLOUDSDK_*`, `AZURE_*` and `OTEL_*`;
- every `XDG_*` name, then points the four XDG base folders into the case
  folder.

Before each launch it requires the values it sets, and refuses an environment
holding anything from those families or a credential.

**The Windows limit.** On Windows, Codex reads `~/.agents/skills` from the real
profile folder, whatever `HOME` and `USERPROFILE` say, so the isolation does
not cover it. The 2026-12-10 `precompact-*` runs show this. The real profile's
`.agents\skills` existed and held skills: two skill folders and 13 files, the
same before and after the run. Every one of the 14 arms' model requests carried
a skills section naming them. Nothing under that folder changed. This limits
the isolation without invalidating the controlled result: every arm read the
same skills, and the arms differ only in the PreCompact hook and its
`onFailure`.

The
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
| `precompact-{exit1,timeout}-{block,unset,continue}`, `precompact-ok-block` | As `compact`, with `PostCompact` and `Stop` tees. The `PreCompact` tee exits 1, or hangs past its 3 s `timeout`, or succeeds, with `onFailure` as named (`unset`: no key). The drive refuses to start Codex unless the entry on disk carries that value. |

`promote.mjs` writes reviewed captures to `fixtures/codex/0.171` and
`fixtures/codex/0.148`. `promote-precompact-failure.mjs --from <out> <version>...`
appends the `precompact-*` results to `.capture/hook-on-failure/observations.json`,
where the onFailure records live. It redacts scratch paths and any home folder's
account segment, refuses a record that still holds the running account's name,
and never drops or changes an existing record. The results are in that
capture's README. `compile.mjs [<scratch folder>...]` compiles the scratch
folders a run leaves into `observations.json`
([The committed record](#the-committed-record-observationsjson)).

The precompact-* runs (2026-12-10, codex-cli 0.173.0 and 0.175.0) were the
first with the isolated home. The earlier captures ran with the real HOME,
USERPROFILE, APPDATA, LOCALAPPDATA and TEMP. Their `codex --version` ran with
only credentials and harness settings removed, and their `git init` ran with the
inherited environment.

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

| Builds | Around the compaction request | `PreModelRequest` / `PostModelRequest` payload |
| --- | --- | --- |
| 0.164.0, 0.165.0, 0.166.0, 0.169.0, 0.170.0 | **nothing**: `PreCompact`, then the request, then `PostCompact` | `session_id`, `turn_id`, `cwd`, `transcript_path`, `model`; `PostModelRequest` adds `status`, `error`, `token_usage` |
| 0.171.0, 0.172.0, 0.173.0, 0.174.0, 0.175.0 | a pair with `kind: "foreground_compaction"`, between `PreCompact` and `PostCompact` | adds `kind`, `request_id`, `attempt_number`, `thread_id`; `PostModelRequest` adds `response_id` |

The payload column is the model-request hooks' payload, on sampling requests
and, from 0.171.0, on the compaction request too. `PreCompact` and
`PostCompact` carry the same keys as each other on every build: `session_id`,
`turn_id`, `transcript_path`, `cwd`, `hook_event_name`, `model` and `trigger`
(`auto`). `PostCompact` has no `status`, `error` or `token_usage`.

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
exits 1. The `stopReason` appeared nowhere in the output. With the same
`PreCompact` hook printing nothing and exiting 0 (the `compact` scenario, whose
`answers.json` gives the hook no answer), the compaction ran
(`context compacted`).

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

The captures (`captured/<version>/<scenario>/`, git-ignored) held each run's
`hooks.json`, tee log, proxy log, recorded requests, stdout and stderr. They
no longer exist.

## The committed record (`observations.json`)

`observations.json` holds the 36 runs whose scratch folders
(`hkn-codex-model-request-<scenario>-XXXXXX`) were still in the OS temp folder
on 2026-12-15. `compile.mjs` compiled it, reading a copy of each folder whose
files it reads were checked byte for byte against the originals, which were
not changed. The session records all start between 05:57 and 06:04 UTC on
2026-12-09, late on 2026-12-08 local time.

Each run has:
- the scenario and the Codex build (`cli_version` from Codex's own session
  record);
- the handlers `hooks.json` configured: event, the tee's label, `matcher`,
  `timeout`, `onFailure`, `async`;
- what `answers.json` told each tee to answer;
- the provider and compaction settings from `config.toml`;
- every payload the tee recorded, in order: its label, its keys, and the
  values of the fields the results above rest on;
- whether the scripted tool call wrote its marker file;
- the session rollout's record types in order, whether it records a
  compaction (`compacted`), an aborted turn and its reason, a completed task,
  and every nonced `HKN-` string in it.

Redaction: no path is kept. Session, thread, turn and request ids become
`<session-n>`, `<turn-n>` and `<request-n>`, numbered within each run, so ids
that were equal stay equal. The rollout keeps record types only, never a
message's text. `compile.mjs` refuses to write the file if a UUID, a home
folder or the account's name is left in it. Since the file is the only record
of these runs left, it also writes nothing when it finds no folder, or when
the compile would drop a run the file holds, unless it is given `--replace`.

Not in these folders, so not in the file: `codex exec`'s stdout, stderr and
exit code, the proxy log, and the request bodies. The folders' `logs_2.sqlite`
databases hold no rows.

| Claim above | Backed by the file? |
| --- | --- |
| **Cadence**: a pair around each sampling attempt from 0.164.0, after `UserPromptSubmit`; the matcher handler runs every time; 0.163.0 has neither event and its other hooks run | Yes, on the builds `cadence` ran: 0.163.0, 0.164.0, 0.171.0 and 0.175.0. On the other builds `compact` shows only a pair around each sampling request: it configures neither `UserPromptSubmit` nor the matcher handler. |
| **Retries**: a pair for the failed attempt, `status: "failed"` and Codex's error text, then the retry's; from 0.171.0 one `request_id`, `attempt_number` 1 and 2 | Yes. `retry` on 0.164.0, 0.171.0 and 0.175.0. |
| **Compaction**: nothing around the compaction request on 0.164.0 to 0.170.0; a `foreground_compaction` pair between `PreCompact` and `PostCompact` from 0.171.0; the payload keys in the table | Yes. `compact` on every build listed, and on 0.148.0, where neither model-request event exists. It ran twice on 0.165.0 and 0.170.0, with the same result each time. |
| **Output is diagnostic**: both requests sent, no nonce reached a request or the output, exit 2 only logged `hook: PreModelRequest Failed` | In part. Each `directives` run has two requests, each with a `PostModelRequest` of status `completed` (from 0.171.0 with `response_id` `resp_playback_1` and `_2`), a completed task, and no nonce in its rollout. The request bodies and the output are not kept. |
| **Handler keys**: `async: true` ran on every build; `onFailure: "block"` ran on 0.164.0 to 0.172.0, and from 0.173.0 only that handler is skipped | Which handlers ran, yes, on 0.164.0, 0.165.0, 0.166.0, 0.172.0, 0.173.0, 0.174.0 and 0.175.0. The load warning quoted above was in the output, which is not kept. |
| **`PreCompact` `continue: false`**: no compaction request, no `PostCompact`, the turn interrupted, no further request, no `Stop` | In part. On all six builds: no `compacted` record, `turn_aborted` with reason `interrupted`, and no `PostCompact`, `Stop` or later hook record. On 0.171.0 and 0.175.0 no `foreground_compaction` pair either, so no compaction request reached the model-request hooks. That no request was sent at all, compaction or other, was read from the proxy log, which is not kept: before 0.171.0 no hook surrounds a compaction request, and 0.148.0 has no model-request hooks. `hook: PreCompact Stopped`, the exit code 1 and the absent `stopReason` were read from the output, also not kept. The `stopReason` is in no rollout. |
| **Without the block, the compaction ran** | Yes. Every `compact` run has a `compacted` record, a `ContextCompaction` item and a `PostCompact` record. The line `context compacted` was in the output, which is not kept. |

Two passages were corrected against the file:
- The `compact` control did not answer `{}`. Its `answers.json` gave
  `PreCompact` no answer, so the hook printed nothing and exited 0.
- The compaction table's payload column could be read as `PostCompact`'s.
  It describes the model-request hooks; `PostCompact` has no `status`,
  `error` or `token_usage`.

The `precompact-*` runs of 2026-12-10 are not here. Their results are in
`.capture/hook-on-failure/observations.json`.
