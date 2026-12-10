# Decision 0048 — A `nativeName` selection covers its harness's captured aliases

**Status:** Proposed — 2026-12-09. Not accepted, and nothing in it is implemented.
**Builds on:** ADR-0003 (one dispatcher per native event), ADR-0007 (the shell shape
table that lowers `updateShell`), ADR-0008 (version facts live in validation records),
ADR-0022 (nothing short of exact is silent), ADR-0023 (`hooknostic dispatch` runs what a
built shim runs), ADR-0029 (a dialect only from evidence), and PR #346, which classifies
Claude Code's `Monitor` as a shell tool and adds the stopgap this record would retire.
**Would retire:** PR #346's build-time refusal of a Bash-only guard beside a hook that
admits Monitor (`assertBashGuardsSeeMonitor`, reported as HN301), and only for the
targets and events where the alias replaces its protection (decision 7). PR #346's
HN401 rule against switching a Monitor call's source stays as it is, independent of
aliasing (decision 6).
**Process:** `CONTRIBUTING.md` asks for an issue before a change to the portable
vocabulary. The maintainer directed this record, and on 2026-12-09 waived the
issue-first rule for work they direct. Its pull request takes the issue's place and
carries the discussion of evidence and scope that the issue would hold.

**In short:** on Claude Code, a hook matched `Bash` also receives Monitor commands, in
one of two forms chosen by the event's one native matcher: a Bash-named copy when the
matcher leaves Monitor out, and Monitor's own input when it admits Monitor or there is
no matcher. Hooknostic's exact `nativeName: "Bash"` matches the first and not the
second, so what a Bash guard sees depends on which other hooks share its event. This
record proposes that each adapter declare, from captured evidence, the tools a
native-name selection also covers on each event (*aliases*), and that the generated
matcher and dispatch both apply them. Where Claude's alias applies, the matcher on
PreToolUse and PermissionRequest names Monitor or is absent. Those are the forms
captured delivering Monitor's own input (Windows, 2.1.337), so a `nativeName: "Bash"`
hook gets that input whatever its neighbours select. Its deny held in the forms where
one was tested. On PreToolUse its rewrite applies only as reliably as any Claude
rewrite, which PR #346 rates `approximate`. The recommendation is to make this the
default, with no new syntax, for targets whose whole version range the alias covers.
PR #346's HN301 refusal would retire only there, and only after playback at the
alias's lower bound shows delivery and deny under every generated matcher form. No other harness gets an alias now. Codex and Copilot have
candidates that still need a capture, and OpenCode and pi have no native matcher for a
selection to mirror.

## Context

### What a `nativeName` selection means today

- `ToolMatch.nativeName` matches "exact native tool name(s)" (`packages/sdk/src/tools.ts`,
  `matchesTool`). The design keeps `nativeName` for "intentional harness-specific
  behavior" (design §6.3); `kind` is the portable selector.
- Two places apply a match:
  - **The generator** narrows the native matcher, so the harness skips the dispatcher
    for tools no hook can match. On a tool event it is the union of every reaching
    hook's selection (`nativeToolSelection`, `packages/core/src/native-matcher.ts`).
    Only Claude Code and Codex emit one, and Codex only for project `PreToolUse` from
    0.153 (`packages/adapter-codex/src/generate.ts`). Copilot, OpenCode and pi hand
    every tool call to the dispatcher.
  - **Dispatch** applies each hook's own match once, on the call as it arrived, before
    any handler runs (`packages/runtime/src/dispatch.ts`). A rewrite never re-selects.
- Claude's configuration format allows several matcher groups per event (`{ EventName:
  [{ matcher?, hooks }] }`, doc-derived, `docs/baseline-2026-08-20.md` §1). Hooknostic
  emits one group per event on purpose: ADR-0003 runs every hook in one dispatcher, in
  declaration order, so the harness never merges their answers. Each Claude event
  therefore has one matcher, shared by all its hooks.
- Where each half runs matters for migration. The generator is the CLI's. The runtime
  is inlined into each shim from the CLI, but `@hooknostic/sdk` stays external and the
  build aliases it to the project's copy (design §14). So the `matchesTool` that
  dispatch calls is the project's SDK. A project whose SDK and CLI differ gets HN110,
  a warning.

### What Claude Code does with a Monitor command

Captured on 2.1.337 on Windows over the loopback model, in PR #346
(`.capture/claude-hook-surface`, live-probe for behaviour; payloads promoted to
`fixtures/claude/2.1/pre-tool-monitor` and `pre-tool-monitor-ws`). Every run was
headless (`-p`). The PreToolUse cases ran under `--dangerously-skip-permissions`
(bypass mode), and the PermissionRequest cases under `--permission-mode manual`. Most
cases configured one matcher group on the event under test. The observation cases put
groups side by side, and each group received its own form in the same run:

| Matcher group on PreToolUse | What it receives for one Monitor command | Deny | Rewrite (bare `updatedInput`) |
| --- | --- | --- | --- |
| `Bash`, or `Bash\|PowerShell`, alone | a copy named `Bash`, `{command, description}`, with the Monitor call's `tool_use_id` | held | **ignored**: the original ran |
| `Bash\|Monitor\|PowerShell`, or none, alone | Monitor's own input, `{description, timeout_ms, command}` | held | ran |
| `Bash\|Monitor`, observed only beside a separate `Bash` group, which received the copy in that run | Monitor's own input | not tested | not tested |

- **PermissionRequest** (manual mode):
  - A `Bash|PowerShell` group received the Bash-named copy. Alone, its deny held.
    Beside a matcherless group, its `allow` was ignored.
  - A `Bash|Monitor|PowerShell` group alone received Monitor itself, and its deny
    held.
  - A matcherless group, observed only beside a `Bash|PowerShell` group, received
    Monitor's own input. No deny from it was tested.
- **PostToolUse** sends a Bash matcher nothing for Monitor. Under a matcher admitting
  it, it sends Monitor with `tool_response: {taskId, timeoutMs, persistent}`: the
  watch's registration, not the command's output.
- **A WebSocket watch** (`ws`, no `command`) reached hooks with no matcher or one
  naming Monitor. It did not reach a hook matched `Bash|PowerShell`.
- **Monitor's live schema** (`observations-2.1.337.json`, `discovery.inputSchema`):
  `description` and `timeout_ms` are required, `command` and `ws` exclude each other,
  and `additionalProperties` is false.
- A plain Bash call under `Bash|Monitor|PowerShell` was rewritten as before.
- **Doc-derived only:** the CHANGELOG adds Monitor in 2.1.310 and runs Bash-matcher
  hooks for Monitor from 2.1.314, and the hooks reference has a "Match Monitor
  commands" section. With the playback lane's traffic settings, 2.1.238 did not
  advertise Monitor. No build between the two was probed.

### Why an exact name then depends on its neighbours

PR #346 classifies a Monitor call with a `command` as `shell` and a WebSocket watch as
`other`, so the matcher generated for `kind: "shell"` becomes `Bash|Monitor|PowerShell`.
Then:

- **A `nativeName: "Bash"` hook alone on its event** keeps the matcher `Bash`. It gets
  the copy, its exact name matches, and its deny holds. Its rewrite is reported to it
  as applied and silently does not happen. Its shell view carries `dialect: "posix"`
  from Bash's shape entry, although no capture has established which interpreter runs
  a Monitor command; ADR-0029 decision 1 allows a dialect only from evidence.
- **Add a `kind: "shell"` hook, a hook naming Monitor, or a hook with no tool match** to
  the same event, and the matcher admits Monitor. Claude then sends Monitor's own
  input, the exact name `Bash` no longer matches it, and the guard's deny stops
  applying to Monitor commands. Nothing in the build or the event says so.
- **PR #346 refuses that combination at build time** (HN301) when the Bash-only hook
  can block, or can fail under `onHookError: "block"`. The message names two fixes:
  select `kind: "shell"`, or add `"Monitor"`. Observers and rewriters are not refused.
  The rewrite gap stays, stated in `tool.before.input.replace`'s rationale and
  reported as HN101 information.

The defect is not Monitor itself. A `nativeName` selection's coverage depends on its
neighbours' selections, because the harness changes what it sends with the matcher's
text.

### Tool-name families on the other harnesses

Evidence is marked **captured** (a payload recorded from a live harness),
**live-probe** (behaviour observed by effect), **doc-derived** (vendor documentation),
**source-read** (upstream source at a named tag, not driven; the capture records call
it source-derived) or **not established**. The "Matcher-dependent" column asks whether
the payload a hook receives changes with the native matcher. That is what strands a
selection.

| Harness | Family | Evidence | Matcher-dependent? | Alias now? |
| --- | --- | --- | --- | --- |
| Claude Code 2.x | A Monitor command reaches `Bash` matchers | captured and live-probe on 2.1.337 (above) | **yes**: a copy, or Monitor itself | **yes**: `Bash` covers `Monitor` shell calls on `tool.before` and `permission.request` |
| Codex | On the surfaces probed, the router's `exec_command` reached the hook as `Bash` with `{command}` | captured: PreToolUse on 0.151.0, Windows (`.capture/codex-tools`); a Code Mode nested call's PreToolUse and PostToolUse on 0.156.1, Windows (`.capture/codex-code-mode`, fixtures `pre-tool-code-mode` and `post-tool-code-mode`), with source-read `HookToolName::bash()` at `rust-v0.156.1`. Live-probe on 0.153.2, Windows and Linux, PreToolUse from a project `.codex/hooks.json` only (`.capture/codex-hook-matcher`): a matcher `exec_command` dispatched nothing, and every matcher that dispatched received `Bash` | no, on project PreToolUse: Codex renamed the call before the matcher there. The 0.153.2 matcher probe did not cover PostToolUse, PermissionRequest, plugin-delivered hooks or macOS. In the 0.156.1 Code Mode capture, a nested call's PostToolUse reached both a group with no matcher and the generated matcher's group as `Bash` | no: one name already |
| Codex | The matcher names `Edit` and `Write` cover `apply_patch`, and `Agent` covers `spawn_agent`. By the source read, none is ever a payload's `tool_name` | doc-derived: `docs/baseline-2026-08-20.md` §2, "Tool coverage caveats". Source-read: codex-rs `hook_names.rs`, as cited in `packages/adapter-codex/src/toolmap.ts`, at a tag this repository does not record. Captured: `apply_patch` reached PreToolUse under its own name on 0.156.1 (`.capture/file-tools`) | not established: the matcher probe drove a shell call only | **candidate**: `Edit` and `Write` cover `apply_patch`, `Agent` covers `spawn_agent` |
| Codex | `write_stdin` feeds a running session without a new PreToolUse | doc-derived (baseline §2) | no new PreToolUse fires. By ADR-0045's source read at `rust-v0.175.0`, a poll that sees the original command finish emits that command's `Bash` PostToolUse | no: nothing to alias |
| Copilot CLI 1.x | PascalCase payloads report Claude names. Captured: the runtime `powershell` arrives as `Bash`, and `view`, `create`, `edit` as `Read`, `Write`, `Edit`. Doc-derived only: that the runtime `bash` on Linux or macOS also arrives as `Bash` | captured on 1.0.101, Windows (`.capture/copilot/README.md`; fixtures `tool-before-pascal*`, all Windows). The `bash` mapping rests on the hooks reference's "Tool names for hook matching", as cited in `packages/adapter-copilot/src/toolmap.ts`; the Linux capture recorded a camelCase payload only (`tool-before-bash`) | no, for Hooknostic: it generates camelCase entries with no matcher, whose payloads carry runtime names | **candidate**: `Bash` covers `powershell`, and `bash` once captured, if a camelCase matcher `Bash` is shown selecting them |
| Copilot CLI 1.x | The tool set follows the model id and the wire API. Under `gpt-5.4` and `gpt-5.3-codex` on the Responses wire, a freeform `apply_patch` is the only file-editing tool, and on the completions wire those ids and `gpt-5-codex` get none. Those ids get `rg` instead of `grep`. `gpt-5-mini` keeps `create`, `edit` and `grep`, as did every other id probed. The PascalCase names are `Edit` for `apply_patch` and `Grep` for `rg`. `permissionRequest` reports every file write as `edit` with `{file_path, diff}`, a create included | captured on 1.0.123, in open PR #351 (its `.capture/copilot/README.md`, "Tool sets per model id" and "Tool payloads"; fixtures `tool-before-apply-patch`, `tool-before-rg`, `tool-before-pascal-apply-patch`, `tool-before-pascal-rg`, `permission-request-create`, `permission-request-apply-patch`) | no | no: these are substitutions with their own names and inputs, which `kind` covers once open PR #351 lands (on this tree `apply_patch` and `rg` classify as `other`), and a renamed `edit` cannot be told from a real one |
| OpenCode 1.x | `apply_patch` replaces `edit` and `write` for GPT-like model ids | captured on 1.18.31 (`.capture/file-tools`) | no native matcher | no |
| OpenCode 2.x | `patch` replaces `edit` and `write` for GPT-like ids. A model's call to `bash` reaches hooks repaired to the built-in `shell` from 2.2.5, and was refused unrun before | `patch` captured on 2.0.17 (`.capture/file-tools`). The repair is captured in open PR #337 (fixtures `tool-bash-before`, `tool-bash-repaired-after`) | no native matcher, and the harness renames before the hook | no |
| OpenCode 2.x and pi | Code Mode: an outer call whose script makes nested calls, each reaching the tool hooks under its own name | captured (`fixtures/opencode/2.0` `tool-execute-before`, `tool-mcp-inner-before`; `.capture/pi-mcp`) | no | no: a wrapper, not an alias |
| pi | `bash` and `powershell` are separate tools | captured (`fixtures/pi/{0.84,1.3}/tool-call-{bash,powershell}`) | no native matcher | no |

Two patterns stand out:

- **A rename before the hook** (Codex's `exec_command`, OpenCode 2.x's `bash`,
  Copilot's PascalCase names) needs nothing: on the surfaces probed, the hook saw one
  name, and on Codex's project PreToolUse the matcher did not change it.
- **A selector name that covers another tool** (Claude's `Bash`, Codex's `Edit`) is what
  an alias describes. Only Claude's is captured, and only Claude's changes what a hook
  receives with the matcher.

Agent Plugins 1.1, as proposed ADR-0042 (PR #332) summarizes it, has no matcher, and
forbids deciding a `tool_profile` "based only on a client-native tool name". That
agrees with this record's premise: `kind` is the portable selector, and `nativeName` is
harness vocabulary.

## Options

### (A) Keep exact matching and PR #346's refusal

- Matching does not change. A stranded combination fails the build (HN301).
- An explicit selection already works: `match: { kind: "shell", nativeName: ["Bash",
  "Monitor"] }`. It matches the copy and Monitor's own input alike, so HN301 never
  refuses it. It excludes PowerShell by name and a WebSocket watch by kind. Its
  generated matcher names Monitor, so Claude sends Monitor's own input. Delivery was
  observed under `Bash|Monitor` beside a separate `Bash` group; a deny under that
  exact text was not tested. Its cost is that the author must know Monitor exists and
  write it.
- Claude still silently ignores a Bash-only hook's rewrite of a Monitor command
  (reported as HN101 information), and the copy still carries `posix`.
- To fix a failed build, an author has to learn Claude's routing. The refusal is only
  as good as the adapter's hand model of one routing behaviour (`MONITOR_COPY_GATES`).

### (B) Adapter-declared aliases, applied by default

- Each adapter declares its aliases as data: the name a hook selects, the native tool
  it also covers, the condition the covered call must meet, the canonical events where
  the harness routes it, and the evidence.
- The generator adds every alias of a selected name to the native matcher on those
  events. Dispatch matches a hook when the call's own name, or a name it is an alias
  for, satisfies the hook's match.
- On Claude, wherever the alias applies (decision 2), the dispatcher's matcher on
  PreToolUse and PermissionRequest names Monitor beside Bash. A sibling that selects
  every tool can remove the matcher altogether. On Windows on 2.1.337, the capture
  tested these forms:
  - **PreToolUse:**
    - `Bash|Monitor|PowerShell`, and no matcher, each as the only group, delivered
      Monitor's own input. A deny held and a rewrite ran.
    - `Bash|Monitor`, the form a lone Bash hook would get, delivered Monitor's own
      input in one observation run, beside a separate `Bash` group that received the
      copy. No deny or rewrite was tested under it.
  - **PermissionRequest:**
    - `Bash|Monitor|PowerShell` as the only group delivered Monitor's own input, and a
      deny held.
    - No matcher delivered Monitor's own input beside a `Bash|PowerShell` group. No
      deny was tested under it.

  No other form the generator can emit was tested, such as an anchored regex once a
  hook selects MCP tools. Within that evidence, the hook receives Monitor's own input
  whatever its neighbours select.
- Where tested, a deny held on both events, and a rewrite ran on PreToolUse in bypass
  mode. In other modes a rewrite is only as reliable as any Claude rewrite,
  which PR #346 rates `approximate`, because auto mode can refuse a rewritten call.
  PermissionRequest has no rewrite capability, so only a deny is at stake there.
- Existing `nativeName: "Bash"` hooks change what they see for a Monitor command:
  `nativeName: "Monitor"` instead of `"Bash"`, Monitor's input, and no dialect.

### (C) The same aliases, opt-in per hook

- A new `ToolMatch` key, such as `match: { nativeName: "Bash", aliases: true }` or a
  `nativeFamily` key. Without it a selection stays exact.
- Nothing changes for an existing hook. But an unannotated Bash-only hook keeps the
  neighbour-dependent behaviour, so HN301 must stay for it, and so does the ignored
  rewrite. The SDK's strict `toolMatchSchema` must gain the key.
- Opting one hook in widens the event's shared matcher to name Monitor. An unchanged
  sibling that selects `nativeName: "Bash"` without opting in is then stranded, and
  HN301 refuses the build. Editing one hook can fail a build over another hook the
  author did not touch.

### (D) Split each event into several matcher groups

- Give Bash-only hooks their own `Bash` group and the other hooks another.
- Claude would then run two dispatchers for one Monitor command, one with the copy and
  one with Monitor's own input, and merge their answers itself. ADR-0003 exists to
  prevent exactly that: declaration order, later hooks seeing a rewrite, and the first
  terminal effect would no longer span all hooks. How Claude merges a deny from one
  group with an `updatedInput` from another is not captured, and the copy's rewrite
  would still be ignored. Rejected.

### (E) Show Bash-selected hooks a Bash-named view of a Monitor command

- Dispatch would rename the call for hooks that selected Bash, imitating Claude's
  copy.
- That hands a hook a shape the harness did not send, which `AGENTS.md` forbids, and a
  rewrite would need translating back. Rejected.

### (F) Steer authors to `kind`, and stop there

- Documentation, or a lint, that discourages `nativeName` for shell tools.
- `kind: "shell"` is the right selector for "every shell command", and the docs should
  say so whatever is decided. But it also selects PowerShell, and it leaves the meaning
  of an existing `nativeName` selection as it is. It complements a fix; it is not one.

## Decision (proposed)

Adopt (B), with (F)'s documentation.

1. **The principle.** A `nativeName` selection covers what a native matcher naming
   those tools would deliver on that event, as captured. Where that differs from exact
   name equality, the adapter declares the difference as an alias. A harness whose hook
   surface has no native matcher for a selection to mirror (OpenCode 1.x and 2.x, pi)
   declares none, and exact equality is the whole meaning there.
2. **The declaration.** An adapter field, data rather than code, so that `inspect` and
   the generated support page can print it. Each entry gives:
   - the selected name (`Bash`) and the covered native tool (`Monitor`);
   - a condition on the covered call, as the kind its classifier must give it
     (`shell`: a Monitor command, not a WebSocket watch);
   - the canonical events where it holds (`tool.before`, `permission.request`);
   - the harness range where it is established;
   - a rationale and its evidence (`.capture/claude-hook-surface`), with its version
     facts in validation records, as ADR-0008 requires.

   Claude's entry is exactly that. `tool.after` is left out, because a Bash matcher
   gets nothing for Monitor there. `tool.error` is left out because it is not
   captured. A `PowerShell` selection gets no alias until a probe shows what a
   `PowerShell` matcher receives.

   **Ranges.** An alias applies to a target only when the target's whole version range
   lies inside the alias's range. That is the subset test (`rangeWithin`) adapters
   already use to decline a shape not established for every build a target admits, and
   it matches the analysis rule that a broad range gets the least-capable guarantee.
   - **A target whose range spans builds with and without the alias** builds as it does
     today: exact matching, PR #346's HN301 check, and the copy wherever Claude sends
     one. An informational diagnostic says that the alias was not applied and names
     its range.
   - **The lower bound.** Claude's alias starts at the lowest build where playback
     has shown Monitor's own input delivered, and a deny holding, under the generated
     matcher forms (decision 7). No build qualifies yet: the 2.1.337 runs tested no
     deny or rewrite under `Bash|Monitor`, and no deny under a matcherless
     PermissionRequest. 2.1.337 is the first candidate for those drives.
     - It can move no lower than 2.1.314, and only once playback at that build passes.
       The CHANGELOG (doc-derived) puts the Bash-copy routing there, but it
       establishes nothing about delivery or deny under a Monitor-naming matcher.
     - What Claude routes on any earlier build, under any matcher, is unverified.
       Widening the matcher does not establish it (open decision 6).
   - **The recommended range.** Claude's recommended range starts at 2.1, so a target
     that keeps it gets no alias until the alias's range is extended by evidence or
     the target narrows.
3. **Both halves, from one release.** The generator widens the native selection by the
   aliases on each event where they hold, and dispatch applies them when it matches.
   The alias-aware match lives in the runtime, which each shim inlines from the CLI. It
   does not live in the SDK's `matchesTool`, which the build takes from the project:
   under an SDK and CLI skew (HN110), a widened matcher beside exact matching would
   bring back the very loss this record removes. The SDK's `matchesTool` stays exact,
   and its documentation says so. `hooknostic dispatch` applies the target's aliases,
   as a built shim does (ADR-0023).
4. **On by default, with no new syntax.** An alias applies to every `nativeName`
   selection on a target it covers. There, the matcher forms the capture tested
   deliver Monitor's own input, not the copy. So `tool.nativeName` names the tool that
   runs, and a hook that wants real Bash calls only can test it in its handler. On a
   target the alias does not cover, the copy can still arrive named `Bash`, as today.
5. **The hook sees the call as it is.** `tool.nativeName` is `Monitor`, `tool.input` is
   Monitor's input, and `tool.shell` is Monitor's own view: the `command` under
   `commandKey: "command"`, with no dialect. Nothing is renamed or synthesized, and
   `event.raw` is untouched.
6. **Rewrites and source switches.**
   - Hooks are matched once, on the call as it arrived, as today. A rewrite never adds
     or removes an alias match for later hooks.
   - `updateShell` lowers through the covered tool's own shape (`Monitor: {
     commandKey: "command" }`). On PreToolUse it reaches Claude as Monitor's own
     `command`, which ran in the bypass-mode captures. In other modes it faces the
     refusals any Claude rewrite does (`tool.before.input.replace` is `approximate` in
     PR #346). PermissionRequest has no rewrite capability.
   - **PR #346's HN401 rule stays as it is, whether or not an alias applies.** A
     replacement may not change which source a Monitor input carries, in either
     direction: `command` to `ws`, `ws` to `command`, or from either into a malformed
     state (both keys, neither, or not an object).
     - It protects more than alias matches. Dispatch selects a call's hooks by the kind
       it arrived with. A WebSocket watch is `other`, so it reaches hooks that select
       every tool, that select `kind: "other"`, or that name Monitor without requiring
       `kind: "shell"`. It reaches no `kind: "shell"` guard.
     - If one of those hooks switched the watch to a command, the command would reach
       Claude without passing any shell guard, with no Bash alias involved. Whether
       Claude would then execute it is unprobed. HN401 refuses the switch either way.
     - The alias's condition is a separate thing. It decides matching on the arriving
       call, and the HN401 rule keeps a rewrite from leaving the source that matching
       was decided on. Neither depends on the other.
   - A raw `replaceInput` is the hook's own input for Monitor, since the hook was shown
     Monitor's name and keys. Whether it must also fit Monitor's captured schema is
     open decision 3.
7. **HN301's Monitor refusal retires only where the alias replaces it.**
   - `assertBashGuardsSeeMonitor` stays in the generator, computed with the same
     alias-aware match that dispatch uses.
   - On a target the alias covers, on PreToolUse and PermissionRequest, every hook that
     matches the copy also matches Monitor's own input under the alias. The check
     cannot fire there, and the contract suite pins that equivalence.
   - On a target whose range the alias does not cover (decision 2), the check runs as
     PR #346 wrote it and still refuses a stranded guard.
   - The contract suite also checks each declared alias: for a hook selecting the name,
     the generated matcher admits the covered tool on every event the alias names, and
     dispatch matches that tool's fixture there.
   - HN301 retires nowhere until the Claude playback lane drives three things through
     each matcher form the generator can emit for PreToolUse and PermissionRequest:
     Monitor's delivery and a deny on both events, and a rewrite on PreToolUse.
     - The lane runs them at the alias's lower bound as well as at the newest
       validated build. Only then does the bottom of the claimed range rest on what
       HN301's retirement needs, not on the CHANGELOG.
     - A form the capture did not test then has evidence of its own, rather than
       borrowing another form's.
   - HN301 remains the code for every other generation failure.
8. **Never silent.** A build reports an informational HN1xx diagnostic (its number
   assigned at implementation) for each hook and target where an alias widens a
   `nativeName` selection. It names the covered tool and says that the tool arrives
   under its own name. The build report records, additively, the aliases each target
   applied. This follows ADR-0022: a selection that covers more than it names says so.
9. **Other harnesses.** None declares an alias now. Codex's and Copilot's candidates
   join once captured (open decision 5). A harness rename, as on Codex and OpenCode
   2.x, needs no alias.
10. **Versioning and migration.**
    - The event's and the result's `schemaVersion` stay 1. No serialized shape
      changes: `tool.nativeName` is still the native name, and `ToolMatch` is authoring
      configuration, not part of the canonical schema (design §16). The build report
      stays at `schemaVersion: 2`, because its new field is additive. The SDK's
      `toolMatchSchema` does not change under (B).
    - Existing hooks behave differently, so the change ships as a breaking change in
      the release that carries it, with an upgrading note (`docs/releases.md`):
      - On a target the alias covers, Claude hooks that select `nativeName: "Bash"` on
        `tool.before` or `permission.request` receive Monitor commands as
        `nativeName: "Monitor"`, with Monitor's input and no dialect. On `tool.before`
        their rewrites now reach Monitor, subject to the same `approximate` caveats as
        any Claude rewrite.
      - A handler that tests `tool.nativeName === "Bash"`, or skips a call without a
        `posix` dialect, stops acting on Monitor commands. Select `kind: "shell"`, or
        test the dialect and fail closed when it is absent (ADR-0029).
      - Builds that PR #346 refuses with HN301 build again on targets the alias
        covers. A target whose range spans builds without the alias sees no change.
        Narrowing its range, or the explicit selection under (A), gets the coverage
        there.
    - It lands after PR #346, which brings Monitor's classification, shape entry,
      fixtures and the HN401 rule. Committed artifacts change only when rebuilt
      (ADR-0006), and `verify` reports the drift until then. The generator and the
      runtime come from the same build, so the two halves cannot split within one
      artifact.

## Open decisions for the owner

1. **Default or opt-in.** Recommended: the default, (B).
   - (C) changes nothing for existing hooks. But it keeps HN301 and the ignored rewrite
     for every hook that does not opt in, and opting one hook in can trigger HN301 for
     an unchanged sibling. It also adds a `ToolMatch` key.
   - A middle path ships (C) now, with an informational diagnostic recommending the
     opt-in, and flips the default in a later breaking release.
2. **A declared exact form.** Should a hook be able to say "this name only" in its
   match, for example `nativeName: { exact: "Bash" }`? Recommended: not now. The
   handler check in decision 4 covers it. On a target the alias covers, the tested
   matcher forms deliver Monitor itself rather than the copy, so the handler's test of
   the name is honest there. A declared form would let the build report the
   exclusion. It waits until a consumer asks for it in an issue.
3. **A raw replacement on an aliased call.** Pass it through, or refuse it (HN401) when
   it does not fit the covered tool's captured schema? Monitor's schema requires
   `description` and `timeout_ms` and allows no other keys, so a replacement written
   for Bash's keys (`timeout`, `run_in_background`) breaks it. How Claude treats such
   an `updatedInput` is not captured. Recommended: refuse it, because an uncaptured
   harness reaction is declined rather than defaulted, and document `updateShell` as
   the route.
4. **Telling the hook why it matched.** An additive, optional field, such as
   `tool.aliasOf: ["Bash"]` (name open), would let a handler see that a call reached
   it through an alias, without hard-coding `Monitor`. The strict
   `toolInvocationSchema` would need extending, and `schemaVersion` would stay 1.
   Recommended: wait. `tool.nativeName` and `kind` suffice for the one alias that
   exists.
5. **Candidates.** What each needs before it is declared:
   - Codex, `Edit` and `Write` covering `apply_patch`, and `Agent` covering
     `spawn_agent`: a matcher probe like `.capture/codex-hook-matcher`'s, on project
     `PreToolUse` from 0.153, with an `apply_patch` and a `spawn_agent` call. `Write`
     would then cover every patch, edits included, as Codex's own matcher does.
   - Copilot, `Bash` covering `bash` and `powershell`: a camelCase `preToolUse` entry
     with matcher `Bash`, on Linux for `bash` and on Windows for `powershell`.
6. **The alias's range on Claude.** The lower bound is the lowest build where playback
   has shown Monitor's own input delivered, and a deny holding, under each matcher
   form the generator emits (decision 7). No build qualifies yet. 2.1.337, the only
   build captured, is the first candidate: its runs tested no deny or rewrite under
   `Bash|Monitor`, and no deny under a matcherless PermissionRequest.
   - 2.1.314 is the earliest it could move to. The CHANGELOG (doc-derived) puts the
     Bash-copy routing there, the hazard HN301 guards against. It establishes nothing
     about delivery or deny under a Monitor-naming matcher.
   - Recommended: run the playback drives at 2.1.314. If they pass, the alias starts
     there. If not, it starts at the lowest build that passed. Either way the range
     starts at a build the drives ran on, never at a CHANGELOG entry alone.
   - Earlier builds are unverified, and widening the matcher does not change that.
     The CHANGELOG adds Monitor in 2.1.310, and nobody has probed what a Bash or a
     Monitor-naming matcher receives from 2.1.310 to 2.1.313.
   - Extending the range lower, so that a target keeping Claude's recommended range
     gets the alias, needs two kinds of capture:
     - a build in that window, under a Bash matcher and under one naming Monitor;
     - builds before 2.1.310, such as the floor and the reference build, showing they
       advertise no Monitor, so the widened matcher has nothing to route.

     Until then, such a target keeps today's behaviour and HN301 (decision 2).
7. **The diagnostic's lifetime.** Permanent, or only in the first release that carries
   the change.

## Not established

- What a `PowerShell`-only matcher receives for a Monitor command, and which
  interpreter runs a Monitor command, on any platform.
- Whether PostToolUseFailure reaches a Bash matcher for a failed Monitor command.
- Monitor's routing on macOS and Linux, and on any build but 2.1.337. That includes
  delivery and deny under a Monitor-naming matcher on 2.1.314, which the CHANGELOG
  does not describe, and routing before 2.1.314 under any matcher.
- Routing under matcher forms the generator can emit but the capture did not test,
  such as an anchored regex naming Monitor.
- A deny or rewrite under `Bash|Monitor`, which was observed only for delivery, beside a
  separate `Bash` group.
- A deny from a matcherless PermissionRequest group, which was observed only beside a
  `Bash|PowerShell` group.
- A Monitor rewrite outside bypass mode, including what auto mode's review does with
  one.
- Whether any other Claude tool reaches a matcher for another name. Only Monitor was
  probed.

## Consequences

- Under (B), on a target the alias covers, a `nativeName` selection's coverage no
  longer depends on what else shares its event.
  - Bash-only guards on Claude deny Monitor commands on PreToolUse and
    PermissionRequest. They rewrite them on PreToolUse, as reliably as any Claude
    rewrite.
  - The build stops refusing these guards.
  - The copy's unfounded `posix` dialect goes away, because the tested matcher forms
    deliver Monitor itself.

  A target whose range the alias does not cover keeps today's behaviour, HN301
  included.
- Each adapter gains one more evidence-backed table, which the contract suite holds and
  `inspect` and the support page print. An alias without a capture is declined, like
  an uncaptured shape.
- The runtime, not the SDK, decides what a selection covers. A test that calls the
  SDK's `matchesTool` directly sees exact matching; `hooknostic dispatch` sees the
  target's.
- Implementation adds a captured PermissionRequest Monitor fixture beside
  `pre-tool-monitor`, so every event an alias names has one.
- Under (C), the same machinery exists, but HN301 and the ignored rewrite remain for
  every hook that does not opt in.
