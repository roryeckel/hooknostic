# ADR-0045: How a tool event names its working directory

## Status

Proposed, 2026-12-08. Not accepted, and nothing in it is implemented. Builds on
ADR-0007 (the shell view), ADR-0026 (the file view, and the amendment PR #336
proposes), ADR-0027 (optional rated event fields) and ADR-0029 (a declared
source for a per-call fact). Constrained by ADR-0002: a command hook is one
process per invocation and remembers nothing between events.

## Context

Every canonical event carries a required `session.cwd`. A hook that reasons
about paths needs two different directories from it:

- **the base**: the directory the call runs in, which its relative paths
  resolve against;
- **the boundary**: the directory the session works in, which a path guard
  compares a resolved path against.

`docs/concepts.md` called `session.cwd` "the session's working directory". PR
#336 captured Codex reporting something else on tool events
(`.capture/codex-tool-cwd`), and rewords it to "the working directory it
reports". The adapters fill the field from whatever their harness sends, and
what that is varies by harness, by event and by build.

Evidence is marked as **captured** (a payload or a marker file this repository
recorded), **doc-derived** (vendor documentation), **source-read** (upstream
source or tests, not driven), **inferred**, or **not established**.

| Harness and builds | What the payload states | `session.cwd` today | `tool.shell.cwd` today |
| --- | --- | --- | --- |
| Claude Code 2.x | `cwd` on every event. It "follows Claude": the worktree root after Claude enters a worktree, and the new directory after a `cd` (doc-derived, `code.claude.com/docs/en/hooks`, fetched 2026-12-08; not captured here). The session's starting directory is stated only in the hook's environment, `CLAUDE_PROJECT_DIR` (doc-derived). | the payload's `cwd`: Claude's current directory, which a `cd` moves (doc-derived) | absent: `Bash` and `PowerShell` take no directory (captured) |
| Codex 0.148.0 to 0.165.0 | `cwd`, the session's directory, on every event, including a tool call with a `workdir`. `tool_input` drops `workdir` (captured on 0.148.0 and 0.165.0). | the session's directory | absent: `Bash` is `{command}` (captured) |
| Codex 0.166.0 to 0.174.0 | On `PreToolUse` and `PostToolUse`, `cwd` is the call's working directory; on other events, the session's (captured on 0.166.0 and 0.174.0). `PermissionRequest` reports the call's on 0.174.0 (captured) and was not driven on 0.166.0 to 0.173.0. No key on a tool event states the session's directory (captured). Without a `workdir` the call runs in the turn's directory (source-read). | the call's directory on tool events, the session's elsewhere | absent |
| Codex 0.175.0 | As 0.174.0. An `apply_patch` Codex intercepts from a shell heredoc also carries `workspace_cwd`, the session's directory, and `parent_tool_use_id`. Its relative paths resolve against `cwd`, not `workspace_cwd` (captured). | as 0.174.0 | absent |
| GitHub Copilot CLI 1.x | `cwd` on every event, the session's directory in every capture (captured). Shell tools take no directory (captured). Whether `cwd` follows a `cd` is not established. `GITHUB_WORKSPACE` moves where a stdio MCP server without a `cwd` starts (captured); its effect on the hook's `cwd` is not established. | the payload's `cwd` | absent |
| OpenCode 1.x | No directory in the callback. The shim adds the plugin input's `directory`, fixed for the plugin instance (captured; fixture values reconstructed and checked identical). `bash` has no captured directory key. | the plugin's `directory` | absent |
| OpenCode 2.x | The event's `location.directory`, else the plugin's `directory` (decoder; captured fixtures). `shell` takes `workdir`, and a call with one ran there (captured on 2.0.17). Where a call without `workdir` runs is not established. | the session's location | `workdir` when present |
| Pi 0.84 and 1.x | `ctx.cwd` from the extension context (captured). `bash` takes no directory (captured). That each call runs in `ctx.cwd` is inferred. | `ctx.cwd` | absent |

So `session.cwd` is already three things. It is the session's fixed
directory on OpenCode, Pi, Copilot as captured, and Codex before 0.166.0. On
Claude Code it is a current directory that a `cd` moves (doc-derived). On
Codex 0.166.0 and later it is the call's directory, on tool events only.
ADR-0026 decision 3 says a Codex patch's relative paths are "relative to the
session's working directory". PR #336 amends that to "the `cwd` the payload
reports". It is right about Codex, because a patch lands under `cwd`. But that
leaves the base and the boundary in one field.

### Why it matters: path guards

A guard that denies edits outside the project resolves each target and
compares it with a root. If it takes both from `session.cwd`:

- On Codex 0.166.0 and later, the model's `workdir` moves `session.cwd` on the
  very call being guarded (captured for a subdirectory). Whether a `workdir`
  outside the project is accepted, and so whether a guard can be steered
  outside it, is not established.
- On Claude Code, a `cd` earlier in the session moves it (doc-derived).
- On OpenCode 2.x, a shell call's relative paths resolve against `workdir`,
  not against `session.cwd`, so a guard resolving against `session.cwd` reads
  the wrong file (captured that the call runs in `workdir`; inferred for the
  paths).

The hook is told none of this: nothing rates `session.cwd`, so the difference
is silent. ADR-0027 was written to prevent exactly that.

## Options

### (a) `session.cwd` is "the directory the harness reports for this event"

Documentation only, as PR #336's `docs/concepts.md` wording already reads.
ADR-0026's base stays "the `cwd` the payload reports".

- **Values:** unchanged on every harness, event and build.
- **For authors:** nothing breaks. But nothing distinguishes base from
  boundary, the field's meaning differs per harness and per build, and a
  guard has no signal to fail closed on.
- **Cost:** none.

### (b) `session.cwd` is the session's directory wherever the harness states it, beside a new tool-scoped `tool.cwd`

`tool.cwd` would be optional and rated (ADR-0027 ids `tool.before.tool.cwd`,
`tool.after.tool.cwd`, `tool.error.tool.cwd`, `permission.request.tool.cwd`).
It names the directory the call runs in, the base for its relative paths. It
is absent where that cannot be known. Worked through per harness:

| Harness and builds | `session.cwd` under (b) | `tool.cwd` under (b) |
| --- | --- | --- |
| Claude Code | `CLAUDE_PROJECT_DIR`, read by the shim from its environment. That **changes the value** after a `cd` or a worktree, and needs a capture first. Otherwise the payload's `cwd`, which is not the session's after a `cd`. | the payload's `cwd`, once a capture shows a call runs there (inferred today) |
| Codex 0.148.0 to 0.165.0 | `cwd` (unchanged) | absent: the call's `workdir` is dropped, and `cwd` names the session |
| Codex 0.166.0 to 0.174.0, tool events | **no stated value.** The field is required, so it must hold something. Only the reported `cwd` (the call's directory) is available. A remembered value is impossible in a per-invocation process. Reading the rollout file at `transcript_path` would mean parsing a private format that is not established. Making the field optional would break every hook's type. So (b) keeps the call's directory here, and its promise fails silently on exactly the events that motivated it. | `cwd` (captured) |
| Codex 0.175.0, intercepted `apply_patch` | `workspace_cwd`, a **value change** from `sub/` to the project | `cwd` (captured) |
| Copilot, OpenCode 1.x and 2.x, Pi | unchanged | OpenCode 2.x: `workdir` when present (captured). Elsewhere absent until a capture shows where a call runs. |

- **For authors:** a hook that resolved a 0.175.0 intercepted patch's paths
  against `session.cwd`, as ADR-0026 and PR #336 tell it to, starts resolving
  them against the wrong directory. So does a Claude Code hook that reads
  `session.cwd` as the current directory. Nothing in the type says which
  meaning a value has.
- **Cost:** a new field, plus behaviour changes in a required one.

### (c) Keep `session.cwd` as reported, and add two optional rated fields

This is (b) as the PR #336 review framed it: preserve the required
`session.cwd` for compatibility, and expose a separately named optional
directory until a migration can give `session.cwd` strict session semantics.

- `session.cwd`: unchanged everywhere, with (a)'s definition.
- `tool.cwd`: as in (b).
- A strict session directory (named `session.root` here; the name is open):
  optional and rated (`<event>.session.root`). It is the directory the session
  works in, **as the harness states it**, and absent where it does not.

| Harness and builds | `session.root` under (c) | `tool.cwd` under (c) |
| --- | --- | --- |
| Claude Code | `CLAUDE_PROJECT_DIR` once captured; absent before that | as in (b) |
| Codex 0.148.0 to 0.165.0 | `cwd` on every event (captured) | absent |
| Codex 0.166.0 to 0.174.0 | `cwd` on events other than tool events; **absent on tool events** | `cwd` on tool events (captured) |
| Codex 0.175.0 | as 0.174.0, plus `workspace_cwd` on an intercepted `apply_patch` | `cwd` on tool events |
| Copilot | `cwd` once a capture shows a `cd` does not move it | absent until captured |
| OpenCode 1.x | the plugin's `directory` (captured) | absent until captured |
| OpenCode 2.x | the session's location (captured) | `workdir` when present (captured) |
| Pi | `ctx.cwd` once a capture shows it is the session's | absent until captured |

Codex's ratings differ by build and event, so its profile would split at
0.166.0 and 0.175.0. `session.root` on a 0.175.0 tool event is present only on
an intercepted patch, so it rates `approximate` there, with that rationale.

- **For authors:** nothing changes until a hook opts in. A guard that
  declares `fields: ["tool.cwd", "session.root"]` gets HN108 wherever either
  is absent or approximate. It can then fail closed on an absent value instead
  of trusting a moved one. ADR-0027's acceptance by id and dispatch refusal
  apply unchanged, because both fields are optional.
- **Cost:** three directory fields during the transition, a Codex profile
  split, and captures before most `exact` ratings.

### What any new field must also decide

- **Rewrites.** ADR-0007 decision 6 re-derives the views after every input
  rewrite. A `tool.cwd` taken from the input (OpenCode 2.x `workdir`) is
  re-derived with it. One taken from the envelope (Codex) describes the call,
  not the input, so it is kept, as ADR-0029 decision 7 keeps a dialect.
  (Inferred for Codex: its `tool_input` carries no `workdir` for a rewrite to
  change.) As with ADR-0029, each adapter would declare the source: `input`,
  `envelope` or `none`.
- **`tool.shell.cwd`.** It stays what ADR-0007 made it, the value of the
  shell tool's own input key. `tool.cwd` is not a shell-view field, because a
  file tool needs a base too, and the shell view is re-derived from input
  alone (PR #336's reason for not filling `tool.shell.cwd` from Codex's
  envelope).
- **ADR-0026's base.** Under (b) and (c), decision 3's base becomes
  `tool.cwd`. A relative path on a call without one has no established base,
  and a guard treats it as unresolved. Codex's intercepted patch is then
  correct by construction. A direct `apply_patch` has no `workdir`
  (the freeform tool takes none), so its base is presumably the turn's
  directory. That is inferred: PR #336 did not drive it. The OpenCode patch tools and
  OpenCode 2.x's relative `path` arguments have no established base and stay
  absent until captured. Under (a), PR #336's reading stands.

## Recommendation (proposed)

Adopt **(c)**, in steps.

1. Now: record (a)'s definition of `session.cwd` in the SDK's documentation.
   No value changes on any harness.
2. Add `tool.cwd`, rated `exact` where captured: Codex 0.166.0 and later on
   tool events, and OpenCode 2.x when `workdir` is present. Absent elsewhere.
   Amend ADR-0026 decision 3 to name it as the base.
3. Add the strict session directory, harness by harness as captures establish
   it. Codex and OpenCode first, where captures exist.
4. Teach path guards in the docs: resolve against `tool.cwd` and compare with
   the strict session directory, declare both in `fields`, fail closed when
   either is absent, and never use `session.cwd` as a boundary.
5. Leave a stricter `session.cwd` to a later `schemaVersion`. It cannot be the
   session's directory and required at once on Codex 0.166.0 and later tool
   events.

(b) is not recommended. It changes a required field's value on some harnesses
and builds, and still cannot keep its promise on the Codex builds that
motivated it.

## Open decisions

- (a), (b) or (c); and, under (c), whether step 3 is worth a second new field
  or should wait for a `schemaVersion` change.
- Field names: `tool.cwd` or `tool.workingDirectory`; `session.root`,
  `session.directory` or `session.workspace`.
- Whether a shim may read a harness-stated value from its environment
  (`CLAUDE_PROJECT_DIR`) rather than from the payload.
- Whether `parent_tool_use_id` (Codex 0.175.0) earns a correlation field. It
  is out of scope here and stays in `raw`.
- Captures needed before ratings: Claude Code's `cwd` after a `cd` and in a
  worktree, and that a Bash call runs there; whether Copilot's and Pi's
  directory follows a `cd`, and where their calls run; where an OpenCode 2.x
  call without `workdir` runs, and the base of OpenCode's patch tools;
  `PermissionRequest` on Codex 0.166.0 to 0.173.0; and a `workdir` outside the
  project on Codex.

## Consequences

- Under (a): nothing changes, and the difference stays silent.
- Under (c): base and boundary each have a name. Absence is the documented
  "not known" signal (AGENTS.md: normalization is additive), and HN108 makes
  it visible at build. `session.cwd` keeps working for every hook that reads
  it today, with its per-harness meaning documented rather than implied.
- Either way, PR #336's fixtures stay valid. They pin what Codex sends, and
  the decoder's `session.cwd` does not change.
