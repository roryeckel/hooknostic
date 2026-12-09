# ADR-0045: How a tool event names its working directory

## Status

Proposed, 2026-12-08; revised 2026-12-09 after review. Not accepted, and
nothing in it is implemented. Builds on ADR-0007 (the shell view), ADR-0023
(dispatching portable events), ADR-0026 (the file view, and the amendment PR
#336 proposes), ADR-0027 (optional rated event fields), ADR-0029 and ADR-0032
(a value the harness states outside the tool call). Constrained by ADR-0002: a
command hook is one process per invocation and remembers nothing between
events. Hooknostic is not a sandbox or a security boundary (`CONTRIBUTING.md`,
"What Hooknostic is not"). This record is about which facts an event carries,
not about making a path guard safe.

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
| PreToolUse, PostToolUse for `Bash` (`exec_command`) with a `workdir`, local | the call's `workdir` | captured 0.166.0, 0.174.0, 0.175.0; the marker landed there (live-probe) |
| the same without a `workdir` | the turn's directory, which is where the call runs | source-read |
| the same on a remote executor | the hook host's directory, not the call's. The shell payload does not mark the call as remote. | source-read: `exec_command.rs` `pre_tool_use_cwd` returns `None` when remote |
| PreToolUse, PostToolUse for any other tool (MCP calls, a direct `apply_patch`) | the hook host's directory. The default `pre_tool_use_cwd` supplies none. | source-read (`tools/registry.rs`); not driven |
| PermissionRequest for a local shell command (also `write_stdin` and network access) | the action's directory | source-read from 0.166.0 (`tools/approvals.rs`, `events/permission_request.rs`); first driven on 0.174.0 and 0.175.0 (captured) |
| PermissionRequest for `apply_patch`, an MCP call or `request_permissions` | the hook host's directory: these carry no tool directory | source-read |
| an intercepted `apply_patch`, 0.175.0: `Bash` PreToolUse, then `apply_patch` PreToolUse and PostToolUse | the call's `workdir` on all three. The patch's relative paths landed under it (live-probe). | captured |
| the same, 0.174.0 | `Bash` PreToolUse only, carrying the heredoc; no PostToolUse | captured |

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
  working directory. Whether a turn's directory can change within a session is
  not established.
- **Not established:** macOS and Linux, MCP calls, a direct `apply_patch`, a
  remote executor, and a `review_only` review.

### GitHub Copilot CLI 1.x

- **Payload:** `cwd` on every event, required by the decoder
  (`packages/adapter-copilot/src/decode.ts`). The captured values are each
  session's directory (`fixtures/copilot/1.0`).
- **Not established:** whether `cwd` follows a `cd`, and where a call runs.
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
  `{ commandKey: "command" }`). So `tool.shell.cwd` is absent.

### OpenCode 2.x

- **Payload:** `session.cwd` is the event's `location.directory`, else the
  plugin's `directory` (`packages/adapter-opencode/src/v2/decode.ts`).
- **`shell` with a `workdir`:** `tool.shell.cwd` is the `workdir`
  (`fixtures/opencode/2.0/tool-shell-workdir-before`, captured). The command's
  output confirmed it ran there (live-probe, 2.0.17).
- **`shell` without a `workdir`:** the `observe` drive's relative marker
  landed in the project, the session's location, in that setup (live-probe,
  2.0.17).
- **File tools:** `tool-write-after` and `tool-patch-after` report absolute
  `target`s under the project for relative inputs (`probe.txt`, `added.txt`;
  captured).
- **Where the candidates differ:** in those setups, the location, the plugin
  `directory` and the project were one directory. In nested checkouts they are
  not: a plugin instance received another location's session events
  (`.capture/opencode-v2`, "Nested checkouts"). Which directory a call without
  `workdir`, or a relative file target, uses there needs a probe.

### Pi 0.84 and 1.x

- **Payload:** `session.cwd` is the extension context's `ctx.cwd`
  (`packages/adapter-pi/src/decode.ts`). The captured values are in
  `fixtures/pi/0.84` and `fixtures/pi/1.3`.
- **Shell tools:** `bash` and `powershell` take no directory key (captured).
- **Not established:** that each call runs in `ctx.cwd` (inferred), and
  whether `ctx.cwd` moves.

So `session.cwd` is already several things:

- the session's directory, as captured, on OpenCode, Pi, Copilot and Codex
  before 0.166.0;
- on Claude Code, a current directory that a `cd` or a worktree moves
  (doc-derived);
- on Codex from 0.166.0, the call's directory, but only for local shell calls
  and their approvals. On other tool events it is the host's directory.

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
  calls other than local shell calls. Taking a policy root from it is wrong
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
    (source-read). It is a candidate, but not captured, and it is the session's
    only if a turn's directory never changes (not established).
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
  established that.
- **A session field** (`session.root` here; the name is open), session
  metadata only. It promises: a directory the harness states as where the
  session started, which a `cd`, a `workdir` or entering a worktree does not
  move. It is not the active workspace, and not a policy root.

| Harness, builds, event and tool | `tool.cwd` under (c) | `session.root` under (c) |
| --- | --- | --- |
| Claude Code, tool events | absent until a capture shows calls run in the payload's `cwd` | `CLAUDE_PROJECT_DIR`, once captured, if environment enrichment is accepted |
| Codex before 0.166.0 | absent: `workdir` is dropped | absent until it is established that the turn's directory never changes |
| Codex from 0.166.0, `Bash` Pre/PostToolUse | `cwd` (captured, live-probe); a remote executor reports the host's directory unmarked, so the rating is `approximate` | absent until the hook process's directory is captured |
| Codex from 0.166.0, `Bash` PermissionRequest | `cwd` (source-read from 0.166.0; captured on 0.174.0 and 0.175.0); the same remote caveat | as above |
| Codex from 0.166.0, other tools and other approvals | absent: stdin carries the host's directory, not the call's | as above |
| Codex 0.175.0, intercepted `apply_patch` | `cwd` (captured, live-probe) | `workspace_cwd`, the host's directory (source-read; captured as the project), once the turn's directory is shown not to change |
| Codex, events other than tool events | none (not tool-scoped) | absent, as before 0.166.0 |
| Copilot | absent until a capture shows where a call runs | the payload's `cwd`, once a capture shows a `cd` does not move it |
| OpenCode 1.x | absent: `workdir` never reaches the hook | the plugin input's `directory` (captured at plugin load) |
| OpenCode 2.x `shell` | `workdir` when present (captured, live-probe); absent without one until the nested-checkout probe | `location.directory` (captured) |
| OpenCode 2.x file tools | absent until the nested-checkout probe | as above |
| Pi | absent until captured | `ctx.cwd`, once a capture shows it does not move |

Codex's profile would split at 0.166.0 and 0.175.0.

### What any new field must also decide

- **Partial availability: one rule.** ADR-0027 decision 3 makes every
  registered field optional in the event's type, so a handler already copes
  with absence. ADR-0026 decision 7 leaves per-call availability to feature
  detection.
  - So a rating states the fidelity of the value when the decoder sets it, and
    its rationale says when it is set. Whether one call carries it is
    per-call: `!== undefined`.
  - OpenCode 2.x's `workdir`, present when the model passes one, and Codex's
    `workspace_cwd`, present on an intercepted patch, are the same case and
    are rated the same way. The first version of this record rated them
    differently.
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
  - An envelope-backed base (Codex) survives a rewrite only where the adapter
    has established that a rewrite cannot change where the call runs. For
    Codex, whether rewritten input can carry a `workdir` is not established,
    so the base is removed after a rewrite until it is.
- **Path namespace.** Upstream renders Codex's value in the executing tool's
  path convention (source-read). A remote call's directory is not in the
  hook host's namespace, which is why a remote executor leaves the base unset
  upstream, and why the rating carries that case.
- **`tool.shell.cwd`.** It stays what ADR-0007 made it: the shell tool's own
  input key.
- **ADR-0026's paths stay verbatim.** `tool.file.paths` is unchanged, and
  Hooknostic resolves nothing. Decision 3's base for a relative patch path
  becomes `tool.cwd` where present, with no stated base where absent. Under
  (a), PR #336's reading stands.

## Recommendation (proposed)

Adopt **(c)**, in steps.

1. Now: document `session.cwd` with (a)'s definition, per adapter, in the
   SDK's documentation. No value changes on any harness.
2. Add `tool.cwd` where it is established:
   - Codex from 0.166.0, `Bash` tool events and `Bash` approvals, rated
     `approximate` for the remote case;
   - Codex 0.175.0's intercepted `apply_patch`;
   - OpenCode 2.x `shell` with a `workdir`.

   Absent elsewhere. Amend ADR-0026 decision 3 to name `tool.cwd` as the base.
3. Add `session.root` adapter by adapter, as captures establish its promise.
   OpenCode is nearest: its values are captured and do not follow a `workdir`.
   OpenCode 2.x still needs the nested-checkout probe. Codex's
   `workspace_cwd` and hook process directory wait on a capture showing the
   turn's directory does not change.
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

(b) is not recommended. It changes a required field's values, and its promise
is unproven on the Codex builds that motivated it.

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
  - whether steps 2 and 3 land together;
  - whether `session.cwd` ever takes a strict meaning, and in which
    `schemaVersion`.
- **Captures needed before ratings:**
  - Claude Code's `cwd` after a `cd` and in a worktree, `CLAUDE_PROJECT_DIR`
    beside it, and where a `Bash` call runs;
  - Codex's hook process directory, a remote executor, MCP calls and a direct
    `apply_patch`, and a `workdir` outside the project;
  - Copilot's and Pi's directory after a `cd`, and where their calls run;
  - OpenCode 2.x in nested checkouts.

Codex 0.175.0's `parent_tool_use_id` is out of scope. It stays in `raw`.

## Consequences

- Under (a): nothing changes, and a base, session metadata and a policy root
  stay folded into one field.
- Under (c):
  - The base and the session metadata each get a name, and a policy root
    stays the hook's own choice.
  - Absence is the documented "not established" signal (AGENTS.md:
    normalization is additive). HN108 reports targets that never produce a
    declared field, or produce it below the minimum.
  - `session.cwd` keeps working for every hook that reads it today.
  - When implemented, the canonical fixtures gain the new fields wherever the
    decoders set them, and ADR-0027's contract requires a fixture for each
    rated field.
- Either way, PR #336's fixtures stay valid. They pin what Codex sends, and
  the decoder's `session.cwd` does not change.
