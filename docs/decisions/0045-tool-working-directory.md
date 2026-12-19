# ADR-0045: How a tool event names its working directory

## Status

Accepted, 2026-12-09, by owner decision: option (c), in the steps under
"Decision". The owner also decided that source-read evidence of Codex's remote
marker is enough to rate `tool.cwd` on Codex 0.175.0's unmarked `Bash`
PreToolUse and PostToolUse events once the captures it names land, a named
exception to ADR-0043 ([below](#the-exception-to-adr-0043)). Keeping
`tool.cwd` after a hook rewrite needs a capture of that path, not source
reading: on Codex it is omitted after a rewrite until one exists, and a
rewritten `Bash` command's capture covers `Bash` events only. Field names,
enrichment sources and migration timing stay open. Proposed 2026-12-08, and
revised twice on 2026-12-09 after review. Nothing in it was implemented when it
was accepted. Steps 1, 2 and 4 landed later, with `tool.cwd`, in #384 (the
2026-12-13 amendment), and Codex 0.177.4's rating under the standing rule in
#411 (the 2026-12-14 and 2026-12-15 amendments). Step 3, `session.root`, stays
out by the owner's 2026-12-13 decision.

Builds on ADR-0007 (the shell view), ADR-0023 (dispatching portable events),
ADR-0026 (the file view, and the amendment PR #336 proposes), ADR-0027
(optional rated event fields), ADR-0029 and ADR-0032 (a value the harness
states outside the tool call). Constrained by ADR-0002: a command hook is one
process per invocation and remembers nothing between events. Rated under
ADR-0043, with the one exception below. Hooknostic is not a sandbox or a
security boundary (`CONTRIBUTING.md`, "What Hooknostic is not"). This record
is about which facts an event carries, not about making a path guard safe.

## Context

Every canonical event carries a required `session.cwd`. A hook that reasons
about paths needs up to three different things:

- **a base**, only for a relative target: the directory the call runs in, in
  the path namespace of whatever executes it;
- **session metadata**: directories the harness states about the session, such
  as where it started;
- **a policy root**: the directory the hook decides to confine targets to. That
  is the hook's choice. It may come from the hook's own configuration, or from
  a stated directory the hook chooses to trust. No harness states it, and no
  field here will promise it.

`docs/concepts.md` called `session.cwd` "the session's working directory". PR
#336 captured Codex reporting something else on tool events
(`.capture/codex-tool-cwd`) and rewords it to "the working directory it
reports". The adapters fill the field from whatever their harness sends, and
what that is varies by harness, by event, by tool and by build.

Evidence below is marked **captured** (a payload this repository recorded),
**live-probe** (behaviour observed by effect, such as where a marker file
landed), **doc-derived** (vendor documentation), **source-read** (upstream
source or tests at a named tag, not driven), **inferred**, or **not
established**. A captured value shows what one session sent. That the value
stays put across a session is a separate claim, and it is marked on its own.

### Claude Code 2.x

- **Payload:** `cwd` on every event. The decoder maps it to `session.cwd`
  (`packages/adapter-claude/src/decode.ts`). The captured values are each
  session's project directory (`fixtures/claude/2.1`).
- **Documentation:** the vendor's hooks reference (`code.claude.com/docs/en/hooks`,
  fetched 2026-12-08) says `cwd` "follows Claude". It is the worktree root
  after Claude enters a worktree, and the new directory after a `cd`.
  `CLAUDE_PROJECT_DIR`, in the hook's environment, is "the project root where
  the session started". It "stays put" when Claude enters a worktree, so it is
  session metadata, not the directory Claude is working in (doc-derived).
  Neither behaviour is captured here.
- **Shell tools:** `Bash` takes no directory. Its advertised keys are
  `command`, `timeout`, `description`, `run_in_background` and
  `dangerouslyDisableSandbox` (`.capture/shell-dialects/claude-tools.json`). So
  `tool.shell.cwd` is absent. That a call runs in the payload's `cwd` is
  inferred.

### Codex

The decoder maps every payload's `cwd` to `session.cwd`
(`packages/adapter-codex/src/decode.ts`).

- **Before 0.166.0** (0.148.0 and 0.165.0 captured by PR #336): `cwd` is the
  turn's directory on every event, including a shell call with a `workdir`.
  `tool_input` is `{command}`, with no `workdir`. No captured payload has
  carried a `workdir` at the hook boundary. The defensive `exec_command` codec
  (`commandKey: "cmd"`, `cwdKey: "workdir"`) sets `tool.shell.cwd` only in the
  constructed `fixtures/codex/0.148/pre-tool-exec-command` fixture, which its
  README says no hook has received.
- **From 0.166.0, by event and tool:**

| Event and tool | What stdin's `cwd` names | Evidence |
| --- | --- | --- |
| SessionStart, UserPromptSubmit, Stop | the turn's directory | captured, 0.148.0 to 0.175.0 |
| PreToolUse, PostToolUse for `Bash` (`exec_command`) with a `workdir`, local | the call's `workdir`, a relative one joined to the selected environment's directory; on 0.175.0 with no `tool_target_is_remote` | captured 0.166.0, 0.174.0, 0.175.0; the marker landed there (live-probe) |
| the same without a `workdir` (or with an empty one) | the selected environment's directory, which is where the call runs. Each environment carries its own `cwd` (`TurnEnvironmentParams.cwd`), separate from the turn's (`TurnStartParams.cwd`), so this is the turn's directory only where the two coincide. | source-read at `rust-v0.175.0`: `handlers/unified_exec.rs` `resolve_cwd`, `app-server-protocol/src/protocol/v2/turn.rs` |
| the same on a remote executor, 0.166.0 to 0.174.0 | the hook host's directory, not the call's, and nothing marks the call as remote | source-read: `exec_command.rs` `pre_tool_use_cwd` returns `None` when remote |
| the same on a remote executor, 0.175.0 | the hook host's directory, with `tool_target_is_remote: true` when the call's target resolves to one remote environment | source-read: `hook_runtime.rs` `tool_target_is_remote`, which also drops the call's directory |
| PreToolUse, PostToolUse for any other tool, MCP calls among them | the hook host's directory. The default `pre_tool_use_cwd` supplies none. | source-read (`tools/registry.rs`); not driven |
| PreToolUse, PostToolUse for a direct `apply_patch`, 0.175.0 | the hook host's directory: the handler supplies no per-call directory before or after. A local one still carries `tool_target_is_remote: false`, and no `parent_tool_use_id`. | source-read (`handlers/apply_patch.rs`; `ApplyPatchToolOutput` keeps the default `post_tool_use_cwd`); not driven |
| PermissionRequest for a local shell command (also `write_stdin` and network access) | the action's directory | source-read from 0.166.0 (`tools/approvals.rs`, `events/permission_request.rs`); first driven on 0.174.0 and 0.175.0 (captured) |
| PermissionRequest for a remote one | the hook host's directory, unmarked: approvals carry no `tool_target_is_remote`, on 0.175.0 too | source-read (`approvals.rs` drops a remote action's directory) |
| PermissionRequest for `apply_patch`, an MCP call or `request_permissions` | the hook host's directory: these carry no tool directory | source-read |
| an intercepted `apply_patch`, 0.175.0: `Bash` PreToolUse, then `apply_patch` PreToolUse and PostToolUse | the call's `workdir` on all three. The two `apply_patch` events carry `parent_tool_use_id` and `tool_target_is_remote: false`. The patch's relative paths landed under it (live-probe). | captured. Upstream, the two `apply_patch` events report the patch's directory, `patch_cwd`: the shell call's directory joined with any `cd` before the heredoc. On a remote target they carry `true` and the host's directory (source-read). |
| the same, 0.174.0 | `Bash` PreToolUse only, carrying the heredoc; no PostToolUse | captured |

- **The locality marker, 0.175.0 only.**
  - `tool_target_is_remote` is `true` when a tool event's target resolves to
    one remote environment, and then stdin's `cwd` is the host's.
  - It is `false` on any local `apply_patch` event, because the marker
    follows the tool name (`is_patch` in `hook_runtime.rs`). So a direct
    `apply_patch` carries `false` beside the host's directory. Locality is not
    interception: only `parent_tool_use_id` marks an intercepted patch.
  - It is absent on a local call of any other tool, and whenever the
    invocation names no single environment.
- **Every route that fires a shell hook resolves the environment first
  (0.175.0).** This covers the routes analysed: `Bash` events
  (`exec_command`) and an intercepted patch's `apply_patch` events. It does
  not hold for tools generally. The registry's default `environments_for_input`
  returns `ToolEnvironments::All` (`tools/registry.rs`), so a tool that keeps
  the default names no environment, and its events carry no marker whatever
  their locality.
  - PreToolUse fires only from the registry's dispatch, the guardian's
    recorded-call path and patch interception. PostToolUse fires only from
    the registry's dispatch.
  - The first two set the invocation's environments before the hook runs,
    through `environments_for_input`, which for `exec_command` selects one
    executor. Interception names its environment.
  - Code Mode's nested calls take the registry route: `code_mode/mod.rs`
    `submit_nested_tool` calls `handle_tool_call_with_source`
    (`tools/parallel.rs`), which reaches `router.dispatch_tool_call_with_state`
    and the registry's `dispatch_any_with_state`. The 0.156.1 capture
    (`.capture/codex-code-mode`) saw a nested `exec_command` fire PreToolUse
    and PostToolUse.
  - `selected_executor` accepts a handler called with no selection
    (`ToolEnvironments::All`), but no such call fires a shell hook at the tag.
  - So an unmarked `Bash` event is local. That a remote one carries `true` is
    source-read only: no remote executor was driven. (Source-read at
    `rust-v0.175.0`: `core/src/hook_runtime.rs`, `tools/registry.rs`,
    `tools/router.rs`, `tools/parallel.rs`, `tools/code_mode/mod.rs`,
    `guardian/recorded_tool_call.rs`, `tools/context.rs`,
    `tools/handlers/mod.rs`. Every caller of the four hook entry points was
    listed in the tag's `core/src`.)
- **Recorded reviews (0.175.0).** The guardian's recorded-call path fires
  PreToolUse for a call it reviews instead of running, with
  `review_only: true`. The field is serialized only when true, and on
  PreToolUse only.
  - For an intercepted heredoc, it also calls `prepare_intercepted_patch` in
    review mode. So a local review's `apply_patch` PreToolUse carries
    `parent_tool_use_id`, `tool_target_is_remote: false` and
    `review_only: true`.
  - Nothing executes, and no PostToolUse follows: the result goes to the
    reviewer as an approval action.
  - Source-read at `rust-v0.175.0`: `guardian/recorded_tool_call.rs`,
    `hooks/src/schema.rs`. Not driven (PR #336 saw no `review_only`).

- **`workspace_cwd`:** 0.175.0 adds it on the intercepted patch's two
  `apply_patch` events only, beside `parent_tool_use_id` and
  `tool_target_is_remote`. Upstream sets it from the hook host's directory
  (`request.cwd`), and only when `parent_tool_use_id` is set. Approval events
  do not carry it (source-read, `events/pre_tool_use.rs` and
  `post_tool_use.rs` at `rust-v0.175.0`). Its captured value was the project.
- **The hook process:** it runs in the host's directory, separately from what
  stdin says. That is the turn's local environment directory, else the turn's
  directory (`tool_hook_cwd` in `core/src/hook_runtime.rs`, and
  `current_dir(cwd)` in `hooks/src/engine/command_runner.rs`; source-read at
  `rust-v0.166.0`, not captured). A command shim could read it as its own
  working directory.
- **The turn's directory moves.** The app-server's `TurnStartParams.cwd`
  overrides the working directory "for this turn and subsequent turns"
  (source-read, `app-server-protocol/src/protocol/v2/turn.rs` at
  `rust-v0.166.0` and `rust-v0.175.0`). So the host's directory, and the
  `workspace_cwd` taken from it, is the current turn's, not where the session
  started. A capture in which it stays fixed cannot show otherwise.
- **Not established:** macOS and Linux, MCP calls, a direct `apply_patch`, a
  remote executor, and a `review_only` review.

### GitHub Copilot CLI 1.x

- **Payload:** `cwd` on every event, required by the decoder
  (`packages/adapter-copilot/src/decode.ts`). The captured values are the
  directory each captured session ran in (`fixtures/copilot/1.0`).
- **Not established:** whether `cwd` follows a `cd`, whether it means where
  the session started, and where a call runs.
- **Shell tools:** they take no directory key (captured).
- **`GITHUB_WORKSPACE`:** the Linux 1.0.101 result (`workspace-probe.sh`,
  live-probe) is about where a stdio MCP server spawns. It is not evidence
  about the hook's `cwd`.

### OpenCode 1.x

- **Payload:** the callback carries no directory. The shim adds the plugin
  input's `directory`, given once when the plugin loads, and the decoder maps
  it to `session.cwd` (`packages/adapter-opencode/src/decode.ts`). The
  harness's own plugin-load record captures that value. The fixtures in
  `fixtures/opencode/1.18` reconstruct it from the tee's directory, checked
  identical, so their value is not itself harness-reported.
- **Shell tools:** `bash` advertises a `workdir` argument on Windows, Linux and
  macOS (`.capture/shell-dialects/opencode-v1-tools*.json`, 1.18.34). But no
  hook-boundary fixture carries one, and the decoder maps none (`bash` is
  `{ commandKey: "command" }`). So `tool.shell.cwd` is absent. Whether a call's
  `workdir` reaches the hook is not established.
- **Scope of the directory:** the plugin input's `directory` belongs to the
  plugin instance, given when it loads. That it is where a session started is
  not established.

### OpenCode 2.x

- **Payload:** `session.cwd` is the event's `location.directory`, else the
  plugin's `directory` (`packages/adapter-opencode/src/v2/decode.ts`). Both
  are scoped to an event or a plugin instance. That either is where a session
  started is not established.
- **`shell` with a `workdir`:** `tool.shell.cwd` is the `workdir`, verbatim
  (`fixtures/opencode/2.0/tool-shell-workdir-before`, captured). That fixture's
  `workdir` is one absolute path containing a space, and the command's output
  confirmed the call ran there (live-probe, 2.0.17). Other forms, such as a
  relative `workdir`, were not driven.
- **`shell` without a `workdir`:** the `observe` drive's relative marker
  landed in the project, the session's location, in that setup (live-probe,
  2.0.17).
- **File tools:** `tool-write-after` and `tool-patch-after` report absolute
  `target`s under the project for relative inputs (`probe.txt`, `added.txt`;
  captured).
- **Where the directories differ:** in those setups, the location, the plugin
  `directory` and the project were one directory. In nested checkouts they are
  not: a plugin instance received another location's session events
  (`.capture/opencode-v2`, "Nested checkouts"). Which directory a call without
  `workdir`, or a relative file target, uses there needs a probe.

### Pi 0.84 and 1.x

- **Payload:** `session.cwd` is the extension context's `ctx.cwd`
  (`packages/adapter-pi/src/decode.ts`). The captured values are in
  `fixtures/pi/0.84` and `fixtures/pi/1.3`.
- **Shell tools:** `bash` and `powershell` take no directory key (captured).
- **Not established:** that each call runs in `ctx.cwd` (inferred), whether
  `ctx.cwd` moves, and whether it means where the session started.

So `session.cwd` is already several things:

- a directory that stayed put in every capture on OpenCode, Pi and Copilot,
  and Codex's turn directory before 0.166.0. Whether any of them means where
  the session started is not established;
- on Claude Code, a current directory that a `cd` or a worktree moves
  (doc-derived);
- on Codex from 0.166.0, the call's directory for local shell calls and their
  approvals, and on 0.175.0 for an intercepted patch's `apply_patch` events
  (captured). On other tool events it is the host's directory.

ADR-0026 decision 3 says a Codex patch's relative paths are "relative to the
session's working directory". PR #336 amends that to "the `cwd` the payload
reports". That is right for the patch Codex intercepts, since its paths landed
under `cwd`, but it leaves the base in a field named for the session.

### What a hook can and cannot get from this

- **The base:** only a relative target needs one. An absolute target names
  its file without a base.
- **Containment:** even with the right base, containment is not a string
  prefix. A target can reach outside through a symlink or a Windows junction,
  can differ only in case on a case-insensitive filesystem, and can change
  between the hook's check and the call. A hook that confines paths has to
  compare resolved, filesystem-aware paths, and accept that race.
- **What the views cover:** a shell command that touches a file is a shell
  call, which Hooknostic does not parse (ADR-0026, "What the view does not
  cover").
- **What is wrong today:** taking the base from `session.cwd` is wrong on Codex
  calls other than local shell calls and intercepted patches. Taking a policy
  root from it is wrong
  wherever it moves: on Codex from 0.166.0 when the model passes a `workdir`
  (captured), and on Claude Code after a `cd` (doc-derived). Whether a
  `workdir` outside the project is accepted is not established.

## Options

### (a) `session.cwd` is "the directory the harness reports for this event"

Documentation only, as PR #336's `docs/concepts.md` wording already reads.
ADR-0026's base stays "the `cwd` the payload reports".

- **Values:** unchanged on every harness, event and build.
- **For authors:** nothing breaks. But nothing separates a base from session
  metadata, and the field's meaning differs per harness, event and build.
- **Cost:** none.

### (b) `session.cwd` is the session's directory wherever the harness states it, beside a new tool-scoped `tool.cwd`

`tool.cwd` would be optional and rated (ADR-0027 ids `tool.before.tool.cwd`,
`tool.after.tool.cwd`, `tool.error.tool.cwd` and
`permission.request.tool.cwd`), as described under (c).

- **Claude Code:** `session.cwd` would become `CLAUDE_PROJECT_DIR`, read from
  the hook's environment. That changes its value after a `cd` or inside a
  worktree, and it would still be the starting project, not the directory
  Claude works in.
- **Codex from 0.166.0, tool events:**
  - Stdin states no session directory, so the required field cannot be filled
    from stdin alone.
  - The hook process's own working directory is the host's directory
    (source-read, not captured). It is the current turn's, which a client can
    override for later turns, so it is not the session's.
  - On 0.175.0 an intercepted patch would take `workspace_cwd`, moving
    `session.cwd` from `sub/` to the project. A hook that resolves that
    patch's paths against `session.cwd`, as ADR-0026 and PR #336 tell it to,
    would then resolve them against the wrong directory.
- **Copilot, OpenCode and Pi:** unchanged.
- **Cost:** a new field, plus value changes in a required one, still unproven
  on the Codex builds that motivated it.

### (c) Keep `session.cwd` as reported, and add two optional rated fields

This is (b) as the PR #336 review framed it: preserve the required
`session.cwd` for compatibility, and expose separately named optional
directories until a migration could give `session.cwd` strict semantics.

- `session.cwd`: unchanged everywhere, with (a)'s definition.
- **`tool.cwd`, the effective base:** the directory the call executes in, in
  the executor's path namespace. It is present only where the adapter has
  established both that directory and that the call runs where the hook can
  name it. A value that may belong to another machine, with nothing in the
  event to tell, is never emitted: a hook that checks `!== undefined` would
  trust it. So no level below `exact` stands in for that doubt.
- **A session field** (`session.root` here; the name is open), session
  metadata only. It promises: the directory the harness states as where the
  session started, which a `cd`, a `workdir`, entering a worktree or a later
  turn does not move. It is not the active workspace, and not a policy root.
  A mapping qualifies only on evidence of that meaning: documentation or
  source that gives it, confirmed by a capture of a session that moved after
  starting. A value that merely stays fixed in a capture does not qualify, and
  neither does one scoped to a plugin instance or an event.

In the table, a **candidate** is a mapping that awaits the evidence named;
until then the field is absent.

| Harness, builds, event and tool | `tool.cwd` under (c) | `session.root` under (c) |
| --- | --- | --- |
| Claude Code, tool events | candidate: the payload's `cwd`, once a capture shows calls run there | candidate: `CLAUDE_PROJECT_DIR`, documented as where the session started (doc-derived), once a capture of a moved session confirms it and environment enrichment is accepted |
| Codex before 0.166.0 | absent: `workdir` is dropped | absent: `cwd` is the turn's directory, and nothing states the session's start |
| Codex 0.166.0 to 0.174.0, `Bash` Pre/PostToolUse | candidate: `cwd`, once locality can be established; a remote call reports the host's directory unmarked | absent: the host's directory follows the turn, which a client can override |
| Codex 0.175.0, `Bash` Pre/PostToolUse | absent when `tool_target_is_remote` or `review_only` is `true`. Otherwise `cwd`, rated `exact` under [the exception to ADR-0043](#the-exception-to-adr-0043) once the two captures it names land, and omitted after a rewrite until a rewritten `Bash` command is captured. Every route that fires these events resolves one environment first, Code Mode's nested calls included, so the call is local (source-read). That a remote call carries `true` is source-read only, and by owner decision that suffices. | as above |
| Codex from 0.166.0, `Bash` PermissionRequest | candidate: `cwd`, once approvals carry a locality marker. A capture of a local approval, as on 0.174.0 and 0.175.0, verifies that run only. | as above |
| Codex from 0.166.0, other tools (a direct `apply_patch` included) and other approvals | absent: stdin carries the host's directory, not the call's. A direct `apply_patch`'s `false` marker does not change that. | as above |
| Codex 0.175.0, intercepted `apply_patch` | `cwd` when the event carries both `parent_tool_use_id` and `tool_target_is_remote: false`, and not `review_only: true` (captured, live-probe); absent if any condition fails, and omitted after a rewrite until a rewritten intercepted patch is captured | absent: `workspace_cwd` is the host's directory, the current turn's |
| Codex, events other than tool events | none (not tool-scoped) | as above |
| Copilot | absent until a capture shows where a call runs | candidate: the payload's `cwd`, once evidence shows it means where the session started |
| OpenCode 1.x | absent: whether `workdir` reaches the hook is not established | candidate: the plugin input's `directory`, plugin-scoped (captured at plugin load), once evidence shows it is the session's start |
| OpenCode 2.x `shell` | `workdir` when it is an absolute path (one captured and honoured, live-probe); a relative `workdir`, and a call without one, absent until established (the nested-checkout probe) | candidate: `location.directory`, event-scoped (captured), on the same condition |
| OpenCode 2.x file tools | absent until the nested-checkout probe | as above |
| Pi | absent until captured | candidate: `ctx.cwd`, once evidence shows it means where the session started |

Codex's profile would split at 0.166.0 and 0.175.0.

### What any new field must also decide

- **Partial availability: one rule.** ADR-0027 decision 3 makes every
  registered field optional in the event's type, so a handler already copes
  with absence. ADR-0026 decision 7 leaves per-call availability to feature
  detection.
  - So a rating states the fidelity of the value when the decoder sets it, and
    its rationale says when it is set. Whether one call carries it is
    per-call: `!== undefined`.
  - OpenCode 2.x's absolute `workdir`, present when the model passes one, and
    Codex's base on an intercepted patch marked local, are the same case and
    are rated the same way. The first version of this record rated such cases
    differently.
  - Uncertainty about whether a value is right is not partial availability. A
    value that may be wrong with nothing in the event to tell is not emitted
    (above).
  - HN108 reports a target's rating for a declared field: an error where the
    target never produces it, the `onBelowMinimum` severity below the minimum,
    and information otherwise. It cannot report a value missing from one
    call. Dispatch refuses a field the target never produces (ADR-0027
    decision 6), not a missing value.
  - A hook that needs a base therefore decides per call what to do without
    one.
- **Schemas and dispatch under `schemaVersion: 1`.**
  - Both fields are additive and optional, so the schema version stays 1. But
    the SDK's strict schemas (`toolInvocationSchema` and
    `baseHookEventSchema`'s `session`, `@hooknostic/sdk/schemas`) reject
    unknown keys, so they must be extended.
  - `hooknostic dispatch` must derive an input-backed `tool.cwd` from
    `tool.input` with the rest of the tool view, so a test cannot state it.
  - A test may state an envelope-backed `tool.cwd` or `session.root` only on a
    target whose adapter declares that source. Dispatch then validates it as
    it validates a stated dialect (ADR-0029) or MCP identity (ADR-0032).
- **Rewrites.** Each adapter declares the source, as ADR-0029 does:
  `input`, `envelope` or `none`.
  - An input-backed base (OpenCode 2.x `workdir`) is re-derived after every
    rewrite, and removed when the rewrite removes or invalidates its source
    (ADR-0007 decision 6, ADR-0026 decision 6).
  - `updateShell` stays command-only (ADR-0007), so it never moves a call.
  - An envelope-backed base (Codex) survives a rewrite only where a capture
    of that path shows that the rewritten call still runs in the same
    directory. By owner decision on 2026-12-09, source reading is not enough
    here, and the exception below does not cover it. So after a rewrite,
    `tool.cwd` is omitted on Codex until such a capture exists. The source
    read below says what each capture should find; on its own it keeps no
    base:
    - `exec_command`, at `rust-v0.166.0` and `rust-v0.175.0`:
      `with_updated_hook_input` takes only the rewritten command and
      replaces only the `cmd` argument, keeping the call's `workdir`.
    - an intercepted patch, at `rust-v0.175.0`: its directory (`patch_cwd`)
      is computed before the hooks run and reused after a rewrite, and a
      rewrite naming another environment is refused (`handlers/apply_patch.rs`
      `prepare_intercepted_patch`). The rewritten patch cannot carry a
      `workdir` of its own: `parse_patch` never yields one, and a patch's
      `workdir` comes only from a `cd` before the heredoc
      (`apply-patch/src/parser.rs`, `invocation.rs`).

    Each capture covers its own path. A capture on 0.175.0 of a rewritten
    `Bash` command establishes keeping the base on `Bash` events only. After
    an intercepted patch is rewritten, `tool.cwd` stays omitted until a
    rewritten intercepted patch is itself captured.
- **Path namespace.** Upstream renders Codex's value in the executing tool's
  path convention (source-read). A remote call's directory is not in the
  hook host's namespace, which is why upstream drops it for a remote target.
  The base is absent wherever a call may be remote and the event does not
  say.
- **Reviews: absent, not an intended base.** On a Codex recorded review
  (`review_only: true`), `tool.cwd` is absent.
  - `tool.cwd` names where a call executes, and a review executes nothing.
  - Defining it as the intended base on reviews would give one field two
    meanings, which a hook could not tell apart without reading `raw`.
  - `review_only: true` does not make stdin's `cwd` the directory the call
    would run in: upstream drops the tool's directory for a remote target, and
    a direct `apply_patch` supplies none even locally, so both report the hook
    host's directory (source-read, `hook_runtime.rs` at `rust-v0.175.0`). A
    hook may read raw `cwd` as the intended base of a reviewed call only where
    the specific tool and event establish that meaning, as the local
    intercepted patch's markers do.
  - If reviews need a portable base, that is a separately named field, decided
    when a review is captured.
- **`tool.shell.cwd`.** It stays what ADR-0007 made it: the shell tool's own
  input key.
- **ADR-0026's paths stay verbatim.** `tool.file.paths` is unchanged, and
  Hooknostic resolves nothing. Decision 3's base for a relative patch path
  becomes `tool.cwd` where present, with no stated base where absent. Under
  (a), PR #336's reading stands.

## Decision

Adopt **(c)**, in steps.

1. Now: document `session.cwd` with (a)'s definition, per adapter, in the
   SDK's documentation. No value changes on any harness.
2. Add `tool.cwd`, rated `exact`, only where both the directory and the
   call's locality are established:
   - Codex 0.175.0's intercepted `apply_patch`, when the event carries both
     `parent_tool_use_id` and `tool_target_is_remote: false`, and not
     `review_only: true`. Neither marker alone is enough: a local direct
     `apply_patch` is marked `false` too, and reports the host's directory. A
     recorded review carries both, and runs nothing. Omitted after a rewrite
     until a rewritten intercepted patch is captured (above);
   - Codex 0.175.0's `Bash` (`exec_command`) PreToolUse and PostToolUse:
     stdin's `cwd`, absent when `tool_target_is_remote` or `review_only` is
     `true`. That an unmarked event is local rests on source-read evidence,
     under the exception below. The field lands on these events after two
     captures on 0.175.0: an unmarked call without a `workdir`, and a
     background command's completion through `write_stdin`. Until a
     rewritten `Bash` command is captured, it is omitted after a rewrite
     (above);
   - OpenCode 2.x `shell` with an absolute `workdir`.

   Absent elsewhere, the candidates in the table included, until their
   evidence lands. Amend ADR-0026 decision 3 to name `tool.cwd` as the base.
3. Add `session.root` only where evidence establishes that a value means
   where the session started. No mapping qualifies today. Claude Code's
   `CLAUDE_PROJECT_DIR` comes nearest: its meaning is documented, but not
   captured. OpenCode's directories are scoped to a plugin or an event,
   Copilot's and Pi's are captured but not shown to be start directories, and
   Codex states none, since its host directory follows the turn.
4. Document for hooks that reason about paths:
   - a base is needed only for a relative target;
   - when one is absent, the hook decides per call, and failing closed is the
     safe default;
   - the hook chooses its policy root;
   - containment is a resolved, filesystem-aware comparison that cannot rule
     out a race;
   - file access through the shell is not covered;
   - Hooknostic is not a security boundary.
5. Leave any change to what `session.cwd` means to a later `schemaVersion`.

(b) is rejected. It changes a required field's values, and its promise is
unproven on the Codex builds that motivated it.

### The exception to ADR-0043

ADR-0043 decision 1 says `exact` needs observed evidence. Step 2 rates Codex
0.175.0's `Bash` mapping `exact` although part of it is only source-read. The
owner approved that on 2026-12-09 as a named exception, scoped to exactly
this:

- **The rating:** `tool.cwd` on Codex 0.175.0's `Bash` (`exec_command`)
  PreToolUse and PostToolUse events that carry neither
  `tool_target_is_remote: true` nor `review_only: true`. No other field,
  event, tool, build or harness, and not a value kept after a rewrite.
- **Captured: the local value.** On a local call with a `workdir`, stdin's
  `cwd` is the call's directory, and the call's marker landed there (captured
  on 0.166.0, 0.174.0 and 0.175.0; the marker, live-probe).
- **Source-read, and only this: that a remote call is marked.** Every route
  that fires these events resolves one environment first, and a call whose
  target resolves to a remote one carries `tool_target_is_remote: true`. That
  was read at `rust-v0.175.0`, in the files listed under Context. No remote
  executor was driven.
- **The record keeps that provenance.** The rating cites the captured record
  for the local value, and says that the marker guarantee was source-read at
  `rust-v0.175.0`. Nothing records the guarantee as captured or live-probe.

The exception reaches only the local value captured above. So the change that
lands the field first captures two things on 0.175.0, through the
harness-capture skill:

- **An unmarked call without a `workdir`, or with an empty one.** What
  stdin's `cwd` names then is source-read (`resolve_cwd`, under Context), and
  the event cannot say which case it is: `tool_input` carries no `workdir`.
- **A background command's completion through `write_stdin`.** At
  `rust-v0.175.0`, a `write_stdin` poll that sees the original command finish
  emits that command's `Bash` PostToolUse, with the `cwd` stored with the
  process (`handlers/unified_exec/write_stdin.rs` `post_tool_use_payload`,
  which reads `ExecCommandToolOutput.tool_cwd` in `tools/context.rs`).
  A foreground capture does not exercise that path.

A hook-rewritten `Bash` command is not among them. The field lands without
it, and until it is captured, `tool.cwd` is omitted after a rewrite
(Rewrites, above). A capture of a remote executor's `true` marker would retire
the exception.

## Open decisions

- **Names:** `tool.cwd` or `tool.workingDirectory`; `session.root`,
  `session.startDirectory` or `session.projectDirectory`.
- **Enrichment sources:** may an adapter fill a field from outside the
  payload?
  - the hook process's own working directory (Codex);
  - the hook's environment (`CLAUDE_PROJECT_DIR`);
  - a plugin input (OpenCode's `directory`, already used).

  Each needs a capture of what it holds before a rating.
- **Migration timing:**
  - whether steps 2 and 3 land together, and whether `session.root` is worth
    adding before any harness qualifies;
  - whether `session.cwd` ever takes a strict meaning, and in which
    `schemaVersion`.
- **Evidence needed before ratings:**
  - Claude Code: `cwd` after a `cd` and in a worktree, `CLAUDE_PROJECT_DIR`
    beside it, and where a `Bash` call runs;
  - Codex: the two captures the exception needs on 0.175.0 (an unmarked
    `Bash` call without a `workdir`, and a background command's completion
    through `write_stdin`); a rewritten `Bash` command, before `tool.cwd` is
    kept after a rewrite on `Bash` events, and a rewritten intercepted patch,
    before it is kept there; a locality signal for approvals, which no
    capture of a local approval supplies; MCP calls and a direct
    `apply_patch`, driven to confirm the source read; a `cd` before an
    intercepted heredoc; and a `workdir` outside the project. A remote
    executor on 0.175.0 (the `true` marker on a shell call, and the
    directory) is no longer needed before the `Bash` rating: by owner
    decision the source read suffices, and a capture would retire the
    exception;
  - Copilot and Pi: whether their directory follows a `cd` or means where the
    session started, and where their calls run;
  - OpenCode: v2 in nested checkouts and with a relative `workdir`; whether
    v1's `workdir` reaches the hook; and whether either version's directory
    means where the session started.

A correlation field for Codex 0.175.0's `parent_tool_use_id` is out of scope,
and the value stays in `raw`. The adapter reads it only to recognize an
intercepted patch.

## Consequences

- Under (a), not chosen, nothing would change, and a base, session metadata
  and a policy root would stay folded into one field.
- Under (c), as decided:
  - The base and the session metadata each get a name, and a policy root
    stays the hook's own choice.
  - One `exact` rating, Codex 0.175.0's unmarked `Bash` `tool.cwd`, rests in
    part on source-read evidence, by the exception above. If that reading is
    wrong, a remote call reaches a hook with the host's directory as its
    `tool.cwd` and nothing in the event to tell. That is the cost the
    exception accepts.
  - Absence is the documented "not established" signal (AGENTS.md:
    normalization is additive). HN108 reports targets that never produce a
    declared field, or produce it below the minimum.
  - `session.cwd` keeps working for every hook that reads it today.
  - When implemented, the canonical fixtures gain the new fields wherever the
    decoders set them, and ADR-0027's contract requires a fixture for each
    rated field.
- Either way, PR #336's fixtures stay valid. They pin what Codex sends, and
  the decoder's `session.cwd` does not change.

## Amendment, 2026-12-10: the two 0.175.0 captures

The two captures the exception names were run on codex-cli 0.175.0, Windows,
over the loopback playback model, and recorded in `.capture/codex-tool-cwd`
(README section "2026-12-10", `observations.json`). Both agree with the source
read above:

- **An unmarked call without a `workdir`, and with `workdir: ""`:** stdin's
  `cwd` on `Bash` PreToolUse and PostToolUse was the project, the selected
  environment's directory, and the call's marker landed there (live-probe).
  Neither event carried `tool_target_is_remote` or `review_only`.
- **A background command's completion through `write_stdin`:** the
  `exec_command` call (with `workdir` = `sub/`) returned a running session and
  fired no PostToolUse. One `Bash` PostToolUse came on completion observed by
  the `write_stdin` poll: after the model sent the poll, and before the model
  received its "exited" output. It carried the original call's `tool_use_id`
  and `tool_input`, and `cwd` = `sub/`, where the marker landed (live-probe).
  No marker field appeared. The timed trace is
  `.capture/codex-tool-cwd/background-0.175.0.json`.

Nothing above is changed: the field, its name and its rating still land in a
later change.

## Amendment, 2026-12-13: `tool.cwd`, and what lands with it

**The name.** By owner decision on 2026-12-13, the tool-scoped field is
`tool.cwd`, matching `session.cwd`, not `tool.workingDirectory`. That closes the
first half of "Names" under Open decisions. The session field's name stays open
with the field itself.

**What this change lands.** Steps 1, 2 and 4 of the Decision, and the ADR-0026
amendment, as scoped above. Nothing above is changed.

- **Step 1.** `session.cwd` is documented as the directory the harness reports
  for the event, per adapter, in the SDK's `BaseHookEvent` and in
  `docs/concepts.md`. No value changes.
- **Step 2, the field.** `ToolInvocation.cwd`, with registered field ids
  `tool.before.tool.cwd`, `tool.after.tool.cwd`, `tool.error.tool.cwd` and
  `permission.request.tool.cwd` (ADR-0027). Each adapter declares its source,
  `input`, `envelope` or `none`, which `inspect` and the generated support page
  print and the contract suite holds the classifier to. A rewrite re-derives an
  `input` one and drops any other. `hooknostic dispatch` derives an `input` one,
  refuses one a test states there, accepts a stated `envelope` one only where the
  target's range rates the field and the target's classifier gives that tool
  one, and leaves a derived value off an event whose field the target does not
  rate.
- **Step 2, Codex.** Rated `exact` on `tool.before` and `tool.after` in a
  profile for the build 0.175.0 alone (`CODEX_TOOL_CWD_RANGE`,
  `>=0.175.0 <=0.175.0`, which no prerelease satisfies). The exception above
  names that build and no other, and 0.176.0 and 0.177.x were already
  published, unread. So the profile split has 0.175.0 on one side and every
  other build of the model-request range on the other
  (`>=0.171 <0.175.0 || >0.175.0 <1`), and a target gets the field only with a
  range within 0.175.0, such as `0.175.0`; a prerelease target such as
  `0.175.1-beta.1` does not. The rolling playback record is placed in the
  profile covering the build it records. `hooknostic dispatch` refuses an empty
  stated directory, and, because stdin's one `cwd` is both `session.cwd` and
  `tool.cwd` here, a test that states the two differently; an omitted
  `session.cwd` takes the stated directory. The decoder sets it on exactly the cases of step 2: an
  unmarked `Bash` PreToolUse or PostToolUse, and an intercepted `apply_patch`
  marked local. It is never set on PermissionRequest, and is dropped by any
  rewrite. The rating cites the captured local value and says that the remote
  marker guarantee is source-read at `rust-v0.175.0`, not captured or
  live-probe.
- **Step 2, Codex fixtures.** `fixtures/codex/0.175`. The intercepted pair is
  the captured 0.175.0 payloads. The `Bash` PreToolUse is captured on 0.175.0
  (`.capture/interrupt`). The `Bash` PostToolUse is projected: the background
  command's event from `.capture/codex-tool-cwd` with another session's
  metadata, as its README says. A run that keeps one session's pair would
  replace both.
- **Step 2, OpenCode 2.x.** An `input` source: the `shell` tool's `workdir`
  when it is fully qualified in the path convention of the machine OpenCode
  runs on, which the event's own directory (`session.cwd`, the plugin's
  directory on a tool callback) shows: a drive-letter path where that
  directory is a Windows one, a root path where it is a POSIX one, and
  nothing where it is neither (a UNC directory included). The drive-letter
  form was captured; the root form ran in Linux playback, which checks the
  printed directory. A UNC `workdir` is left out: no command was observed
  running in a share. Rated `exact` on `tool.before` and
  `tool.after` on `>=2.0.17 <2.0.29` (captured on 2.0.17) and `>=2.2.0 <3`
  (2.4.5), so a target gets it only with a range within one of them; never set
  on `tool.error`, whose call may not have run (no error with a `workdir` was
  captured). Not rated on `>=2.0.29 <2.2.0`: playback shows commands there
  running in a requested `workdir` (2.0.32 on Windows, 2.0.32 and 2.1.4 on
  Linux), but kept no hook payloads, so that both hook inputs carried the key
  is not established. One `shell` call on a build of that range with an
  absolute `workdir` distinct from the project, recording its `execute.before`,
  its completed `execute.after` and the command's printed working directory,
  retaining both hook inputs, would establish it
  (`fixtures/opencode/2.0/tool-cwd/README.md`). `hooknostic dispatch` installs
  the rewrite derivation only on events whose field the target's range rates,
  as the shim does, so a rewrite cannot create one elsewhere.
- **Step 4.** `docs/writing-hooks-safely.md`, "Reason about paths with a base, a
  root and a resolved comparison".

**What stays open.** `session.root` and its name (step 3: no mapping qualifies);
any enrichment source outside the payload; the candidates in the table above;
`tool.cwd` on Codex approvals, on Codex builds other than 0.175.0, and after a
rewrite; a relative `workdir` on OpenCode 2.x, and OpenCode 2.0.29 to 2.1.x;
and migration timing. No
playback lane drives Codex 0.175.0 with a target of that range, so the Codex
mapping is checked against fixtures only.

## Amendment, 2026-12-14: a standing rule for later Codex builds

The exception to ADR-0043 names 0.175.0 alone. So a later build whose payloads
and source match 0.175.0's still left its targets without `tool.cwd`, and each
new build reopened the same decision. On 2026-12-14 the owner decided to
replace that case-by-case decision with a standing rule, and to apply it first
to 0.177.4.

**The rule.** A Codex build after 0.175.0 qualifies for the `tool.cwd` rating
when **both** of these hold:

- **(a) A full route re-read** of its source at its release tag
  (`rust-v<version>`). "Full" means every route below, read at that tag and
  recorded with the files and lines read. A comparison with an earlier tag is
  not enough.
  - **R1, the entry points.** Every non-test caller of
    `run_pre_tool_use_hooks` and `run_post_tool_use_hooks` in
    `codex-rs/core/src` (in `hook_runtime.rs` at 0.175.0), listed by search
    at the tag. Also every caller of the functions through which those calls
    are reached: the registry's `apply_pre_tool_use` and
    `apply_post_tool_use`, and `prepare_intercepted_patch`. And **every
    producer of the hook names `Bash` and `apply_patch`**: the handlers that
    name them explicitly, and every tool that can reach either name through
    the registry's default naming (`function_hook_tool_name` and
    `flat_tool_name`). That includes tools a client or an extension registers,
    such as dynamic tools, and how their names are validated.
  - **R2, how stdin is built.** `codex-rs/hooks/src/events/pre_tool_use.rs`
    and `post_tool_use.rs` (`command_input`), and `events/common.rs`
    (`command_input_cwd`). This covers how `cwd`, `tool_target_is_remote`,
    `parent_tool_use_id`, `workspace_cwd` and `review_only` are set.
  - **R3, the host's directory.** `tool_hook_cwd`.
  - **R4, the remote marker.** `tool_target_is_remote`, and the filter that
    drops the tool's directory when it is `true`, in both hook functions. Also
    `ToolEnvironments::hook_ids` and `single_id` (`tools/context.rs`).
  - **R5, the environment resolved before each hook.** Registry dispatch
    (`live_environment_resolver`, else `environments_for_input`, before
    `apply_pre_tool_use`), the guardian's recorded call, and the intercepted
    patch's named environment. Then `exec_command`'s and `write_stdin`'s
    selection, the registry's default, and the selection of every other
    producer found under R1.
  - **R6, the routes into the registry.** `tools/router.rs`
    `dispatch_tool_call_with_state`, `tools/parallel.rs`
    `handle_tool_call_with_source`, `tools/code_mode/mod.rs`
    `submit_nested_tool`, and any new caller of these.
  - **R7, `cwd` on each route.** For `exec_command`: `pre_tool_use_cwd`
    with `resolve_cwd`, and the PostToolUse payload with the stored
    `tool_cwd` (foreground, and through a `write_stdin` poll). For the
    intercepted patch: `patch_cwd` before and after. For the default:
    `pre_tool_use_cwd`, the output trait's `post_tool_use_cwd`, and what a
    direct `apply_patch` reports. For every other producer found under R1: its
    directory before and after.
  - **R8, rewrites.** `exec_command`'s and the intercepted patch's
    `with_updated_hook_input`, for the record.

  A route renamed or moved at the tag is re-read under its new name. A new
  route that reaches R1 is added to the list in the record.

  The re-read must reach 0.175.0's conclusions, for **every** producer found
  under R1, not only the built-in handlers:
  - every route that fires a `Bash` PreToolUse or PostToolUse, or an
    intercepted `apply_patch` pair, resolves one environment first;
  - a call whose target resolves to a remote environment carries
    `tool_target_is_remote: true`, and its directory is dropped;
  - an unmarked `Bash` event, and an intercepted pair marked `false`, report
    the call's local directory.

  Where a producer fails them, the build qualifies only if the decoder can
  tell that producer's events apart on evidence, captured or source-read
  from what the payload carries, and withholds `tool.cwd` from them.
- **(b) A loopback capture matching the 0.175.0 observations.** These are the
  runs of `.capture/codex-hook-ask/drive.mjs` that
  `.capture/codex-tool-cwd` records for 0.175.0 and 0.177.4, on the exec
  surface, each the `none` variant. Each runs a scratch install over the
  playback model:
  - `--workdir sub`;
  - `--workdir omit`;
  - `--call patch`;
  - `--call background`.

  "Matching" means the same keys and directories on every tool event:
  - the call's directory as `cwd` on `Bash` PreToolUse and PostToolUse, with
    and without a `workdir` and on the background completion;
  - no marker field on a local `Bash` event;
  - `parent_tool_use_id` and `tool_target_is_remote: false` on the
    intercepted pair, with its `cwd` the patch's directory;
  - each call's marker file landing in the `cwd` its events reported.

**What a qualifying build gets.** Its own captured fixtures, promoted from that
capture under `fixtures/codex/<dir>`, with a provenance README and decoder
tests that fill `tool.cwd` for that build. Its re-read is recorded in
`.capture/codex-tool-cwd`, and named in a profile note. The build then joins
the rated range as a singleton: inclusive lower and upper bounds equal to the
qualifying version. The field's rationale and evidence name it.

**What does not qualify.** A build that fails either condition stays
unrated, and so does a build that has not been checked. Builds between
qualifying builds are not rated by interpolation. A range such as
`>=0.175.0 <=0.177.4` would rate 0.176.x, which nobody read or captured, so the
range is a union of singletons. Rating a span instead would need an argument
for why that is sound, and the owner's approval first.

**What the rule does not change.**

- **The exception's nature and scope.** The exception to ADR-0043 covers
  exactly what it covered for 0.175.0: `tool.cwd` on **unmarked `Bash`**
  PreToolUse and PostToolUse, whose locality is source-read. It reaches each
  qualifying build only through that build's own re-read. It stays
  source-read, never captured or live-probed, until a remote executor is
  captured. It covers no other field, event, tool or harness.
- **The intercepted patch is not under the exception.** Its pair marked
  `tool_target_is_remote: false` is rated on observed evidence: the marker is
  in the payload, and the capture saw the patch land in `cwd`. A qualifying
  build needs that observation in its own capture (b). The exception does not
  stand in for it.
- **Approvals.** PermissionRequest stays unrated: approvals carry no
  locality marker.
- **Rewrites.** `tool.cwd` stays omitted after a rewrite until a rewritten
  call is captured. The R8 read is a record, not evidence for keeping it.
- **Reviews.** A `review_only: true` event stays without `tool.cwd`.
- **`session.cwd`.** Unchanged everywhere.
- **`session.root`.** It stays out (step 3; the owner's 2026-12-13 decision).
  The host's directory, and `workspace_cwd` taken from it, follow the turn.
- **Tooling.** The rule is procedural. `decode.test.ts` holds the rated
  range to its traces:
  - the range must be a union of singletons;
  - each build must have a captured fixture directory whose README names it
    as captured;
  - each build must have a captured profile record of that directory;
  - each build must have a source-read profile note at its tag.

  The test cannot check that a re-read was full. Review does.

**First use: 0.177.4. It does not qualify; the rating is withheld.**

- **(b)** The four drives ran on Windows on 2026-12-14 and match 0.175.0's
  observations (README, "2026-12-14: the same four runs on 0.177.4"). The
  payloads are promoted to `fixtures/codex/0.177` as captured evidence.
- **(a)** The re-read at `rust-v0.177.4` is recorded in
  `.capture/codex-tool-cwd` (README, "2026-12-14: the full route re-read at
  rust-v0.177.4" and "every producer of the `Bash` hook name"). The routes of
  `exec_command`, its `write_stdin` completion and the intercepted patch reach
  0.175.0's conclusions. Upstream changed three things in them, none on those
  routes' directory or marker:
  - `patch_cwd` is now checked against the filesystem (`checked_patch_cwd`);
  - the deny message no longer quotes the command;
  - the default function-tool helper now builds a PostToolUse payload only
    for a successful result and only when a hook matches. That is payload
    construction: registry dispatch already withheld a failed call's payload
    at 0.175.0.
- **But not every producer of `Bash` passes.** A dynamic tool that a
  `codex app-server` client registers is named through the registry's
  default. It can be called `Bash`, either at top level or as a namespace and
  name that join to `Bash`. Its events carry no environment, no marker and
  the hook host's directory. Their stdin has the same keys as
  `exec_command`'s, so the decoder cannot tell them apart from what the payload
  carries. No capture of such a tool was made.
- **So the range is unchanged:** 0.175.0 alone. 0.177.4 stays unrated, and
  its records stay in the profile beside the rated range.
- **The same path exists at `rust-v0.175.0`.** The existing 0.175.0 rating
  rests on the same gap. Keeping, narrowing or withdrawing it changes what
  Hooknostic promises, so it is left to the owner, and this amendment changes
  nothing about it.

Still not established on 0.177.4: macOS and Linux, a remote executor, a
`review_only` review, an empty `workdir`, an MCP call, a direct `apply_patch`,
and a dynamic tool named `Bash` (source-read only).

## Amendment, 2026-12-15: dynamic `Bash` is out of scope, by a documented assumption

On 2026-12-15 the owner decided to keep the `tool.cwd` rating on Codex. A
dynamic tool named `Bash` is out of scope, under a documented assumption.

**What the rating assumes.** No `codex app-server` client registers a dynamic
tool whose flattened name is `Bash`. That covers a top-level tool named `Bash`,
and a namespace and name that join to it: the flattened name has no separator,
so namespace `Ba` with tool `sh` gives `Bash`.

**Why that is acceptable.**

- `codex exec` and the CLI register no dynamic tools.
- The TUI registers its own tools under its namespace, and none of them
  flattens to `Bash`.
- Hooknostic's own delivery, project and plugin hooks, registers no tool, so it
  never creates one either.

Only a third-party `codex app-server` client that chose such a name could.

**What breaks if the assumption fails.** That tool's `Bash` PreToolUse and
PostToolUse events carry no environment, no marker and the hook host's
directory. The decoder would set `tool.cwd` to that directory, and nothing in
the event would show it.

**The standing rule.** Dynamic-tool producers of `Bash` stay outside the
qualifying routes, under this assumption. Nothing else is loosened:

- every other producer of `Bash` and `apply_patch` must still reach 0.175.0's
  conclusions;
- the rest of the 2026-12-14 amendment stands, with its route list, its capture
  condition, its singleton ranges and its exception scope.

**Where it is stated.**

- Both ratings' rationales, which `hooknostic inspect` prints, and the
  adapter's `tool.cwd` source line.
- `docs/concepts.md` and `docs/writing-hooks-safely.md`, for hook authors.
- `.capture/codex-tool-cwd`, which records the decision.

**0.175.0.** The rating is unchanged. Its rationale now states the assumption.

**0.177.4 qualifies.** The 2026-12-14 re-read found its `exec_command`,
`write_stdin` and intercepted-patch routes reaching 0.175.0's conclusions. Those
are the built-in routes on which the decoder sets `tool.cwd`.

A direct `apply_patch` is a checked built-in route where it does not. It also
builds PreToolUse and PostToolUse payloads (`tools/handlers/apply_patch.rs`
373-377 and 404-419, at both tags). But it has no established per-call
directory (R7), and it carries no `parent_tool_use_id`, so the decoder leaves
`tool.cwd` absent.

The dynamic-tool producer of `Bash` is now covered by the assumption, and the
2026-12-14 capture matches 0.175.0's. So:

- the rated range is the two singletons, 0.175.0 and 0.177.4, and the profile
  beside it is the gaps around them;
- 0.176.x and 0.177.0 to 0.177.3 stay unrated;
- the 0.177.4 capture record made before the build qualified moves to the
  rated profile unchanged.
