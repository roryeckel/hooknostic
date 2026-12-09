# Decision 0042 — Agent Plugins 1.1 portable hooks: wait for publication, then consume before emitting

**Status:** Proposed — 2026-12-08 · Not accepted, and nothing in it is implemented.
**Builds on:** ADR-0004, which anticipated this moment ("if a standardized hook component
ever emerges in Agent Plugins, Hooknostic semantics can be proposed as input"); ADR-0011
(projection); ADR-0022 (shortfall classes). **Would amend:** ADR-0011's thirteenth
amendment, for packages that target 1.1 (a root `hooks.json` stops being inert content).

**In short:** the Agent Plugins 1.1.0 Working Draft adds a portable `hooks.json`: five
events, command handlers, `tool_profile` views of six tool families, and four results
(add context, deny, allow, continue). Hooknostic should not read 1.1 packages until 1.1.0
is published. Until then it keeps rejecting the 1.1.0 identifier, with a message that
says it is an unpublished draft, and it warns about a 1.1 `hooks.json` that nothing will
run. After publication, the first step is to *consume* an author's `hooks.json` and
deliver it on each harness through the generated runtime, rated `emulated` because
Hooknostic would be doing the client's job. *Emitting* a
portable `hooks.json` from TypeScript hooks waits until a harness is captured running
one. No harness has been observed doing so, and most of Hooknostic's effects have no
portable result.

**How to read this record.** A section sign (`§7.3.6`) cites the draft text of
`spec/1.1.0.md` at `agentplugins/agent-plugins-spec@68f7a78f` (2026-12-05). Text marked
*(inference)* is this record's reasoning, not something the draft or a capture states.
Statements about Hooknostic describe this repository at `1e2e250b`.

## Context

### The draft and its history

- The only published release is 1.0.0: tag `v1.0.0`, from PR #33 (merged 2026-07-27).
  The spec repository has no GitHub release objects. `spec/1.1.0.md` is headed
  "Status: Working Draft", which PR #65 opened on 2026-08-19.
- [PR #89](https://github.com/agentplugins/agent-plugins-spec/pull/89), "Add portable
  lifecycle hooks", merged 2026-11-13 (merge commit `465e0466`). One reviewer first
  requested changes, proposing hooks as a separate specification, and later approved.
  The PR's open question about fail-closed handlers moved to PR #94.
- [PR #96](https://github.com/agentplugins/agent-plugins-spec/pull/96) added
  `privacyPolicyUrl` and `termsOfServiceUrl`. It merged 2026-12-01 (`af903abd`).
- [PR #99](https://github.com/agentplugins/agent-plugins-spec/pull/99) allowed
  extensions defined by independent parties. It merged 2026-12-04 (`12a568ab`).
- Earlier 1.1 changes:
  - PR #66, `displayName` and icons (2026-11-06).
  - PR #85, per-server MCP `extensions` (2026-11-06).
  - PR #82, malformed extensions are fatal (2026-11-06).
  - PRs #79 and #80, name and `cwd` patterns rewritten so that RE2 validators can use
    them (2026-11-14).

### What the draft specifies for hooks

- **Location and envelope.** `hooks.json` sits at the plugin root and contains a closed
  `{ "$schema", "hooks" }` object. `$schema` must be the 1.1.0 hooks identifier, and its
  version must match `plugin.json`'s. Otherwise the client disables the hooks component
  and keeps loading the others (§7.3.1, §7.3.2, §10.1).
- **Handlers.** Each handler is a closed `{ command, args?, extensions? }` object.
  - `command` is one executable token: a bare name or a `./` path. It is never expanded.
  - `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` are expanded in `args` only.
  - The handler process runs in the plugin root, with `PLUGIN_ROOT` and `PLUGIN_DATA` in
    its environment (§7.3.1, §9).
  - There is no matcher and no timeout field. A client MAY impose its own limits (§7.3.3).
- **Invocation.** Every invocation starts a fresh process.
  - Every handler of every enabled plugin receives the same input.
  - Handlers MAY run concurrently.
  - No handler is given another handler's result, and handlers MUST NOT depend on order
    (§7.3.3).
- **Results.** The outcome depends on the exit status and standard output.
  - Exit 0 with empty output means no opinion.
  - Exit 0 with exactly one JSON object that matches the event's output schema is a
    result. Anything else is invalid.
  - `{}` is not "no opinion". No output schema admits it, so it is a failure.
  - A nonzero exit is a failure, never a decision (§7.3.3).
  - A failure contributes nothing. For `UserPromptSubmit` and `PreToolUse`, the client MAY
    nevertheless deny the request or call (§7.3.5, §7.3.6).
- **Inputs.** Field names are snake_case.
  - Every event carries `hook_event_name`, `session_id` (the root agent session,
    required) and `cwd` (the agent's directory, absolute).
  - A client may send only the properties that a version defines, and a handler ignores
    any it does not know (§7.3.3).
- **Tool profiles.** An event carries at most one `tool_profile`. A client SHOULD
  determine whether one applies and MUST omit it otherwise. It "MUST NOT make that
  determination based only on a client-native tool name or the presence of similarly
  named input fields" (§7.3.6). `tool_name`, `tool_input` and `tool_result` stay native
  and opaque.
- **Results the draft declines to define.** It "does not define a portable result for
  requesting a permission prompt, rewriting `tool_input`, adding model context, or
  returning a decision through an exit status" (§7.3.6). Nor does it define one for
  "replacing the tool result, retrying the call, or requesting a separate agent turn"
  (§7.3.7), or for changing the environment, model or session metadata at session start
  (§7.3.4).

### Other 1.1 changes that touch Hooknostic

- **Manifest.** `displayName`, `privacyPolicyUrl` and `termsOfServiceUrl` are new (§5.4).
- **Malformed `extensions`.** A non-object `extensions` in `plugin.json` is now a schema
  violation, and so fatal (§5.2, §8.1). 1.0 said "report and ignore" (1.0 §8.1), and
  `load.ts` still does that.
- **Extensions elsewhere.** MCP servers and hook handlers may now carry `extensions`
  (§7.2.1, §7.3.1). An extension may be defined by any party, not only a client (§8).
- **`assets/` is reserved.** A plugin "MUST NOT contain files or directories within
  `assets/` except at paths defined by the Agent Plugins version it targets". The only
  defined paths are icon candidates such as `assets/icon.png`, and `assets/` may not be
  used as an extension directory (§4.3, §8).
- **Versions.** A client may map several `$schema` values to one implementation "only
  when it explicitly recognizes those Agent Plugins versions as compatible" (§5.2).

### What is still open

As of 2026-12-08 these PRs against the 1.1 hooks text are open:

| PR | What it would change |
| --- | --- |
| [#94](https://github.com/agentplugins/agent-plugins-spec/pull/94) | Adds a per-handler `onFailure: "block"`. Also rejects the whole plugin when its hooks configuration is invalid, replacing §7.3.2's skip-and-continue. |
| [#97](https://github.com/agentplugins/agent-plugins-spec/pull/97) | Adds a `toolProfiles` filter applied before a handler starts. |
| [#102](https://github.com/agentplugins/agent-plugins-spec/pull/102) | Lets native input rewrites run before `PreToolUse`. An `allow` would not cover a call that was changed afterwards; whether that is SHOULD NOT or MUST is an open question. |
| [#103](https://github.com/agentplugins/agent-plugins-spec/pull/103) | Adds an optional `agent_id` for subagent events. |
| [#104](https://github.com/agentplugins/agent-plugins-spec/pull/104) | Defines the MCP `PostToolUse` result as the one returned to the agent. |
| #98 | Editorial changes only. |

In the PR #89 discussion, the spec's editor deferred per-handler timeouts. Choosing a
script per platform is listed in `FUTURE_CONSIDERATIONS.md`, and so is approval UX.

### What harnesses do

No harness has been observed loading a 1.1 `hooks.json`, either by this repository's
captures or in vendor documentation found by a search on 2026-12-08.

- **Copilot CLI.** Its plugin reference, read on 2026-12-08, says the CLI recognizes the
  1.1.0 manifest identifier and rejects unsupported versions.
  - For Agent Plugins plugins it documents hooks only at
    `com.github.copilot/hooks/hooks.json`.
  - It documents a root `hooks.json` only for legacy plugins, in Copilot's own format.
  - Recognizing the identifier is not evidence of running portable hooks.
- **Kiro.** The description of PR #102 states a plan to ship portable hooks there. That
  is a plan, not an observation.

Every statement below about how a harness would treat a 1.1 package is therefore
inference.

### Where Hooknostic stands

- **The loader.** `packages/agent-plugin/src/types.ts` pins both identifiers to 1.0.0.
  - `load.ts` rejects any other manifest `$schema` with "plugin.json must target …1.0.0…",
    which the build reports as HN503.
  - An `mcp.json` with another `$schema` is invalid.
  - Under §5.2 this is the conforming reaction to an unsupported version. What it lacks is
    a message that says why.
- **The Codex projection.** It writes its generated native hooks document to `hooks.json`
  at the plugin root (`CODEX_PLUGIN_HOOKS_PATH` in `generate.ts`) and names it from
  `.codex-plugin/plugin.json`.
  - A `hooks.json` at the package root is deliberately not reserved. On 0.154.0 a root
    `hooks.json` that the native manifest does not name is inert
    (`.capture/codex-client-extension`, ADR-0011 thirteenth amendment).
  - So the projection copies it, and a collision with the generated file is reported
    where generated artifacts are emitted.
  - The projection also hoists `com.openai/` files to the root, so
    `com.openai/assets/logo.png` lands at `assets/logo.png`. A hoist onto a file the
    package already ships is refused.
- **The Copilot projection.** It emits a 1.0 manifest and puts hooks under
  `com.github.copilot/hooks/hooks.json`.

## Comparison with Hooknostic's vocabulary

### Events

| 1.1 event | Hooknostic event | 1.1 results ↔ capabilities | Differences |
| --- | --- | --- | --- |
| `SessionStart` | `session.start` | `additional_context` ↔ `session.start.context.add` | Runs only for a new root session with a new `session_id`: not for resume or subagents (§7.3.4). Hooknostic's event also fires on resume where the harness does, and reports the reason in `how` where the harness gives one. |
| `UserPromptSubmit` | `prompt.before` | `additional_context` ↔ `prompt.before.context.add`; `deny` + reason ↔ `prompt.before.block` | One result shape per handler. A denial discards every handler's context (§7.3.5), which matches `block` being terminal (ADR-0005). The event also covers requests sent directly to a subagent. |
| `PreToolUse` | `tool.before` | `deny` + reason ↔ `tool.before.block`; `allow` ↔ none | Hooknostic deliberately has no `allow()` effect (`docs/design.md` §6.4). `allow` satisfies discretionary permission only and overrides no denial or policy (§7.3.6). |
| `PostToolUse` | `tool.after`, and part of `tool.error` | `additional_context` ↔ `tool.after.context.add` | 1.1 sends a failed operation's result through this event too (§7.3.7). Claude's separate `PostToolUseFailure` decodes to `tool.error`. |
| `Stop` | `turn.stop` | `continue` + reason ↔ `turn.stop.prevent` | Root agent only (§7.3.8). Every reason returned must reach the continuation. Under ADR-0005 the first terminal effect ends the dispatch, so of several Hooknostic handlers only the first one's reason would. 1.1 requires `continuation_active`; Hooknostic has no such field. |

Input fields map as follows:

- `session_id` → `session.id` (optional in Hooknostic, required in 1.1)
- `cwd` → `session.cwd`
- `tool_use_id` → `correlation.toolCallId` (optional in Hooknostic, required in 1.1)
- `tool_name` → `tool.nativeName`
- `tool_input` → `tool.input`
- `tool_result` → `tool.after.output`
- `prompt` → `prompt`

Some Hooknostic events have no 1.1 counterpart:

- `session.end`, `model.request.before`, `permission.request`
- `context.compact.before` and `context.compact.after`
- `agent.start`, and `agent.stop`, because `Stop` excludes subagents
- `tool.error`, as a separate event

### Tool profiles, kinds and views

Both models make the portable view optional per call and treat its absence as
informative (ADR-0007 decision 4, ADR-0026 decision 7; §7.3.6 "SHOULD … MUST omit").
Both also keep the native data verbatim.

| 1.1 profile | `ToolKind` | Hooknostic view | What differs |
| --- | --- | --- | --- |
| `mcp` `{name, arguments}` | `mcp` | `tool.mcp {server?, tool?}` | 1.1 does not identify the server (§7.3.6). Hooknostic has no arguments view: `input` is native. `name` must equal the name in the request, which a lossy native name may not give (ADR-0032). |
| `shell` `{command}` | `shell` | `tool.shell {command, cwd?, commandKey, cwdKey?, dialect?}` | 1.1 carries the command only and "does not identify the shell" (§7.3.6). There is no `cwd`, no dialect and no native key, so there is nothing to write back through. |
| `file.read` `{path}` | `file.read` | `tool.file {paths}` | 1.1 requires an absolute path. Hooknostic reports paths verbatim, and they are relative in a Codex patch (ADR-0026 decision 3). |
| `file.modify` `{operations[]}` | `file.write`, `file.edit` | `tool.file {paths}` | 1.1 gives each path an operation kind: `edit`, `write`, `delete` or `move`. *(inference)* The patch parser could derive them: Add → write, Delete → delete, Update → edit, and Update + Move → edit + move. But the absolute paths need a base directory that ADR-0026 refused to assume. |
| `web.fetch` `{url}` | `web.fetch` | none | Hooknostic has the kind but no view. |
| `web.search` `{queries[]}` | `web.search` | none | Same as `web.fetch`. |
| — | `agent`, `other` | — | 1.1 has no profile for either. |

`PostToolUse` profiles also carry a result projection, such as shell
`{output, exit_code}`. Hooknostic normalizes no tool result: `tool.after.output` is
`unknown`.

*(inference)* Hooknostic classifies a tool by its native name. But every shape-table entry
rests on a capture of what that tool does. Whether that satisfies §7.3.6's rule against
determining a profile from the name alone is a question for upstream.

### Effects with no portable result

| Capability | Effect | Status in the draft |
| --- | --- | --- |
| `tool.before.input.replace` | `replaceInput`, `updateShell` | Explicitly undefined (§7.3.6). |
| `tool.before.requestApproval` | `requestApproval` | Explicitly undefined (§7.3.6). |
| `tool.before.context.add` | `addContext` | Explicitly undefined (§7.3.6). |
| `tool.after.output.replace` | `replaceOutput` | Explicitly undefined (§7.3.7). |
| `tool.after.blockContinuation` | `blockContinuation` | No result. §7.3.7 also excludes retries and separate turns. |
| `session.start.notify`, `turn.stop.notify`, `agent.stop.notify` | `notify` | No result is shown to the user. The draft leaves presentation unspecified throughout. |
| `agent.stop.prevent` | `preventStop` | `Stop` excludes subagents. |
| Every capability of an event with no counterpart | — | The event does not exist. |

`turn.stop.prevent` without a reason needs care. 1.1's `continue` requires a nonempty
reason (§7.3.8), while `preventStop()` makes it optional. Claude's encoder already sends
a fixed reason, "hooknostic: continue working", when the hook gives none. The same could
apply here. *(inference)* That would not be a shortfall, but the rationale must say the
text is Hooknostic's, not the author's.

Some fields would be absent in a 1.1 input:

- `turn.stop.lastMessage`
- `session.start.how`
- `correlation.turnId`
- `correlation.agentId`, unless PR #103 lands
- `tool.mcp.server`
- `tool.shell.cwd` and `tool.shell.dialect`

A hook that declares one of these gets HN108 (ADR-0027).

How the shortfall policy classifies them:

- **When emitting**, these are hook capabilities, governed by ADR-0001's compatibility
  policy. That policy is the "lower fidelity" row of ADR-0022's table.
  - A hook that declares an `unsupported` capability `required` fails the build.
  - An `optional` one is reported, and the hook feature-detects it.
  - None is a deviation, a degradation or an omission. Those classes describe
    components (ADR-0019, ADR-0022, ADR-0031).
- **When consuming**, the direction reverses. Decision 3 covers it.

## Decision (proposed)

1. **Nothing reads 1.1 before 1.1.0 is published.** "Published" means a tagged release of
   the spec repository whose `spec/1.1.0.md` no longer says Working Draft. Until then:
   - The loader keeps rejecting the 1.1.0 identifiers as HN503, which §5.2 requires.
   - When the value is exactly a 1.1.0 manifest or MCP identifier, the message changes:
     the package "targets Agent Plugins 1.1.0, a Working Draft this version of
     Hooknostic does not read; target 1.0.0."
   - A 1.0 package may carry a root `hooks.json` whose `$schema` is the 1.1.0 hooks
     identifier. 1.0 defines no such file, so today every projection treats it as inert
     content, and the hooks its author wrote never run. That package gets a warning
     saying no target will run the file. It is a warning rather than an error because
     the package is valid 1.0.
   - These two diagnostics are the only changes proposed for now.
   - Projectors keep emitting 1.0 manifests.

   The reasons:
   - §10.1 forbids reassigning *published* identifiers. *(inference)* So a draft's can
     still change.
   - PR #94 would change the failure boundary that the loader and the build policy encode.
   - Consumers commit build output (ADR-0006), so a guess shipped today persists in their
     repositories.
2. **After publication, 1.0 and 1.1 are read side by side.** `$schema` selects the rules
   for the whole package, and neither version is mapped onto the other. §5.2 allows a
   mapping only between versions that are compatible, and these are not:
   - a malformed `extensions` is fatal in 1.1;
   - `assets/` is reserved;
   - the manifest has new fields.

   The loader gains:
   - the three manifest fields;
   - the `assets/` rule, as invalid input under `onInvalid`;
   - a fatal malformed manifest `extensions`;
   - per-server `extensions`;
   - the version match across `mcp.json` and `hooks.json`.

   How each projector presents `displayName`, the policy URLs and the icon is
   per-adapter evidence work. PR #96's description says Claude reads top-level
   `privacyPolicyUrl`, while Codex reads `interface.privacyPolicyURL`. That is hearsay
   from a PR, not a capture, and no level may cite it.
3. **The first hook feature consumes an author's `hooks.json`.**
   - **Components.** There is one component id per event:
     - `agent-plugin.hooks.session-start`
     - `agent-plugin.hooks.user-prompt-submit`
     - `agent-plugin.hooks.pre-tool-use`
     - `agent-plugin.hooks.post-tool-use`
     - `agent-plugin.hooks.stop`

     They are separate ids because a harness can support one event and not another, as
     the MCP transports are rated separately. Component ids are public vocabulary, so
     `CONTRIBUTING.md` requires an issue first.
   - **Mechanism.** The generated runtime performs the client's part on the harness's
     behalf, at run time:
     1. Decode the native event.
     2. Build the 1.1 input.
     3. Launch each handler in the exec form (`command` + `args`, no shell), in the
        plugin root, with `PLUGIN_ROOT` and `PLUGIN_DATA` set and the placeholders
        expanded in `args` only.
     4. Parse each result as §7.3.3 specifies.
     5. Map the results to effects and encode them natively.

     The dispatcher and the MCP launcher already do the equivalent (ADR-0011 tenth
     amendment, ADR-0020). Hooknostic's own process still spawns nothing at build time.
   - **Level.** `emulated` at best, by ADR-0011's tenth-amendment criterion: `exact`
     when the harness implements the contract, and `emulated` when Hooknostic implements
     it on the harness's behalf.
     - A harness captured running 1.1 `hooks.json` itself becomes `exact` by passing the
       document through.
     - Its projector must then stop translating. One harness must never run the same
       hooks twice (ADR-0033).
   - **Rating a cell.** A handler declares nothing in advance, so it may return any result
     its event's output schema admits. Each cell is therefore rated at the least capable
     of the following:
     - The native capabilities its results need, which are already rated per harness.
     - The input fields its event requires: `session_id`, `tool_use_id`,
       `continuation_active`, and `SessionStart`'s new-session-only rule.

     A required field the decoder does not produce, or a new-session test it cannot make,
     makes the event `unsupported` on that harness. Hooknostic may not invent an id
     (`events.ts`). It also cannot track which sessions or continuations it has seen,
     because each invocation is stateless (ADR-0002).
   - **`allow`.** No public `allow()` effect is added.
     - The runtime encodes `allow` natively only where a capture shows a native channel
       that satisfies discretionary permission without overriding denials or policy.
     - Everywhere else `allow` is treated as no opinion, and the `pre-tool-use` cell is
       `approximate`. Its rationale says the user may still be asked where the draft
       says not to ask.
   - **Composition with TypeScript hooks.** *(inference; left open)* ADR-0003 keeps one
     dispatcher per native event, and authored handlers run inside it.
     - 1.1 requires every handler to be invoked with the same input, and the results to
       be combined: `deny` beats `allow`, which beats no opinion, and every context and
       reason counts. So authored handlers are not cut short by each other's results, as
       later TypeScript hooks are by a terminal effect (ADR-0005).
     - The proposed order runs TypeScript hooks first, so that every portable handler sees
       a rewrite. PR #102 proposes to permit that order.
     - All authored handlers then run on the final input.
     - Finally the combined result joins the terminal rules, and any `deny` or `block`
       wins.
     - Whether a TypeScript `block` still obliges the runtime to invoke the portable
       handlers is left to the record that implements this.
   - **Failure.** A failed handler contributes nothing (§7.3.2 item 5).
     `runtime.onHookError: "block"` maps to the draft's permission to deny on failure,
     for `UserPromptSubmit` and `PreToolUse` only. If PR #94 lands, its per-handler
     `onFailure` is honoured.
   - **Shortfalls, under ADR-0022's classes:**
     - An event the harness cannot deliver is `unsupported`. It is omitted under
       `onUnsupported`, which defaults to error, and the omission can be named
       (ADR-0031).
     - An event delivered below `exact` falls under `compatibility.minimum`. With the
       default minimum of `emulated`, an `approximate` `pre-tool-use` fails the build
       until the author lowers it.
     - A harness that runs 1.1 natively but departs from the draft has a deviation, which
       warns by default (ADR-0019).
     - A handler the projection emits but cannot deliver as authored is a degradation,
       declared only where a capture makes the translation necessary.
     - A missing `tool_profile` on some call is not a shortfall. The draft makes the
       profile optional per call, as ADR-0026 decision 7 does for views.
   - **The source document.** The `hooks.json` in the source package is consumed like
     `mcp.json` and never copied into a projection as inert content. For 1.1 packages
     only, this retires ADR-0011's thirteenth-amendment reasoning that a root
     `hooks.json` is inert.
4. **Emitting a portable `hooks.json` waits for a captured harness.**
   - **No target for the spec alone.** Its matrix would be read from the specification,
     not from a harness. The provenance ladder has no rung for that: `schema-derived`
     means the harness's own schema.
   - **Per adapter.** When a harness is captured running a package's 1.1 `hooks.json`, its
     projector may put the dispatcher there. That holds only if the portable channel
     carries every capability the build's hooks declare. Otherwise the native channel
     stays. A harness is never given both channels (ADR-0033).
   - **Ratings.** In that delivery, every capability in the effects table above is
     `unsupported` and resolves under ADR-0001.
   - **The generated handler.** It would be
     `{ "command": "node", "args": ["${PLUGIN_ROOT}/…/hooknostic.mjs"] }`, the exec form
     that §7.3.1 requires. That is the form Codex's native route failed (ADR-0011 eighth
     amendment), which is one more reason a harness's handling cannot be assumed.
5. **The Codex collisions, for a 1.1 package:**
   - **Root `hooks.json`.**
     - The copy loop strips the portable document, as it already strips `plugin.json`
       and `mcp.json`, because decision 3 consumes it.
     - The generated native document stays at `hooks.json`. *(inference)* The output has
       no root `plugin.json` and is not an Agent Plugins package, so that path belongs to
       Codex.
     - A hoist of `com.openai/hooks.json` onto the generated document stays refused, by
       the check that already refuses a hoist onto any generated path.
     - Moving the generated document is not proposed. A nested path is uncaptured for it,
       and the committed example would change for no harness reason.
     - 1.0 packages keep today's behaviour.
   - **`assets/`.**
     - 1.1 allows only icon candidates under `assets/`. A conformant package can
       therefore collide with a hoisted `com.openai/assets/` only at an `icon.<ext>`
       name.
     - Such a collision keeps today's refusal (HN503). The projection never chooses
       between the portable icon and OpenAI's.
     - Whether Codex displays a portable `assets/icon.png`, and whether the native
       `interface` should name it, needs a capture.
     - Until then the portable icon is copied unchanged as package content, and nothing
       rates it. A rating needs a capture showing a harness display the icon, or a
       projector that translates it into a native field. Rating it `unsupported` now
       would be wrong in two ways. Under the default `onUnsupported` it would fail every
       1.1 package that ships an icon. And ADR-0011's second amendment requires an
       `unsupported` component to be withheld from the harness, for a file the draft
       already lets every client ignore (§4.3.1).
     - Any other file under `assets/` in a 1.1 package is invalid input under
       `onInvalid`, not a collision.
     - *(inference)* The output's own `assets/` is native, because §4.3 binds Agent
       Plugins packages and the output is not one.
6. **Upstream feedback is the owner's call. Nothing has been sent.** These are candidate
   points, each with the evidence behind it:
   - A portable input-rewrite result, at least for the shell profile (the captured
     write-back channels in ADR-0007; PR #102 is adjacent).
   - A portable approval result. Approval UX is listed in Future Considerations.
   - An optional `dialect` in the shell profile, where absence means unknown (ADR-0029).
   - Optional server identity in the `mcp` profile. ADR-0032 shows that a lossy name
     defeats a guard scoped to one server.
   - Whether classification by a captured tool's identity satisfies §7.3.6's rule about
     tool names.
   - Absolute `file.*` paths need a base directory that some patch tools do not state
     (ADR-0026 decision 3).
   - A result that shows the user a notice. At session start, four of six harnesses had a
     channel for one (ADR-0036).
   - A per-handler timeout hint (ADR-0039).
   - Support for PR #94 and PR #97, where Hooknostic has precedent (`onHookError`,
     `ToolMatch.kind`).
   - Agreement where Hooknostic's evidence supports the draft. For example, `Stop` omits
     the last message, and ADR-0027 found the OpenCode decoders produce none.

## Open questions for the owner

1. Is "published" the tagged 1.1.0 release, or should something read the draft earlier,
   behind an explicit experimental option?
2. One component id per event, or a single `agent-plugin.hooks`?
3. Should `allow` ever get a native encoding, or stay `approximate` everywhere?
4. In what order do TypeScript hooks and portable handlers run, and does a TypeScript
   `block` still invoke the portable handlers? This is tied to PR #102.
5. Should feedback go upstream, which points, and before or after 1.1.0 is published?
6. Is a target for the spec alone ever in scope? It would need a new provenance rung,
   and so a record of its own.

## Alternatives considered

- **Read the draft now.** Rejected. The text is still changing. PR #94 would move a
  failure boundary, and a build that reads a draft has to be migrated when the draft
  changes. Hooknostic never ships an unsettled shape.
- **Treat 1.1 as compatible with 1.0, or map one identifier onto the other.** Rejected.
  §5.2 permits this only for compatible versions, and a malformed `extensions` and a file
  under `assets/` mean different things in each.
- **Emit before consuming.** Rejected. Emitting needs a harness that reads the output, and
  none has been observed. Consuming needs only the harnesses Hooknostic already captures,
  and every 1.1 result except `allow` maps to a capability those harnesses already rate.
- **Pass the author's `hooks.json` through and rely on the harness.** Rejected while no
  harness is known to read it. Under ADR-0011's second amendment, `unsupported` means the
  component must not reach the harness. Reporting the hooks as delivered would be worse:
  a package whose hooks nothing runs is the outcome ADR-0011's fourth amendment made an
  HN301 error for generated hooks.
- **Register each authored handler as its own native hook.** Rejected. Native input and
  output differ from 1.1's, so the handler would see the harness's payload instead of the
  portable one. It would also bypass ADR-0003's single dispatcher.
- **Move Codex's generated document off the root.** Rejected for now. The path is
  uncaptured for the generated document, the committed example would change, and
  stripping the portable document already resolves the collision.

## Consequences

- **Now.** If this record is accepted, two diagnostics change: the HN503 message for a
  1.1.0 identifier, and a new warning for a 1.1 `hooks.json` in a 1.0 package.
- **When 1.1.0 is published.** The work is:
  - loader changes;
  - the five component ids, after an issue;
  - captures on each projector for each event's results and required fields;
  - playback scenarios, as ADR-0010 requires;
  - stripping the portable `hooks.json` in the Codex copy loop, for 1.1 packages.
- **Vocabulary.** The capability vocabulary does not change. 1.1's results are a subset of
  the existing capabilities, plus `allow`.
- **Scope.** Hooknostic remains a compiler. The generated runtime meets client obligations
  when the hook runs, as the MCP launcher does.
- **Handover.** A harness that later implements 1.1 itself moves its cells from `emulated`
  to `exact`, and its translation is removed. The MCP launcher hands over the same way when
  a client sets `PLUGIN_ROOT` itself (ADR-0011 tenth amendment).
