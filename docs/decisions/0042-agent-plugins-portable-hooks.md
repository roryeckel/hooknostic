# Decision 0042 — Agent Plugins 1.1 portable hooks: wait for publication, then consume before emitting

**Status:** Proposed — 2026-12-08, revised three times the same day after independent
review. Not accepted, and nothing in it is implemented.
**Builds on:** ADR-0004, which anticipated this moment ("if a standardized hook component
ever emerges in Agent Plugins, Hooknostic semantics can be proposed as input"); ADR-0011
(projection); ADR-0022 (shortfall classes). **Would amend:** ADR-0011's thirteenth
amendment, for packages that target 1.1 (a root `hooks.json` stops being inert content).

**In short:** the Agent Plugins 1.1.0 Working Draft adds a portable `hooks.json`: five
events, command handlers, `tool_profile` views of six tool families, and four results
(add context, deny, allow, continue). The proposal has three steps.

- **Before 1.1.0 is published.** Hooknostic reads no 1.1 package. It improves three
  diagnostics so an author learns why.
- **After publication.** The first step is to *consume* an author's `hooks.json`,
  delivering it on each harness through the generated runtime, at `emulated` at best.
- **Emitting.** A portable `hooks.json` built from TypeScript hooks waits until a harness
  is captured running one. No harness has been observed doing so.

Several questions are left to the owner, listed under "Open decisions". The main ones:

- which partial deliveries may ship;
- how a fail-closed handler keeps its guarantee;
- when an approval survives composition;
- whether portable handlers may run after a TypeScript hook has already blocked.

No proposal here weakens an existing block, approval or fail-closed guarantee without
saying so; see "Guarantees this record must not weaken". No delivery is called `exact` or
conforming without captured evidence of the whole contract, including same input across
plugins and how the harness merges their results.

**How to read this record.**
- A section sign (`§7.3.6`) cites `spec/1.1.0.md` at
  `agentplugins/agent-plugins-spec@68f7a78f` (2026-12-05).
- *(inference)* marks this record's reasoning, not something the draft or a capture
  states.
- *(doc-derived)* marks vendor documentation, the weakest rung of the provenance ladder
  in `CONTRIBUTING.md`.
- Code references are to this repository at `1e2e250b`.
- PR history and open upstream PRs are in "Source notes" at the end.

## Context

### The draft

Agent Plugins 1.0.0 is the only published release. `spec/1.1.0.md` is headed "Status:
Working Draft". Portable hooks merged into it on 2026-11-13. Several PRs against the hooks
text are still open, and three of them bear on this record:

- #94 adds fail-closed handlers;
- #97 adds a profile filter;
- #102 would *permit* a client to apply native input rewrites before emitting
  `PreToolUse`. It is a MAY, and it does not require any order.

### What the draft specifies for hooks

- **Location and envelope.** `hooks.json` sits at the plugin root and contains a closed
  `{ "$schema", "hooks" }` object. `$schema` must be the 1.1.0 hooks identifier, and its
  version must match `plugin.json`'s. Otherwise the client disables the hooks component
  and keeps loading the others (§7.3.1, §7.3.2, §10.1).
- **Handlers.** Each handler is a closed `{ command, args?, extensions? }` object.
  - `command` is one executable token, and it is never expanded.
  - A bare name resolves through the platform's executable search.
  - A `./` path resolves against the plugin root and must stay inside it (§7.3.1, §4.1).
  - A handler whose command cannot be resolved, or fails containment, is invalid and is
    *skipped* at load (§7.3.2 item 4, §4.1 item 5). It is not a failed invocation.
  - A platform interpreter may launch a `.cmd` or `.bat` file (§7.3.1).
  - `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` are expanded in `args` only.
  - The process runs in the plugin root. `PLUGIN_ROOT` and `PLUGIN_DATA` are in its
    environment, and `PLUGIN_DATA` is a writable, persistent directory dedicated to the
    installed plugin instance (§7.3.1, §9.1).
  - There is no matcher and no timeout field. A client MAY impose its own limits (§7.3.3).
- **Invocation.** The client invokes every handler for the event that was not skipped
  under §7.3.2, across all enabled plugins, with the same event input. Each invocation
  starts a fresh process.
  - Handlers MAY run concurrently.
  - No handler is given another's result, and handlers MUST NOT depend on order (§7.3.3).
- **Results** (§7.3.3):
  - Exit 0 with no bytes, or only JSON whitespace, means no opinion.
  - Exit 0 with exactly one JSON object matching the event's output schema, optionally
    surrounded by JSON whitespace, is a result. Anything else is invalid.
  - `{}` matches no output schema, so it is a failure.
  - A nonzero exit is a failure, never a decision.
  - A failure contributes nothing. For `UserPromptSubmit` and `PreToolUse` the client MAY
    nevertheless prevent the request or call (§7.3.5, §7.3.6).
- **Inputs.** Field names are snake_case.
  - Every event carries `hook_event_name`, `session_id` (the root agent session,
    required) and `cwd` (absolute).
  - A client sends only properties that a version defines, and a handler ignores any it
    does not know (§7.3.3).
- **Tool events.**
  - `PreToolUse` and `PostToolUse` cover root-agent and subagent calls that the client can
    intercept (§7.3.6, §7.3.7).
  - Both carry the same `tool_use_id` for one call.
  - `PostToolUse` describes the call actually dispatched and the completed result returned
    to the agent, including a result that reports failure. A call that ends without a
    completed result does not reach it (§7.3.7).
- **Tool profiles.** An event carries at most one `tool_profile`.
  - A client SHOULD determine whether one applies.
  - Once it determines that a profile applies, it MUST include it. Otherwise it MUST omit
    it.
  - It "MUST NOT make that determination based only on a client-native tool name"
    (§7.3.6).
  - A shell result without an exit code makes the client omit the whole profile (§7.3.7).
- **Results the draft declines to define.**
  - For `PreToolUse`: "a portable result for requesting a permission prompt, rewriting
    `tool_input`, adding model context, or returning a decision through an exit status"
    (§7.3.6).
  - For `PostToolUse`: "replacing the tool result, retrying the call, or requesting a
    separate agent turn" (§7.3.7).
  - For `SessionStart`: changes to the environment, the model or the session metadata
    (§7.3.4).
- **Conformance.** A client that supports hooks implements all five events (§11.1 item 6).
  MCP transports differ: a client supports at least one of two (§11.1 item 5).

### Other 1.1 changes that touch Hooknostic

- **Manifest.** `displayName`, `privacyPolicyUrl` and `termsOfServiceUrl` are new (§5.4).
- **`extensions`.** An `extensions` field that is not an object, or a namespace value that
  is not an object, is a manifest schema violation and therefore fatal (§5.2, §8.1, and
  `plugin.schema.json`).
  - 1.0 said to report and ignore a non-object `extensions` field (1.0 §8.1). `load.ts`
    still warns and ignores both forms.
  - MCP servers and hook handlers may also carry `extensions` (§7.2.1, §7.3.1).
  - An extension may be defined by any party (§8).
- **`assets/` is reserved for packages.** A plugin "MUST NOT contain files or directories
  within `assets/` except at paths defined by the Agent Plugins version it targets". Only
  icon candidates are defined.
  - Clients MUST ignore unrecognized contents (§4.3).
  - The rule binds authors. A client is not told to reject such a package.
- **Versions.** A client may map several `$schema` values to one implementation "only
  when it explicitly recognizes those Agent Plugins versions as compatible" (§5.2).
  - A mismatch between `mcp.json` and `plugin.json` disables MCP and nothing else
    (§7.2.2, §10.1).
  - A mismatch between `hooks.json` and `plugin.json` disables hooks and nothing else
    (§7.3.2, §10.1).

### What harnesses do

No harness has been observed loading a 1.1 `hooks.json`, either by this repository's
captures or in vendor documentation found by a search on 2026-12-08.

- **Copilot CLI** *(doc-derived)*. The
  [CLI plugin reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference),
  read 2026-12-08, says the CLI recognizes the 1.1.0 manifest identifier and rejects
  unsupported versions.
  - Its section on `com.github.copilot/` components, hooks included, says: "These
    locations apply only to Agent Plugins 1.0 plugins."
  - It says nothing about where hooks load from in a 1.1 plugin.
  - It lists a root `hooks.json` only for legacy plugins, in Copilot's own format.
- **Kiro.** The description of PR #102 states a plan to ship portable hooks there.

Every statement below about how a harness would treat a 1.1 package is therefore
inference.

### Where Hooknostic stands

- **The loader** pins both identifiers to 1.0.0 (`packages/agent-plugin/src/types.ts`).
  - Another manifest `$schema` is an error, so the build fails with HN503
    (`load.ts:85–87`).
  - Another `mcp.json` `$schema` is an MCP-scoped warning that disables MCP
    (`load.ts:429–436`). The build promotes it to `components.onInvalid`, which defaults
    to error (`core/src/agent-plugin.ts:50`).
  - Neither message says why.
- **The Codex projection** writes its generated native hooks document to root
  `hooks.json` and names it from `.codex-plugin/plugin.json` (`generate.ts`).
  - A package-root `hooks.json` is not reserved, so the projection copies it. It is inert
    when the native manifest does not name it (`.capture/codex-client-extension`,
    ADR-0011 thirteenth amendment).
  - Without generated hooks, an authored `extensions."com.openai".hooks` path naming
    `./hooks.json` survives into the native manifest, and points Codex at the copied file.
  - With generated hooks, the copied file occupies the generated document's path.
    - The generated artifact is then suppressed: it is neither emitted nor named in the
      manifest (`project-agent-plugin.ts:885–889`).
    - The collision is reported as an error, "generated Hooknostic path … collides with
      package content" (`project-agent-plugin.ts:1205–1217`), so the build fails.
  - `appendHookSource` folds an authored `./hooks.json` reference into the generated
    document only when the package ships no root `hooks.json`
    (`project-agent-plugin.ts:1102–1109`, `:269–287`).
  - Files under `com.openai/` are hoisted to the root, so `com.openai/assets/logo.png`
    lands at `assets/logo.png`.
  - A hoist onto a reserved, generated or shipped path is refused, including case-folded
    and ancestor or directory collisions. So is a hoist into a file. Each refusal is an
    error that core reports as HN205, because the issue is projection-scoped and names a
    component (`project-agent-plugin.ts:961–1060`, `core/src/agent-plugin.ts:49`).
- **The Copilot projection** emits a 1.0 manifest and puts hooks under
  `com.github.copilot/hooks/hooks.json`.
- **The build** bundles a hook runtime only when the config has a TypeScript `entry`
  (`core/src/build.ts:1436`).
  - It does spawn processes: author-supplied `components.materialize` providers
    (`core/src/materialize.ts:225`, ADR-0017).
  - ADR-0020 gives hooks `ctx.plugin.root` and deliberately withholds `PLUGIN_DATA`.
  - The MCP launcher supplies `PLUGIN_DATA` to MCP servers on Codex and OpenCode, from a
    directory Hooknostic chooses (ADR-0011 tenth amendment).

## Comparison with Hooknostic's vocabulary

### Events

| 1.1 event | Hooknostic event | 1.1 results ↔ capabilities | Differences |
| --- | --- | --- | --- |
| `SessionStart` | `session.start` | `additional_context` ↔ `session.start.context.add` | Runs only for a new root session with a new `session_id`: not for resume or subagents (§7.3.4). Hooknostic's event also fires on resume where the harness does, and reports the reason in `how` where the harness gives one. |
| `UserPromptSubmit` | `prompt.before` | `additional_context` ↔ `prompt.before.context.add`; `deny` + reason ↔ `prompt.before.block` | One result shape per handler. If the request is denied, no context from that occurrence may reach the model, and at least one reason must reach the submitter (§7.3.5). `block` is terminal, but terminal only stops later handlers: earlier context stays in the result, and Codex's encoder sends it beside the block (`adapter-codex/src/apply.ts:49–52, 89–93`). |
| `PreToolUse` | `tool.before` | `deny` + reason ↔ `tool.before.block`; `allow` ↔ none | Hooknostic deliberately has no `allow()` effect (`docs/design.md` §6.4). `allow` satisfies discretionary permission only, and overrides no denial, policy or intrinsic user interaction (§7.3.6). |
| `PostToolUse` | `tool.after`; `tool.error` only where that event carries a completed failure result | `additional_context` ↔ `tool.after.context.add`, or `tool.error.context.add` | `ToolErrorEvent` carries only `error.message` and no result (`events.ts:102–108`). It counts only where a capture shows the harness returned the failure to the agent as a completed result. |
| `Stop` | `turn.stop` | `continue` + reason ↔ `turn.stop.prevent` | Root agent only (§7.3.8). When the continuation is honoured, every successfully returned reason must reach it. Under ADR-0005 the first terminal `preventStop` ends a TypeScript dispatch, so only one reason would. 1.1 requires `continuation_active`, and Hooknostic has no such field. |

Input fields map as follows:

- `session_id` → `session.id` (optional in Hooknostic, required in 1.1)
- `cwd` → `session.cwd` (1.1 requires it to be absolute)
- `tool_use_id` → `correlation.toolCallId` (optional in Hooknostic, required in 1.1, and
  paired across the two events)
- `tool_name` → `tool.nativeName`
- `tool_input` → `tool.input`
- `tool_result` → `tool.after.output`
- `prompt` → `prompt`

Some Hooknostic events have no 1.1 counterpart:

- `session.end`, `model.request.before`, `permission.request`
- `context.compact.before` and `context.compact.after`
- `agent.start`, and `agent.stop`, because `Stop` excludes subagents

### Tool profiles, kinds and views

Both models keep native data verbatim, and both treat a missing portable view as
informative (ADR-0007 decision 4, ADR-0026 decision 7; §7.3.6). But a `ToolKind` is not
enough evidence for a profile. A profile asserts the tool's defined operation, and for
`PostToolUse` its result too. For example, pi classifies another extension's `mcp__…` tool
as `kind: "mcp"` by its name (ADR-0032 decision 7), while the 1.1 `mcp` profile applies
only to a real MCP `tools/call`.

| 1.1 profile | `ToolKind` | Hooknostic view | What differs |
| --- | --- | --- | --- |
| `mcp` `{name, arguments}` | `mcp` | `tool.mcp {server?, tool?}` | 1.1 does not identify the server. `name` must equal the name in the request (§7.3.6), which a lossy native name may not give (ADR-0032). Hooknostic has no arguments view. |
| `shell` `{command}` | `shell` | `tool.shell {command, cwd?, commandKey, cwdKey?, dialect?}` | 1.1 carries the command only and "does not identify the shell". The result profile needs `exit_code`, which no Hooknostic view carries. |
| `file.read` `{path}` | `file.read` | `tool.file {paths}` | 1.1 requires an absolute path. Hooknostic reports paths verbatim, and they are relative in a Codex patch (ADR-0026 decision 3). |
| `file.modify` `{operations[]}` | `file.write`, `file.edit` | `tool.file {paths}` | 1.1 gives each path an operation kind. *(inference)* The patch parser could derive them, but absolute paths need a base directory that ADR-0026 refused to assume. |
| `web.fetch` `{url}` | `web.fetch` | none | Hooknostic has the kind but no view. |
| `web.search` `{queries[]}` | `web.search` | none | Same as `web.fetch`. |
| — | `agent`, `other` | — | 1.1 has no profile for either. |

Hooknostic normalizes no tool result: `tool.after.output` is `unknown`. *(inference)*
Whether classification backed by a capture of the tool's behaviour satisfies §7.3.6's
tool-name rule is a question for upstream.

### Effects with no portable result

| Capability | Effect | Status in the draft |
| --- | --- | --- |
| `tool.before.input.replace` | `replaceInput`, `updateShell` | Explicitly undefined for `PreToolUse` (§7.3.6). |
| `tool.before.requestApproval` | `requestApproval` | Explicitly undefined for `PreToolUse` (§7.3.6). |
| `tool.before.context.add` | `addContext` | Explicitly undefined for `PreToolUse` (§7.3.6). |
| `tool.after.output.replace` | `replaceOutput` | Explicitly undefined for `PostToolUse` (§7.3.7). |
| `tool.after.blockContinuation` | `blockContinuation` | No result. §7.3.7 also excludes retries and separate turns. |
| `session.start.notify`, `turn.stop.notify`, `agent.stop.notify` | `notify` | No result exists to show the user a notice. Denial reasons can reach the user: a `UserPromptSubmit` reason must reach the submitter, and a `PreToolUse` reason MAY be displayed. But each comes with a decision, so neither can carry a `notify`. |
| `agent.stop.prevent` | `preventStop` | `Stop` excludes subagents. |
| Every capability of an event with no counterpart | — | The event does not exist. |

**Empty strings.** The SDK schema accepts an empty `block` reason, `addContext` text and
`preventStop` reason (`sdk/src/schemas.ts:144–152`). 1.1 requires a nonempty
`reason` and `additional_context`.

- An empty context adds nothing and is dropped.
- A `block` or `preventStop` without usable reason text gets a fixed Hooknostic reason.
  Claude's encoder already does this for a `preventStop` whose reason is absent
  (`adapter-claude/src/apply.ts:112`). An empty string would be a new case.
- A block is never dropped for lack of a reason. The rationale says the text is
  Hooknostic's.

**Fields.** Two kinds of check apply.

- **Registered fields.** `turn.stop.lastMessage`, `session.start.how`,
  `correlation.turnId` and `correlation.agentId` are in the field registry
  (`sdk/src/fields.ts`), and a 1.1 input carries none of them. `agent_id` would arrive with
  PR #103. A hook that declares one gets HN108 (ADR-0027).
- **Unregistered view members.** `tool.mcp.server`, `tool.shell.cwd` and
  `tool.shell.dialect` are not in the registry. Their absence is a per-call view fact with
  no build-time check (ADR-0029 decision 10, ADR-0032).

**Classification when emitting.** These are hook capabilities and fields, governed by
ADR-0001's compatibility policy and ADR-0027.

- A hook that declares an `unsupported` capability `required` fails the build.
- An `optional` one is reported, and the hook feature-detects it.
- They are not deviations, degradations or omissions, which describe components
  (ADR-0019, ADR-0022, ADR-0031).

The consuming direction is covered by decision 3.

## Guarantees this record must not weaken

Today a TypeScript hook can rely on four guarantees:

- `block` stops the call or prompt.
- `requestApproval` produces an approval prompt and ends the dispatch (ADR-0005).
- `onHookError: "block"` blocks on a handler failure where the adapter can block
  reliably (`docs/design.md` §10.3).
- An invalid component fails the build by default (ADR-0011, 2026-09-06 amendment).

Each proposal below that touches one of these says so, and none takes effect without the
decision named for it:

| Risk to an existing guarantee | Where it is handled |
| --- | --- |
| A native `allow` overriding `requestApproval`, a denial, or policy | Decision 3.6; open decision D4 |
| An omitted guard event shipping skills and MCP without the guard | Decision 3.8; open decisions D2 and D3 |
| 1.1 packages loading before authored hooks are wired, shipping skills and MCP without their hooks | Decision 2; open decision D1; the phase table under Consequences |
| A handler failure or a dispatcher failure that fails open | Decision 3.7; open decision D3 |
| Portable handler work after a TypeScript `block` or `requestApproval`, pushing the dispatcher past a native deadline that fails open | Decision 3.4; open decision D5 |
| A missing tool profile silently skipping a filtered guard, if PR #97 lands | Decision 3.5; open decision D7 |

## Decision (proposed)

1. **Nothing reads 1.1 before 1.1.0 is published.** "Published" means a tagged release of
   the spec repository whose `spec/1.1.0.md` no longer says Working Draft. Until then
   there are three diagnostics, with distinct messages:
   - **A 1.1.0 `plugin.json` identifier.** HN503 rejects the package, as today and as §5.2
     requires. The message changes: "plugin.json targets Agent Plugins 1.1.0, an
     unpublished Working Draft that this version of Hooknostic does not read; target
     1.0.0."
   - **A 1.1.0 `mcp.json` identifier in a 1.0 package.** MCP is disabled, and nothing else
     is (1.0 §7.2.2 and §10.1, unchanged in 1.1). The issue stays MCP-scoped, and
     `onInvalid` governs it as now. The message says the versions differ and that 1.1.0
     is an unpublished draft.
   - **A root `hooks.json` with the 1.1.0 hooks identifier in a 1.0 package.** The
     message: "Hooknostic does not wire root `hooks.json` as portable hooks in an Agent
     Plugins 1.0 package."
     - The package is valid 1.0, so the advisory is deliberately nonfatal. It must be
       raised outside the loader's skip-and-warn path, because `onInvalid` promotes every
       loader warning (`core/src/agent-plugin.ts:50`).
     - It does not say "nothing runs the file". The Codex projection points Codex at the
       file when the package's `com.openai` extension names it. What Codex does with a
       portable document in that place is uncaptured.

   Projectors keep emitting 1.0 manifests. The reasons for waiting:
   - §10.1 protects only *published* identifiers, so *(inference)* a draft's can change.
   - PR #94 would move the failure boundary that the loader and the build policy encode.
   - Consumers commit build output (ADR-0006).
2. **After publication, 1.0 and 1.1 are read side by side.** `$schema` selects the rules,
   and neither version is mapped onto the other (§5.2).
   - **Loader changes:**
     - the three manifest fields;
     - a fatal non-object `extensions` or namespace value in the manifest;
     - per-server and per-handler `extensions`;
     - the version match across `mcp.json` and `hooks.json`.
   - **`assets/`.** A non-icon file there breaks a rule that binds authors, not clients.
     Whether Hooknostic reports it as invalid input or ignores it as a client would is
     open decision D10.
   - **Presentation.** How each projector presents `displayName`, the policy URLs and the
     icon is per-adapter evidence work. PR #96's description of Claude and Codex field
     names is not a capture.
   - **Hooks before decision 3 ships.** Reading 1.1 (phase 1) comes before wiring authored
     hooks (phase 2). In between, a 1.1 package whose `hooks.json` configures any
     handler, or is invalid, fails the build with an explicit error.
     - The error says that portable hooks are not yet delivered.
     - Neither `onUnsupported: "warn"` nor `components.accept` relaxes it. The usual
       unsupported-component path would let a build ship the package's skills and MCP
       without the guard its hooks provide.
     - A package with no `hooks.json`, or with `"hooks": {}`, builds normally.
     - The alternative is to keep phase 1 internal until phase 2 ships. That is open
       decision D1.
3. **The first hook feature consumes an author's `hooks.json`.**
   1. **Ratings and conformance.** Each configured event gets a component cell:
      `agent-plugin.hooks.session-start`, `.user-prompt-submit`, `.pre-tool-use`,
      `.post-tool-use` and `.stop`.
      - A cell reports *projection*, not conformance.
      - §11.1 item 6 makes hooks support all five events. No target is described as 1.1
        hooks-conformant unless every event is delivered, and every event has the evidence
        in 3.2, same input and cross-plugin merge included.
      - The build report records whether a package's configured events were all
        delivered.
      - Whether a partial delivery may ship is open decision D2.
      - The ids are public vocabulary, so `CONTRIBUTING.md` requires an issue first
        (open decision D13).
   2. **What a rating needs.** A cell is rated from evidence of the whole event contract,
      not only from existing capability ratings or a marker that fired. It needs:
      - **Timing.** When the event fires: before the first root model request, before the
        prompt is processed, after the tool's name and input are known and before
        discretionary permission, before the agent continues from the result, or at the
        response boundary.
      - **Coverage.** Root and subagent calls where 1.1 requires them.
      - **Fields.** An absolute `cwd`, a `session_id` that names the root session, and
        `tool_use_id` paired and unique across `PreToolUse` and `PostToolUse`.
      - **The executed call.** In `PostToolUse`, the input actually dispatched and the
        completed result returned to the agent.
      - **Native capabilities** for every result the event admits. A handler declares
        nothing in advance, so all of them must be covered.
      - **Same input and cross-plugin merge.** §7.3.3 requires two things across all
        enabled plugins: every eligible handler gets the same input, and the event's
        combination rules hold.
        - Within one projected plugin the dispatcher controls both.
        - Across plugins, each projection is its own native hook. The harness then decides
          whether plugin B's handlers see plugin A's rewrite, and whether A's deny beats
          B's allow.

        Both must be captured before a cell is `exact` or a delivery is called conforming.
        A rationale that names the gap does not substitute for that evidence. Until both
        are captured, the cell is at most `approximate`, and its rationale says the
        harness's own merge applies when more than one plugin with hooks is enabled.
        *(Proposal.)* `emulated` would claim that Hooknostic implements the behaviour, and
        across plugins it is the harness that does.

      **Missing fields and state.**
      - **Ids.** A required field the decoder does not produce, such as `session_id` or
        `tool_use_id`, makes the event `unsupported` on that harness. Hooknostic does not
        invent ids (`events.ts`).
      - **State.** A new-session test or `continuation_active` needs memory of earlier
        events. That is not ruled out categorically.
        - ADR-0002 keeps authored hooks and the portable contract stateless.
        - Adapters may keep captured bookkeeping. ADR-0027 records OpenCode adapters that
          buffer streamed events and remember a prompt's message id, to produce fields at
          `emulated`.
        - On command-hook harnesses every invocation is a fresh process, so bookkeeping
          there would need persistence. No record has decided that, and ADR-0002 sets the
          bar for any storage.
        - So such a test is `emulated` where a captured adapter mechanism supplies it, and
          the event is `unsupported` where none does.
   3. **Mechanism.** The generated runtime does the client's part at run time:
      1. Decode the native event.
      2. Build the 1.1 input.
      3. Launch each handler.
      4. Parse its result as §7.3.3 specifies.
      5. Reduce the results (3.4) and encode them natively.

      Further requirements:
      - **Package-only builds.** A package with `hooks.json` and no TypeScript `entry`
        needs a runtime bundled anyway, because `build.ts:1436` currently gates bundling
        on `entry`.
      - **Launching.** Handlers launch in the exec form (`command` + `args`, no shell),
        in the plugin root. `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` are expanded in `args`
        only.
      - **Containment.** The resolved `./` command must stay inside the root, checked
        after symlinks, or the handler is invalid (§4.1).
      - **Executable modes.** Modes are preserved as ADR-0013 declares them. On Windows a
        `.cmd` or `.bat` handler may go through its interpreter (§7.3.1).
      - **`PLUGIN_DATA`.** Every handler needs a writable, persistent directory dedicated
        to the plugin instance (§9.1). Who owns it is open decision D8.
      - **Project delivery.** Whether it is in scope is also open decision D8.
      - **Spawning.** The build itself never launches a hook handler. It still runs
        materialize providers (ADR-0017), as today.
      - **Resolution.** A bare command resolves through the host's executable search when
        the handler runs. Only a `./` command can be checked at build time.
      - **Level.** `emulated` at best, by ADR-0011's tenth-amendment criterion, and capped
        by 3.2.
      - **A harness running 1.1 itself.** Such a harness is a candidate for passthrough,
        and its projector then stops translating (ADR-0033). Native execution alone does
        not earn `exact`.
        - A passthrough cell is `exact` only with the evidence in 3.2 captured on that
          harness, same input and cross-plugin merge included.
        - Otherwise the cell carries the gaps found, and a departure from the draft is a
          deviation (ADR-0019).
   4. **Event-specific reducers.** On this path, results are not composed by ADR-0005's
      "first terminal wins" alone.
      - **`UserPromptSubmit`.** If any portable `deny` or TypeScript `block` occurs, encode
        the denial only. Drop every context addition from that occurrence, TypeScript or
        portable, because §7.3.5 forbids delivering it. At least one reason reaches the
        submitter. They are joined, which §7.3.5 permits.
      - **`Stop`.** If continuation is requested, every successful `continue` reason and
        any TypeScript `preventStop` reason are joined into the continuation (§7.3.8).
      - **`SessionStart`, `UserPromptSubmit` and `PostToolUse` context.** §7.3.4, §7.3.5
        and §7.3.7 require every successful `additional_context` to be included.
        `runtime.contextCharLimit` truncates context today. It is reported as HN103
        (`runtime/src/dispatch.ts:360–388`), but truncating still breaks "every". Whether
        authored context is exempt from that cap is open decision D6. A harness's own
        limit is a client model-input limit, which §7.3.5 allows; it is recorded in the
        cell's rationale once captured.
      - **After a TypeScript terminal effect.** Running portable handlers after a
        TypeScript `block` or `requestApproval` adds work inside the same native deadline.
        Where a native timeout fails open, that work can erase the block. A timed-out
        `PreToolUse` on Codex ran a denied call (ADR-0039). Whether those handlers run is
        open decision D5. The recommendation is that they do not. Running them would need
        a capture that matches the target, the event, the terminal outcome (`block` or
        `requestApproval`) and the failure mode, and shows that the outcome survives.
      - **TypeScript-only dispatches** keep their present composition. Whether a prompt
        block should also drop earlier context there is a separate question.
   5. **Tool events and profiles.**
      - **The error path.** `PostToolUse` maps to `tool.after`, and to `tool.error` only
        where a capture shows the error event carries a completed failure result.
        Context on that path uses `tool.error.context.add`, rated separately.
      - **Emitting a profile** needs captured evidence of the tool's operation and input,
        and for `PostToolUse` its result. `ToolKind` and existing views are not enough.
      - **Shell results.** A shell `PostToolUse` profile is omitted unless an exit code
        is captured.
      - **When a profile is required.** Determining whether a profile applies is a
        SHOULD. Once the runtime has determined that one applies, including it is a MUST
        (§7.3.6). Where the runtime holds the captured evidence described above for a
        call, it has made that determination, and must emit the profile.
      - **When a profile is missing.** A call whose applicability the runtime cannot
        determine carries no profile. That is not a shortfall, as with views under
        ADR-0026.
      - **If PR #97 lands.** A missing profile then also decides whether a filtered
        handler runs at all. A guard filtered to `shell` would silently not run on a shell
        call the runtime could not profile. That is open decision D7.
   6. **`allow`.** No public `allow()` effect is added. By default a portable `allow` is
      treated as no opinion: the harness's normal permission flow applies, and the
      `pre-tool-use` cell is `approximate`. This never weakens a guarantee; at worst the
      user is asked where the draft says not to ask.

      Encoding `allow` natively (open decision D4) would require all of these:
      - **The call it was shown.** A capture shows the native allow applies only to the
        call the portable handlers saw, and that a later change re-opens permission, as
        PR #102 proposes.
        - Codex already expresses a TypeScript rewrite as `permissionDecision: "allow"`
          plus `updatedInput` (`adapter-codex/src/apply.ts:62–66`).
        - So on Codex, approval and rewrite already share one channel.
      - **No override.** A capture shows the native allow overrides no denial, policy or
        sandbox, and no other hook's approval request.
      - **Precedence inside the dispatch.** Any `deny` or `block` wins, then
        `requestApproval`, then `allow`, then no opinion. A portable `allow` is never
        encoded when a TypeScript hook requested approval or blocked.
   7. **Failure and fail-closed.**
      - **Invocation failures.** A handler that cannot launch, exceeds a limit, exits
        nonzero or prints invalid output has a failed invocation, and contributes nothing
        (§7.3.2 item 5). `runtime.onHookError: "block"` turns that into a denial for
        `UserPromptSubmit` and `PreToolUse` only.
      - **Resolution failures.** A command that cannot be resolved is not an invocation
        failure under the current draft. The handler is invalid and skipped (§7.3.2
        item 4), so no failure policy applies, and a guard whose command is missing simply
        does not run.
        - The build would check a `./` command, making a missing one invalid input under
          `onInvalid`.
        - A bare name resolves only on the user's host when the handler runs. Whether that
          failure counts as an invocation failure before PR #94 lands is open decision
          D3(e).
      - **If PR #94 lands.** It reclassifies resolution failure as an invocation failure.
        A handler's own `onFailure: "block"` then denies on any of these failures, and no
        `allow` overrides it.
      - **Failures outside the handler.** These come in four modes. Evidence for one mode
        says nothing about another.
        - **Internal errors that the shim catches.** Every shim catches Hooknostic's own
          internal errors and fails open by design: in-process shims swallow them, and
          command shims still exit 0 (`docs/design.md` §10.3). The host's own failure
          policy is therefore never reached for these.
        - **Host callback throws, on in-process harnesses.** On OpenCode v2 (2.0.17 and
          2.2.7), a plugin callback that throws an ordinary `Error` fails closed at tool
          `execute.before`, at session `prompt` and at permission `evaluate`. It is
          dropped at `title` and in the event subscription
          (`.capture/opencode-v2-plugin-throw`).
          - The v2 shim catches its own internal errors precisely so that a Hooknostic
            defect does not become a block. It throws only deliberate blocks (#180).
          - So this capture establishes what a throw does. It says nothing about
            timeouts, and no capture establishes whether OpenCode bounds how long a
            callback may run.
        - **Errored hook commands, on command-hook harnesses.** This is a dispatcher
          process that exits nonzero or never runs properly, for example when `node` is
          missing. On Copilot an errored `preToolUse` command fails closed
          (`.capture/copilot`). That capture is of an errored command, not a timeout.
        - **Native command timeouts.** On Codex a timed-out `PreToolUse` fails open, and
          a denied call ran (`.capture/codex-hook-failure`, ADR-0039). The same capture
          saw `UserPromptSubmit` time out, but recorded the outcome only for
          `PreToolUse`. No capture establishes timeout behaviour on Claude, Copilot or Pi.
      - **What a cell may claim.** A cell claims a fail-closed handler only where, on that
        event, a capture covers each failure mode that can occur there and shows that it
        blocks. How to rate the remaining gap, and whether internal errors should block
        for such a handler, is open decision D3.
   8. **Shortfalls, under ADR-0022's classes.**
      - **Undeliverable events.** A configured event the harness cannot deliver is
        `unsupported`, and is omitted under `onUnsupported` (default error).
      - **Guard events.** Omitting a `PreToolUse` or `UserPromptSubmit` handler ships
        skills and MCP without that check. Whether it may be omitted at all, by
        `onUnsupported: "warn"` or by a named acceptance (ADR-0031), is open decisions
        D2 and D3.
      - **Below `exact`.** Delivery below `exact` falls under `compatibility.minimum`.
      - **Deviations.** A harness running 1.1 natively but departing from it has a
        deviation (ADR-0019).
      - **Degradations.** A handler the projection emits but cannot deliver as authored is
        a degradation, declared from the capture that requires it.
      - **Invalid configuration.** An invalid `hooks.json` is invalid input under
        `onInvalid`. If PR #94 lands, a 1.1 client rejects the whole plugin for it. The
        build must then fail the target, not ship the other components, whatever
        `onInvalid` says (open decision D3).
   9. **The source document.** The source `hooks.json` is consumed like `mcp.json` and
      never copied into a projection as inert content. For 1.1 packages only, this retires
      ADR-0011's thirteenth-amendment reasoning about a root `hooks.json`.
4. **Emitting a portable `hooks.json` waits for a captured harness.**
   - **No target for the spec alone.** The provenance ladder has no rung for a matrix read
     from a specification (open decision D12).
   - **Per adapter.** A projector may deliver the dispatcher through a 1.1 `hooks.json`
     once a harness is captured running one from a package. In that delivery:
     - **Capabilities and fields.** The capabilities in the effects table are
       `unsupported`. The build resolves every declared capability and field (ADR-0027)
       against that delivery *before* choosing it. A build whose hooks need anything the
       portable channel lacks keeps the native channel.
     - **The manifest.** The output's manifest must then declare 1.1, because §10.1
       requires matching versions. The whole projection then has to meet 1.1.
     - **Mixed hooks.** A package may carry both authored portable handlers and
       TypeScript hooks that need the native channel. Whether the authored handlers then
       run through the harness's own 1.1 support or through the dispatcher is open
       decision D9. One harness is never given the same hooks twice (ADR-0033).
   - **The generated handler.** It would be
     `{ "command": "node", "args": ["${PLUGIN_ROOT}/…/hooknostic.mjs"] }`, the exec form
     §7.3.1 requires. That is the form Codex's native route failed (ADR-0011 eighth
     amendment).
5. **The Codex collisions, for a 1.1 package:**
   - **Root `hooks.json`.**
     - The copy loop strips the portable document, as it strips `plugin.json` and
       `mcp.json`. The generated native document stays at root `hooks.json`.
     - Stripping creates a new risk. Once the source file is gone, the copied file no
       longer suppresses the generated document. An authored `com.openai` `hooks` path that
       names `./hooks.json` would then be folded into the generated document by
       `appendHookSource`, or would dangle when nothing is generated. Today the same
       package fails the build on the collision instead.
     - So in a 1.1 package that reference is rejected as an error naming the path. That
       root file is the portable component, and a native hooks document belongs at another
       path.
     - Whether to migrate the reference instead is open decision D11.
     - 1.0 packages keep today's behaviour.
   - **`assets/`.**
     - A hoisted `com.openai/assets/` file is still refused when it collides with
       anything the projection ships or generates. That includes case-folded and
       ancestor collisions, and it is reported as HN205 as today.
     - The projection never chooses between the portable icon and OpenAI's.
     - The portable icon is copied unchanged and not rated until a capture shows a
       harness displaying it, or a projector translates it into a native field.
     - *(inference)* The output's own `assets/` is native, because §4.3 binds Agent
       Plugins packages and the output is not one.
6. **Upstream feedback is the owner's call (open decision D14). Nothing has been sent.**
   Candidate points, each with its evidence:
   - A portable input-rewrite result, at least for the shell profile (ADR-0007). PR #102
     is adjacent.
   - A portable approval-request result for `PreToolUse`. `FUTURE_CONSIDERATIONS.md`
     covers plugin permission and approval UX, such as consent and MCP server approval,
     but not a hook result.
   - An optional `dialect` in the shell profile, where absence means unknown (ADR-0029).
   - Optional server identity in the `mcp` profile (ADR-0032).
   - Whether capture-backed classification satisfies §7.3.6's tool-name rule.
   - Base directories for absolute `file.*` paths (ADR-0026 decision 3).
   - A user-notice result. At session start four of six harnesses had a channel for one
     (ADR-0036).
   - A per-handler timeout hint (ADR-0039).
   - Evidence for PR #94, where a timed-out guard ran a denied call on Codex (ADR-0039).
     And for PR #97, where Hooknostic has precedent (`ToolMatch.kind`).
   - Evidence on `Stop` omitting the last message.
     - Claude and Codex send it natively.
     - OpenCode's stop events do not. Its decoders first left it absent by accident, and
       ADR-0027 now emulates it on both generations: from the session's messages on 1.x,
       and from buffered text events on 2.x.
     - That supports the draft's reason, that clients do not expose it consistently, and
       also shows it can be derived.

## Open decisions for the owner

Each states the trade-off and a recommendation. None is decided by this record.

- **D1. When to read 1.1.**
  - Options: wait for the tagged 1.1.0 release, or offer an earlier experimental option.
  - Recommendation: wait.
  - Trade-off: authors who want early 1.1 packages wait longer. An option would bind
    Hooknostic to text that #94 and #102 may still change.
  - After publication, phase 1 can ship publicly with decision 2's hooks error, or stay
    internal until phase 2 ships.
    - Recommendation: ship it with the error. Hookless 1.1 packages then build, and a
      package with hooks cannot ship without them.
    - Trade-off: authors with hooks get an error rather than a quiet wait.
- **D2. Partial delivery.**
  - The question: may a target ship when some of the package's configured events cannot
    be delivered?
  - Shipping a partial delivery serves packages whose events are independent. Refusing
    it honours §11.1's all-five rule and authors who rely on events working together,
    such as a `SessionStart` that initializes state a `PreToolUse` guard reads.
  - Recommendation: configured guard events (`PreToolUse`, `UserPromptSubmit`) are never
    omitted silently, and other events follow `onUnsupported` and ADR-0031. "Silently"
    still has to be defined; D3 decides whether an omission can be accepted.
  - Whatever is decided, a partial delivery is never described as conforming. A full
    delivery is described as conforming only with the evidence in decision 3.2, same
    input and cross-plugin merge included.
- **D3. Fail-closed handlers.**
  - **(a) Invalid configuration.** If PR #94 lands, should an invalid `hooks.json` fail
    the whole target regardless of `onInvalid`? Recommendation: yes. Otherwise skills and
    MCP ship without the guard #94 protects.
  - **(b) Guard handlers.** Should a `PreToolUse` or `UserPromptSubmit` handler with
    `onFailure: "block"` be impossible to omit or accept by id? Recommendation: yes.
  - **(c) Failures outside the handler that fail open.** On a harness where such a
    failure fails open, as a native timeout does on Codex, is a fail-closed handler
    `approximate`, and so shipped with the gap stated, or `unsupported`, failing the
    target?
    - Trade-off: `approximate` keeps Codex usable, and gives the same guarantee
      `onHookError: "block"` has there today. `unsupported` refuses to imply a guarantee
      the harness breaks.
  - **(d) Internal errors.** Should Hooknostic's internal errors block for such a
    handler? That would depart from the fail-open rule in `docs/design.md` §10.3.
    - Trade-off: blocking keeps the author's guarantee, but a Hooknostic defect then
      denies every call.
  - **(e) Resolution failures before PR #94.**
    - The current draft skips a handler whose command cannot be resolved (§7.3.2 item 4).
      A bare name found missing on the user's host would then simply not run.
    - Should `onHookError: "block"` treat that as a failure and deny?
    - Recommendation: yes. It is stricter than the draft only where the author asked for
      blocking, so it cannot weaken a guarantee. It departs from the draft's skip, so the
      cell states it.
- **D4. Native `allow`.**
  - Options: encode it where the conditions in decision 3.6 are captured, or treat it as
    no opinion everywhere.
  - Recommendation: no opinion until those captures exist.
  - Trade-off: extra prompts against the risk of an approval surviving a change to the
    call.
- **D5. Composition after a TypeScript terminal effect.**
  - The question: do portable handlers still run after a TypeScript `block` or
    `requestApproval`?
  - **Running them.** §7.3.3 asks for every eligible handler to be invoked. But the work
    runs inside the same native deadline.
    - Where a native timeout fails open, a dispatcher pushed past its deadline loses the
      TypeScript block. ADR-0039 records exactly that on Codex: a timed-out `PreToolUse`
      is non-blocking, and the denied call ran (`.capture/codex-hook-failure`).
    - Sizing the deadline to include the handlers' budgets does not settle it. ADR-0039
      saw start-up alone take 1.5–2.0 s under contention.
  - **Skipping them** keeps the block. It departs from §7.3.3: handlers with side effects,
    such as an audit log, do not see the call. A cell that skips is never `exact` or
    conforming.
  - Recommendation: skip them. Running them is enabled per target only by a capture that
    matches all three of the following.
    - **The outcome.** For `block`, the capture shows the call or prompt is still
      prevented. For `requestApproval`, it shows the user is still asked. A failure that
      blocks is not enough for `requestApproval`, because it replaces the user's choice
      with a denial.
    - **The event.** `tool.before` and `prompt.before` are separate native events with
      separate failure policies, so evidence on one does not cover the other.
      `requestApproval` exists only on `tool.before`.
    - **The failure mode.** The added work makes a native timeout, or a host bound on a
      callback, more likely. A capture of an errored command or a thrown callback says
      nothing about a timeout.
  - What exists today enables nothing:
    - **Codex.** A timed-out `PreToolUse` fails open (`.capture/codex-hook-failure`).
    - **Copilot.** An errored `preToolUse` command fails closed (`.capture/copilot`).
      That is an errored command, not a timeout.
    - **OpenCode v2.** A thrown callback fails closed at tool `execute.before` and at
      session `prompt` (`.capture/opencode-v2-plugin-throw`). That is a throw, not a
      timeout.
    - **`requestApproval`.** No capture on any harness shows it surviving any failure.
  - Order: when no TypeScript terminal effect occurred, TypeScript hooks run first, so
    portable handlers see any rewrite. PR #102 permits this order but does not require
    it, so this is Hooknostic's choice.
- **D6. The context cap.**
  - Options: exempt authored `additional_context` from `runtime.contextCharLimit`, or keep
    the cap and rate the cell below `exact` with HN103 as evidence.
  - Recommendation: exempt it, and rely on the harness's own limit.
- **D7. Profile filters (PR #97).**
  - If the filter lands, a missing profile skips a filtered handler.
  - Options: fail the build for a filtered handler whose profile coverage is not
    captured on a target, or report it.
  - Recommendation: fail for `PreToolUse` filters and report the others.
- **D8. `PLUGIN_DATA`, and project delivery.**
  - The question: does a handler get the same directory as the plugin's MCP servers?
    That is Claude's `CLAUDE_PLUGIN_DATA`, and the launcher's
    `~/.hooknostic/plugin-data/<name>/` on Codex and OpenCode.
  - Recommendation: one directory per plugin instance, shared, as §9.1 implies. Hand over
    to the harness when it sets the variable, as the MCP launcher does.
  - This needs its own record. ADR-0020 deferred `PLUGIN_DATA` for TypeScript hooks on
    ADR-0002 grounds. Here it is an environment variable for an author's process, not a
    Hooknostic storage API, but the concurrency concern remains.
  - Project delivery has no installed instance. Recommendation: package delivery only,
    at first.
- **D9. Mixed hooks on a harness that reads 1.1.**
  - Options: authored portable handlers go through the harness's 1.1 support (`exact`)
    while TypeScript hooks use the native channel, or everything goes through one
    dispatcher (`emulated`, but with ADR-0003 composition).
  - Recommendation: decide when such a harness exists.
- **D10. Non-icon files in `assets/`.**
  - Options: invalid input under `onInvalid`, which is stricter author validation and
    fixable by the author (ADR-0022), or warn and copy them inert, as a client would
    ignore them.
  - Recommendation: invalid input.
- **D11. Codex references to the portable `hooks.json`.**
  - Options: reject an authored `com.openai` `hooks` path that names it, as proposed, or
    migrate it with a diagnostic.
  - Recommendation: reject. A migration would guess whether the author meant the portable
    handlers or a native document.
- **D12. A target for the spec alone.**
  - Is one ever in scope? It would need a new provenance rung, and so a record of its own.
  - Recommendation: no, until a harness is captured.
- **D13. Component ids.**
  - One id per event, or a single `agent-plugin.hooks`?
  - Recommendation: one per event, because support differs per event.
- **D14. Upstream feedback.**
  - Should it be sent, which points, and before or after 1.1.0 is published?
  - This is the owner's call.

## Alternatives considered

- **Read the draft now.** Rejected. PR #94 would move a failure boundary, and a build that
  reads a draft has to be migrated when the draft changes.
- **Treat 1.1 as compatible with 1.0.** Rejected. §5.2 permits a mapping only between
  compatible versions, and `extensions` and `assets/` mean different things in each.
- **Emit before consuming.** Rejected. Emitting needs a harness that reads the output, and
  none has been observed. Consuming needs only harnesses Hooknostic already captures.
  Every 1.1 result except `allow` maps to an existing capability, although decision 3.2
  requires more evidence than those ratings.
- **Pass the author's `hooks.json` through and rely on the harness.** Rejected while no
  harness is known to read it.
  - `unsupported` means the component must not reach the harness (ADR-0011 second
    amendment).
  - A package whose hooks nothing runs is what ADR-0011's fourth amendment made an HN301
    error for generated hooks.
- **Register each authored handler as its own native hook.** Rejected. The handler would
  see the harness's payload, not the portable one, and ADR-0003's single dispatcher would
  be bypassed.
- **Move Codex's generated document off the root.** Rejected for now. The path is
  uncaptured for the generated document, the committed example would change, and
  stripping the portable document already resolves the collision.

## Consequences

- **Phases, and the decisions that gate each:**

  | Phase | Work | Gated by |
  | --- | --- | --- |
  | 0. On acceptance | The three diagnostics in decision 1. | Acceptance only |
  | 1. After 1.1.0 is published | Reading 1.1 packages side by side: the loader changes in decision 2. Until phase 2 ships, a 1.1 package that configures portable hooks fails with an error that neither `onUnsupported` nor `components.accept` relaxes (decision 2), unless phase 1 stays internal. | D1, D10 |
  | 2. Consuming authored hooks | Runtime bundling for package-only builds, the subprocess contract, the reducers, the component ids after an issue, the per-projector captures in decisions 3.2 and 3.7, playback scenarios (ADR-0010), and the Codex copy-loop and reference changes. | D2–D8, D11, D13 |
  | 3. Emitting a portable `hooks.json` | Per-adapter delivery, in decision 4. | D9, D12, and a harness captured running a 1.1 `hooks.json` |
  | Any time | Upstream feedback. | D14 |

- **The default minimum.** Until the cross-plugin evidence in decision 3.2 is captured,
  cells are at most `approximate`. Under the default `compatibility.minimum` of
  `emulated`, a build that consumes authored hooks then fails until those captures exist
  or the author lowers the minimum. That is intended.
- **Vocabulary.** The capability vocabulary does not change. Reducers specific to the 1.1
  path are added to the runtime.
- **Scope.** Hooknostic remains a compiler. The build launches no hook handler, and the
  generated runtime meets client obligations when the hook runs.
- **Handover.** A harness that implements 1.1 itself becomes a candidate for passthrough,
  and its translation is removed, as the MCP launcher hands over (ADR-0011 tenth
  amendment). Its cells reach `exact` only when the evidence in decision 3.2 is captured
  on it, same input and cross-plugin merge included. Native execution alone does not
  earn `exact`.

## Source notes

Upstream history, read 2026-12-08 from `agentplugins/agent-plugins-spec`:

- **1.0.0.** Tag `v1.0.0`, from PR #33 (merged 2026-07-27). The repository has no GitHub
  release objects. PR #65 opened the 1.1.0 working draft on 2026-08-19.
- **Portable hooks.**
  [PR #89](https://github.com/agentplugins/agent-plugins-spec/pull/89) merged on
  2026-11-13 (`465e0466`). One reviewer first requested changes, proposing hooks as a
  separate specification, then approved. The PR's question about fail-closed handlers
  moved to #94. Its editor deferred per-handler timeouts in the discussion.
- **Publisher policy URLs.**
  [PR #96](https://github.com/agentplugins/agent-plugins-spec/pull/96) merged on
  2026-12-01 (`af903abd`).
- **Extensions defined by independent parties.**
  [PR #99](https://github.com/agentplugins/agent-plugins-spec/pull/99) merged on
  2026-12-04 (`12a568ab`).
- **Earlier 1.1 changes:**
  - #66, `displayName` and icons (2026-11-06);
  - #85, per-server MCP `extensions` (2026-11-06);
  - #82, malformed extensions become fatal (2026-11-06);
  - #79 and #80, name and `cwd` patterns rewritten for RE2 validators (2026-11-14).
- **`FUTURE_CONSIDERATIONS.md`** lists permission and approval UX for plugins, and
  platform-specific subprocess selection.

Open PRs against the 1.1 hooks text, as of 2026-12-08:

| PR | What it would change |
| --- | --- |
| [#94](https://github.com/agentplugins/agent-plugins-spec/pull/94) | Adds a per-handler `onFailure: "block"` for `PreToolUse` and `UserPromptSubmit`. It covers launch, timeout, output-limit, exit and output failures, and executable-resolution failures, which it moves from a skipped handler (§7.3.2 item 4) to an invocation failure. It also rejects the whole plugin when its hooks configuration is invalid; the PR itself lists that rule as an open question. |
| [#97](https://github.com/agentplugins/agent-plugins-spec/pull/97) | Adds a `toolProfiles` filter, applied before a handler starts. |
| [#102](https://github.com/agentplugins/agent-plugins-spec/pull/102) | Permits (MAY), without requiring any order, native input rewrites before `PreToolUse`. Says an `allow` SHOULD NOT cover a call changed afterwards; whether that should be a MUST is an open question in the PR. |
| [#103](https://github.com/agentplugins/agent-plugins-spec/pull/103) | Adds an optional `agent_id` for subagent events. |
| [#104](https://github.com/agentplugins/agent-plugins-spec/pull/104) | Defines the MCP `PostToolUse` result as the one returned to the agent. |
| #98 | Editorial changes only. |
