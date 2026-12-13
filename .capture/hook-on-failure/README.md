# Native `onFailure`: does a failed hook process block the action?

Question: `runtime.onHookError: "block"` turns a failing *handler* into a block,
but the dispatcher can only act while its own process is running. A hook
process that cannot start, crashes, times out or prints invalid output fails
open on every harness (`.capture/codex-hook-failure`). Claude Code and Codex now
offer a per-handler switch for that, `onFailure: "block"`. On which events does
it block, what does it do elsewhere, and what do builds without it do with the
key?

Sources read first:

- **Claude Code** hooks reference, "Block the action when a hook fails"
  (https://code.claude.com/docs/en/hooks, fetched 2026-12-08). `command` and
  `http` hooks from 2.1.295, `mcp_tool` from 2.1.328. A failure is a hook that
  cannot start, exits with a code other than 0 or 2, times out, or prints
  invalid JSON. Under `"block"` it does what exit 2 does on that event, except
  on PermissionRequest, where it denies. No effect on Stop, SubagentStop,
  TaskCompleted, TeammateIdle or async hooks. Unset behaves as `"continue"`,
  except for a shell-form PreToolUse, PermissionRequest or PreSkillShellCommand
  hook on Windows without Git Bash, which Hooknostic never emits (its entries
  are exec form).
- **Codex** openai/codex#62831, first in `rust-v0.173.0`:
  `codex-rs/hooks/src/engine/failure_policy_tests.rs` and `discovery.rs`.
  Exit 1, exit 2, invalid output, a timeout and a start failure all count.
  `discovery.rs` refuses `block` on SessionEnd, PreModelRequest,
  PostModelRequest and async hooks. It drops *that handler* with a warning
  (`continue` inside the handler loop), and only a required, managed source
  turns that into a load error. Its test
  `failure_policy_is_preserved_in_discovery_and_trust_hashes` shows `onFailure`
  is part of the entry's trust hash, so `block` and unset or `continue` hash
  differently. Source read at 0.172.0, 0.173.0 and 0.175.0. At 0.172.0
  `HookHandlerConfig` has no such field, so the key cannot change the hash
  there.

**Live-probed on Windows over the loopback playback model**, in scratch
`npm install --prefix` installs, with no model credits spent. Not every build
ran every case:

| Build | Date | Cases |
| --- | --- | --- |
| Claude Code 2.1.337 | 2026-12-08 | the full matrix: every failure mode on PreToolUse, and UserPromptSubmit, PermissionRequest, PreCompact, PostToolUse, Stop, SessionStart and SessionEnd, plus controls. Plugin `hooks.json`; project `.claude/settings.json` for PreToolUse exit 1 only |
| Claude Code 2.1.295 | 2026-12-08 | exit 1 under block, and unset or `continue` controls, on PreToolUse, UserPromptSubmit, PermissionRequest and PreCompact. Project settings for PreToolUse exit 1 only |
| Codex 0.175.0 | 2026-12-08 | the full matrix, as for Claude 2.1.337 (no PreCompact) |
| Codex 0.173.0 | 2026-12-08 | exit 1 under block and controls on PreToolUse, UserPromptSubmit and PermissionRequest, and the SessionEnd load case |
| Claude 2.1.238, 2.1.294; Codex 0.148.0, 0.172.0 | 2026-12-08 | tolerance (below), Claude on both routes |
| Claude Code 2.0.0, below the supported range | 2026-12-09 | tolerance on project settings, with the entries in shell form (below) |
| Codex 0.173.0, 0.175.0 | 2026-12-10 | PreCompact on an auto-compaction: exit 1 and a timeout, each under block, unset and `continue`, and a hook that succeeds under block (below) |

The native builds ran from their binaries; 2.0.0 ships `cli.js`, run under Node.
Codex 0.140.0 and 0.147.0, the bottom of the Codex profile's range, were not
run. By source inspection (`codex-rs/config/src/hook_config.rs` at
`rust-v0.140.0` and `rust-v0.147.0`), only the top-level `HooksFile` is
`deny_unknown_fields`; `MatcherGroup` and `HookHandlerConfig` are not, so an
unknown handler key is ignored there as it is on 0.148.0.

## Method

```bash
node --experimental-strip-types .capture/hook-on-failure/drive.mjs \
  --harness claude|codex --bin <claude.exe|cli.js|codex.exe> [--out <dir>] [--set feature|tolerance] \
  [--only <case>] [--claude-form exec|shell] [--scratch <dir>]
```

`--scratch <dir>` names the folder each case's own subfolder is made in, as
`.capture/README.md` describes; the harness runs in that subfolder's
`project/`. A relative path resolves against the current folder. Without it,
the subfolders go in the system temp folder, as in the recorded runs.

Claude entries are exec form (`command` plus `args`), as Hooknostic generates
them, unless `--claude-form shell` writes one command string. A `--bin` ending
in `.js` runs under Node. Both options exist only to reproduce the records for
builds below the supported range (2.0.0 ships `cli.js`, and only shell form
runs there).

Each case gets a fresh scratch project and an isolated home (`CLAUDE_CONFIG_DIR`
or `CODEX_HOME`), and an environment without an enclosing Claude Code
session's variables (`withoutClaudeSession`: `CLAUDECODE`, `AI_AGENT`,
`TRACEPARENT` and every `CLAUDE_*` name bar Claude Code's Git Bash locator),
inherited `CODEX_*` or `HKN_CAPTURE_DIR` variables, or model credentials
(`environment.mjs`). The driver's `--version` read runs without them too. On
Windows every spelling of those names, and of each name the case sets, is
removed (`scripts/environment-names.mjs`).

This driver's own records (`tolerance.json`, `exec-form.json`, and the
2026-12-08 and 2026-12-09 records in `observations.json`) came from an earlier
filter. It removed model credentials, then every inherited name starting
`CLAUDE` or `CODEX_` except the Git Bash locator, and `AI_AGENT`, each only as
spelled in upper case. It did not remove `HKN_CAPTURE_DIR` or `TRACEPARENT`,
so either would have reached the harness had the shell set it; the records do
not say whether one was set. Its `--version` read ran with the shell's whole
environment. Those records are unchanged; nothing was recaptured. The
2026-12-10 Codex PreCompact records came from
`.capture/codex-model-request/drive.mjs` (below), not this driver, and this
note does not cover them.

The driver registers probe hooks on the events under test and scripts
one shell call that writes a marker file; the marker is the observation. Each
probe hook logs that it started, then fails in its mode:

| Mode | What the hook does |
| --- | --- |
| `timeout` | never exits (the entry's timeout is 3 s) |
| `exit1`, `exit2` | writes to stderr and exits 1 or 2 |
| `badjson` | prints `{"hkn": }` and exits 0 |
| `missing` | the command is an executable that does not exist |
| `ok`, `tee` | exits 0 with no output (controls) |
| `deny` | a valid PreToolUse deny (tolerance probe) |

Claude runs `claude -p --output-format stream-json`, with the hooks in a
plugin's `hooks/hooks.json` (`--plugin-dir`). The PreToolUse exit-1 case and
every tolerance case also run from project `.claude/settings.json`, the other
route Hooknostic writes. PermissionRequest cases drop
`--dangerously-skip-permissions`, and PreCompact runs `/compact` on a resumed
session. Codex runs `codex exec`; its PermissionRequest cases use
`approval_policy = "on-request"` with a call asking for
`sandbox_permissions: "require_escalated"`.

## Observed

`observations.json` and `tolerance.json` hold every case: whether the call ran,
the number of model requests, which probe hooks started, and the hook-failure
messages, with scratch paths replaced by `<scratch>`.

The full matrix, on Claude Code 2.1.337 and Codex 0.175.0:

| Event, under `onFailure: "block"` | Claude 2.1.337 | Codex 0.175.0 |
| --- | --- | --- |
| PreToolUse | **blocked** for timeout, exit 1, invalid JSON and missing executable; the model got the command and `failed; blocking because onFailure is "block"` (`timed out` for a timeout) and the hook's stderr | **blocked** for timeout, exit 1, exit 2, invalid JSON and missing executable; `hook: PreToolUse Blocked`, and the model got `PreToolUse hook failed. This hook is configured to block continuation on failure.` |
| UserPromptSubmit | **prompt blocked**: no model request, an `operation blocked by hook` notice | **prompt blocked**: no model request |
| PermissionRequest | **denied**, decision reason `hook`, with the same message | **rejected** (`PermissionRequest hook failed. …`) |
| PreCompact | **compaction blocked** (`Compaction blocked by PreCompact hook`) | **compaction skipped, turn interrupted** for exit 1 and a timeout (`hook: PreCompact Blocked`, `turn interrupted`): no compaction request, no PostCompact, no further request or Stop, exit 1. Observed 2026-12-10 on 0.173.0 too (below) |
| PostToolUse | the tool ran; the model got a `hook blocking error` | the tool ran; its result was **withheld** |
| Stop | unaffected (one model request) | a Stop hook that always failed **kept the turn going without end**: 373 model requests before the driver's 120 s limit |
| SessionStart | unaffected | **the turn ended** before any model request |
| SessionEnd | one run and no warning; the case registered two identical handlers, which Claude runs once, so it cannot say which loaded | `warning: onFailure:block requires a synchronous hook that supports blocking`, and **that handler was dropped**; the file's other handlers, an unset SessionEnd one included, ran |

On the first builds with the feature, the exit-1 cases agreed with this table:
Claude 2.1.295 blocked the PreToolUse call (plugin and project settings), the
UserPromptSubmit prompt and the PreCompact compaction, and denied the
PermissionRequest. Codex 0.173.0 blocked the PreToolUse call and the
UserPromptSubmit prompt, and dropped the SessionEnd handler set to block, with
the same warning. On 0.173.0 PermissionRequest did not fire in `exec` (its own
tests list the event), so that cell rests on source there.

**Codex PreCompact** (2026-12-10). This was driven by
`.capture/codex-model-request/drive.mjs`, the runner that already forces a
Codex auto-compaction over the loopback model. Its scenarios are
`precompact-{exit1,timeout}-{block,unset,continue}` and `precompact-ok-block`.
The runner refuses to start Codex unless the PreCompact entry on disk carries
the `onFailure` value its case names. Every child it starts runs with HOME,
USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP, CODEX_HOME and CODEX_SQLITE_HOME
inside the scratch folder, and it checks that before starting each one. Both
builds gave the same result in every arm:

| PreCompact hook | `onFailure` | compaction request | PostCompact | requests after | Stop | exit |
| --- | --- | --- | --- | --- | --- | --- |
| exits 1 | block | none | no | none | no | 1 |
| outlives its 3 s timeout | block | none | no | none | no | 1 |
| exits 1, or times out | unset or `continue` | sent (`hook: PreCompact Failed`, `context compacted`) | yes | the compaction, then the turn's next request | yes | 0 |
| succeeds | block | sent | yes | the compaction, then the turn's next request | yes | 0 |

`.capture/codex-model-request/promote-precompact-failure.mjs` appended these 14
records to `observations.json`, keeping every earlier record.

Controls on every feature build: the same failing hook unset, or set to
`"continue"`, let the call run. On 2.1.337 and 0.175.0 a hook that succeeded
under `"block"` let it run. Where the Claude project route was probed, it
agreed with the plugin route.

**Tolerance.** On Claude 2.1.238 and 2.1.294 (both routes) and Codex 0.148.0 and
0.172.0, a handler carrying `onFailure: "block"`:

- still loaded, and its deny applied;
- left the file's other entries running (a SessionStart hook beside it ran);
- when it failed, failed open, as it would without the key.

The key is ignored, not rejected. Claude Code 2.0.0 did the same on project
settings with the entries written in shell form (`commandForm: "shell"` in
`tolerance.json`). That build is below the supported range, which starts at
2.1.139, and generated hooks do not run on it (below); it is kept as capture
history, not as evidence for a supported build.

**Exec form.** Hooknostic's Claude entries are exec form (`command` plus
`args`), and generated exec-form hooks run from Claude Code 2.1.139, where the
supported range starts (`.capture/claude-exec-form`). With the probe entries in
that form, no probe hook started on 2.0.0, 2.0.77, 2.1.0 or 2.1.100, all below
the range: the `args` were dropped and `node` ran alone, reading the payload as
a script (`[stdin]:1` syntax error, a non-blocking hook failure). On 2.1.200
and 2.1.238 the same entries ran (`exec-form.json`). That says nothing about
`onFailure`.

## What this establishes

- From Claude Code 2.1.295 and Codex 0.173.0, `onFailure: "block"` turns a
  failed hook process into the event's block on PreToolUse, UserPromptSubmit,
  PermissionRequest and PreCompact (Codex PreCompact observed on 0.173.0 and
  0.175.0, on an auto-compaction). These are exactly the
  events where Hooknostic's `onHookError: "block"` already blocks a failing
  handler (the `<event>.block` cells).
- Elsewhere the switch would do things `onHookError` never promised. On Codex
  three of them are hazards: SessionEnd drops the handler, Stop loops, and
  SessionStart ends the turn.
- Older builds ignore the key, so emitting it needs no version gate. They keep
  failing open on a native failure. That is observed on Claude Code 2.1.238
  and 2.1.294, and from Codex 0.148.0, up to the first builds with the feature,
  and read from source for Codex 0.140.0 and 0.147.0. Claude Code 2.1.139
  through 2.1.237, the bottom of its supported range, were not probed; 2.0.0,
  below it, ignored the key too (shell form).

## Consequences recorded in the adapters

- Both generators emit `onFailure: "block"` when `runtime.onHookError` is
  `"block"`, and only on the events above (`CLAUDE_ON_FAILURE_BLOCK_EVENTS`,
  `CODEX_ON_FAILURE_BLOCK_EVENTS`). A test holds each set to the profile's
  `block` cells. Default (`"continue"`) output is unchanged.
- The playback lane builds with `onHookError: "block"`. From the build a
  profile's `.capture/hook-on-failure` record names, it breaks the PreToolUse
  entry's runtime path and requires the call to be blocked. A default build is
  the control and must fail open. Below that build, the lane requires a block
  build's hooks to keep working.
- ADR-0039, 2026-12-08 amendment.

## Not established

- macOS and Linux; `http` and `mcp_tool` handlers (Hooknostic emits neither).
- Codex PermissionRequest under `exec` on 0.173.0. Codex PreCompact on a manual
  `/compact`, under the other failure modes, or on builds other than 0.173.0 and
  0.175.0.
- The failure modes other than exit 1 on Claude 2.1.295 and Codex 0.173.0, and
  on Claude project settings anywhere.
- Codex 0.140.0 and 0.147.0, live (source only, above).
- Tolerance on Claude Code 2.1.139 through 2.1.237, the bottom of its supported
  range.
- SubagentStop (documented as unaffected on Claude, and not driven on either).
