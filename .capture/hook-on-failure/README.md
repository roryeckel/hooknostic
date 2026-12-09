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

**Live-probed on Windows, 2026-12-08, over the loopback playback model**, on
Claude Code 2.1.295 and 2.1.337 and Codex 0.173.0 and 0.175.0, and for tolerance
on Claude 2.1.238 and 2.1.294 and Codex 0.148.0 and 0.172.0. Every build was a
scratch `npm install --prefix` install, run directly from its native binary.
No model credits were spent.

## Method

```bash
node --experimental-strip-types .capture/hook-on-failure/drive.mjs \
  --harness claude|codex --bin <claude.exe|codex.exe> [--out <dir>] [--set feature|tolerance] [--only <case>]
```

Each case gets a fresh scratch project and an isolated home (`CLAUDE_CONFIG_DIR`
or `CODEX_HOME`). It registers probe hooks on the events under test and scripts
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

| Event, under `onFailure: "block"` | Claude 2.1.295 / 2.1.337 | Codex 0.173.0 / 0.175.0 |
| --- | --- | --- |
| PreToolUse | **blocked** for timeout, exit 1, invalid JSON and missing executable; the model got the command and `failed; blocking because onFailure is "block"` (`timed out` for a timeout) and the hook's stderr | **blocked** for timeout, exit 1, exit 2, invalid JSON and missing executable; `hook: PreToolUse Blocked`, and the model got `PreToolUse hook failed. This hook is configured to block continuation on failure.` |
| UserPromptSubmit | **prompt blocked**: no model request, an `operation blocked by hook` notice | **prompt blocked**: no model request |
| PermissionRequest | **denied**, decision reason `hook`, with the same message | **rejected** on 0.175.0 (`PermissionRequest hook failed. …`); on 0.173.0 PermissionRequest did not fire in `exec` (its own tests list the event) |
| PreCompact | **compaction blocked** (`Compaction blocked by PreCompact hook`) | not probed: Hooknostic has no Codex compaction block |
| PostToolUse | the tool ran; the model got a `hook blocking error` | the tool ran; its result was **withheld** |
| Stop | unaffected (one model request) | a Stop hook that always failed **kept the turn going without end**: 373 model requests before the driver's 120 s limit |
| SessionStart | unaffected | **the turn ended** before any model request |
| SessionEnd | one run and no warning; the case registered two identical handlers, which Claude runs once, so it cannot say which loaded | `warning: onFailure:block requires a synchronous hook that supports blocking`, and **that handler was dropped**; the file's other handlers, an unset SessionEnd one included, ran |

Controls on every feature build: the same failing hook unset, or set to
`"continue"`, let the call run. A hook that succeeded under `"block"` let it run.
On Claude the plugin and project routes agreed.

**Tolerance.** On Claude 2.1.238 and 2.1.294 (both routes) and Codex 0.148.0 and
0.172.0, a handler carrying `onFailure: "block"`:

- still loaded, and its deny applied;
- left the file's other entries running (a SessionStart hook beside it ran);
- when it failed, failed open, as it would without the key.

The key is ignored, not rejected.

## What this establishes

- From Claude Code 2.1.295 and Codex 0.173.0, `onFailure: "block"` turns a
  failed hook process into the event's block on PreToolUse, UserPromptSubmit and
  PermissionRequest, and on Claude's PreCompact too. These are exactly the
  events where Hooknostic's `onHookError: "block"` already blocks a failing
  handler (the `<event>.block` cells).
- Elsewhere the switch would do things `onHookError` never promised. On Codex
  three of them are hazards: SessionEnd drops the handler, Stop loops, and
  SessionStart ends the turn.
- Older builds ignore the key, so emitting it needs no version gate. They keep
  failing open on a native failure.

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
- Codex PermissionRequest under `exec` on 0.173.0, and Codex PreCompact.
- SubagentStop (documented as unaffected on Claude, and not driven on either).
