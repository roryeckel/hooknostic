# ADR-0042: Read and write Agent Plugins 1.1 hooks

## Status

**Proposed, 2026-12-19.** This is a replacement proposal for the
pre-publication draft of 0042. The examples describe a proposed API.
The design direction is to support both directions, offer an export with
no agent named as well as checked agent builds, and include applicable
TypeScript hooks by default, failing export on required gaps. Use
`format: "agent-plugins"`, optional `checkAgainst` and a protocol identity
for generated commands. Native translation requires evidence of equivalent
behavior. The remaining review points are at the end.

## Why two targets?

An author distributing a plugin needs an answer to “Can this package
express my hooks?” Someone installing it needs a second answer to “Will
this agent run them?” Even a conforming client may omit hooks entirely.
[Agent Plugins 1.1.0](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md)
§11 requires all five events of a client claiming hooks support. A package
can contain just one. A compiler can check that package without claiming
to be a conforming client.

The difference is observable. In the
[Windows prompt probe](../../.capture/agent-plugins-1.1/README.md), Copilot
CLI 1.0.127 sent every prompt through, even those the portable hooks
should have denied. Versions 1.0.128 and 1.0.129 ran `UserPromptSubmit`
commands within and across plugins and honored the denials. Codex CLI
0.179.0 and 0.180.0-alpha.8 accepted a bare 1.0 manifest through the local
marketplace and rejected the same manifest with only the schema URL changed
to 1.1. Native controls worked on every build. These observations cover
only the tested versions, delivery routes and prompt event.

This extends [native projection](0011-agent-plugin-native-projection.md)
with a standard package output. The source tree stays read-only. The
[project scope](../../CONTRIBUTING.md#what-hooknostic-is) would need to
include that output before shipping.

## 1. What an author writes

```ts
import { defineConfig } from "@hooknostic/sdk";

export default defineConfig({
  entry: "./src/hooks.ts",
  components: { root: "./plugin" },
  targets: {
    portable: { format: "agent-plugins", specVersion: "1.1.0", output: "./dist/portable" },
    editor: { adapter: "example", version: "^3.0.0", delivery: "package", output: "./dist/editor" },
  },
});
```

`portable` and `editor` are arbitrary target names. `example` is an
illustrative adapter. `format` selects a second, strict member of the
target union in the SDK and its runtime schema. Its `specVersion` is an
exact supported release, independent of the plugin's own `version`. It
has no `adapter`, harness `version`, `delivery`, `npmName` or `skillNames`.
An ordinary target keeps its existing shape. Share target selection,
output collision checks, staging and the all-selected-targets transaction;
branch before `targetSpecFromConfig` and adapter lookup.

| Sources reaching the format target | What supplies the package |
| --- | --- |
| `entry` only | Derive `plugin.json` from `definePlugin` name, optional version and description. Reject an invalid portable name; never slugify it. |
| `components.root` only | Validate and project the package. No TypeScript evaluation, generated dispatcher or Node requirement of our own. |
| Both | Use the package manifest. Require matching names and nonconflicting versions; fill absent version or description from the entry. Compose the two hook sources below. |
| Neither | Configuration error. Direct project skills/MCP are not a package source. |

`components.targets` selects component sources, defaulting to all targets.
Omitting `portable` there still allows an entry-only export. Apply
`exclude` and `excludeFor` before discovery as in [ADR-0038](0038-per-target-component-exclusions.md).
Excluding `hooks.json` removes authored declarations, never generated ones.
Filtering out a referenced `./` executable while retaining its declaration
is an error. Do not infer files from opaque arguments.

Use the existing hook API. For example, if `./plugin` already declares a
prompt command, this adds a second, independent participant:

```ts
import { addContext, definePlugin, hook, updateShell } from "@hooknostic/sdk";

export default definePlugin({
  name: "release-notes",
  hooks: [
    hook("prompt.before", {
      id: "reminder",
      capabilities: { "context.add": "required" },
      run: ({ prompt }) => (prompt.startsWith("Release ") ? addContext("Check the changelog.") : undefined),
    }),
    hook("tool.before", {
      id: "verbose-tests",
      targets: { include: ["editor"] },
      match: { kind: "shell" },
      capabilities: { "input.replace": "required" },
      run: ({ tool }) => (tool.shell?.command === "run-tests" ? updateShell({ command: "run-tests -v" }) : undefined),
    }),
  ],
});
```

Apply `hookAppliesToTarget` to the **configured name**, at analysis,
registration, budget calculation and dispatch. Unscoped hooks apply to
both. `exclude: ["portable"]` would also scope the rewrite out. A selected
hook cannot silently disappear because another hook on its event works.
If an entry-only target ends up with zero applicable hooks, report that
explicitly and refuse an accidental empty export. A valid component-only
package may intentionally have no hooks.

### What the author gets

For an authored `node` command running `review.mjs` the export includes
that script, the 1.1 `plugin.json`, one self-contained runtime bundle and
this **one** root `hooks.json`:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.1.0/hooks.schema.json",
  "hooks": {
    "UserPromptSubmit": [
      { "command": "node", "args": ["${PLUGIN_ROOT}/review.mjs"] },
      { "command": "node", "args": ["${PLUGIN_ROOT}/runtime/hooknostic.mjs", "UserPromptSubmit"] }
    ]
  }
}
```

Keep authored array order, repeated declarations and handler extensions.
Append one generated command per applicable event, sharing the bundle.
Array position is for reproducible output; the standard promises no order.
Report `node` as an external executable and the runtime's minimum version.
Do not require a Hooknostic installation, package manager, build report or
custom extension to run or re-import the package.

### Selection, diagnostics and reports

- `check --target portable` checks representability and the planned tree.
  `build --target portable,editor` builds both or commits neither. Neither
  runs authored commands to discover what they do. Trusted entry evaluation
  and explicit materializers retain their existing contracts.
- `inspect portable` explains the protocol mapping, spec section, and what
  is conditional. Reject harness-only overrides. `doctor` reports format
  targets without probing an agent. `sync` and `verify` have no project
  placement for a format target. `dispatch --target portable` can test the
  TypeScript decision and encoded reply with constructed events; keep
  authored subprocess execution out of that command (ADR-0023). Reject
  unsupported simulations rather than fabricating missing event data.
- An ordinary `editor` build checks its **own output**. To check the exact
  portable directory, use `checkAgainst: ["editor"]` on the format
  target. References must name configured package targets. Check the same
  artifact against each referenced adapter's full requested range, using
  **only** evidence of direct standard consumption. No native fallback,
  re-scoping, rebuilding or implicitly selecting `editor` for output.
  A missing or insufficient route fails that check. Without this option,
  print `agent compatibility: not checked`.
- A format row cannot satisfy today's mandatory `adapter` and
  `requestedVersion` fields. Propose report schema 3 with discriminated
  target rows. Record source and emitted spec versions separately, target
  scope, event, hook id or source JSON pointer, requirements, mappings,
  delivered route, emitted paths, dependencies and unresolved assumptions.
  Keep checked clients' ratings, evidence, deviations and omissions separate
  from format results. Preserve schema 2 for builds using only the old model.

Example diagnostics if the rewrite loses its scope, a file guard is
added, or a requested agent check fails (wording illustrative):

```text
portable: verbose-tests requires tool.before.input.replace.
  PreToolUse has no rewrite result. Scope this hook to a native target.
portable: protect-env-files matches file.write and file.edit.
  file.modify can mix operations and tool_profile may be absent. Match all calls and handle unknowns, or scope the hook.
portable -> editor: hooks.json#/hooks/UserPromptSubmit/0
  No verified 1.1 package loader for the entire requested range.
```

## 2. What the format can guarantee

Use a versioned protocol table independent of `HarnessAdapter`. For each
selected declaration resolve **representable**, **conditional** (name the
condition), or **unrepresentable**. These are claims about the published
[wire contract](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/schemas/1.1.0/hooks.schema.json),
not new harness support levels or evidence that a client implements it.

| SDK event | 1.1 event and boundary | TypeScript result on the wire |
| --- | --- | --- |
| `session.start` | `SessionStart`: new root session, not resume | `addContext` → `additional_context` |
| `prompt.before` | `UserPromptSubmit`: new external submission, including empty text | `addContext` or `block` → context or `deny` with reason |
| `tool.before` | `PreToolUse`: pending, interceptable call after transformations | `block` → `deny` with reason |
| `tool.after` | `PostToolUse`: completed result, including a reported failure | `addContext`; preserve the native result as `output` |
| `turn.stop` | `Stop`: normal root response boundary eligible for continuation | `preventStop` → `continue` with reason |

Respect the event's scope, including mediated subagent submissions and
tool calls. `PostToolUse` is not a second `tool.error`; `Stop` is neither
`agent.stop` nor `session.end`. Preserve `continuation_active` in the wire
input; propose an optional `turn.stop.continuationActive` field before
enabling that mapping. It is not a continuation counter.

1. Observation is required. An absent event, unrepresentable required
   effect, unavailable declared field or unjustified required coverage
   fails the format target even under `onBelowMinimum: "warn"`. No
   `accept` entry makes a missing protocol channel exist. This includes
   input/output replacement, `updateShell`, `requestApproval`, pre-tool
   context, `blockContinuation` and notifications. A native target can
   still deliver these by its own evidence.
2. For an unavailable optional capability retain the hook, report the
   shortfall using `optionalUnavailable`, and have `ctx.capabilities.has`
   return false. In the generated dispatcher `level` describes the
   **encoding** only: `exact` for a faithful supported encoding,
   `unsupported` for a missing one. Never import a named client's ratings
   into those bytes. A returned unavailable effect follows HN401.
3. Map `session_id` to `session.id`, absolute agent `cwd` to `session.cwd`
   and `tool_use_id` to `correlation.toolCallId`. Do not invent a model,
   turn id, agent identity, `how`, `lastMessage` or `tool.cwd`. Keep
   the received object as `event.raw` and native `tool_name`, `tool_input`
   and `tool_result` verbatim. The wire input is not the agent's private
   native envelope. Format checks cover declared dependencies; arbitrary
   TypeScript, raw reads, environment use and side effects are not statically
   verified.
4. For a generated standard command, reserve `ctx.harness.id` and
   `event.harness.id` value `"agent-plugins"` to identify the **protocol**
   and use the wire event name for `nativeEvent`. Omit harness `version`.
    This is a compatibility convention for today's required id,
   not a detectable agent, registry entry, version or target selector.
   Native dispatch keeps its own id. Code requiring a particular agent
   belongs on that named target. Give a generated package `ctx.plugin.root`
   even for entry-only export, extending [ADR-0020](0020-hook-plugin-root.md).

### The guard that must not disappear

The example [`protect-env-files`](../../examples/agent-plugin/src/hooks.ts)
can refuse a write with unreadable paths **only if its matcher runs**.
A client may be unable to assign `tool_profile`. Mapping that call to
`other` and silently filtering it out would skip the guard before its
fallback. A valid `deny` encoding says nothing about that gap.

- Initially reject kind-filtered exports: the standard does not guarantee
  classification. An explicit `match.nativeName` can compare the exact
  opaque name, but is client-specific. Report that limitation for observers;
  refuse it for a portable guard. Require an unfiltered hook for coverage
  of unknown calls. No name-only inference.
- Propose a read-only `tool.profile` discriminated by `name`, with `input`
  and, after execution, `result`. Expose only recognized, validated
  profiles. Absent or unknown means no view, `kind: "other"`, and the
  original in `raw`. A hook can then inspect every call, choose to block
  an unclassified one, or deliberately observe only known profiles.
  Keep generic tool export gated on a review of that API and missing-profile
  behavior.
- `shell.input.command` supplies no native `commandKey`, dialect or
  write-back codec. `mcp.input.name` supplies no server. `file.read` names
  one absolute path; `file.modify` can combine write, edit, delete and
  move. Preserve every operation and both ends of a move, decide once for
  the whole call, and never pick a single kind from the first operation.
  Use `other` where the SDK lacks an unambiguous kind. Map a profile to an
  existing normalized view only when that view's full contract holds.
  Web profiles do not establish the native argument shape either.
- In the reverse direction a bridge emits a profile only from established
  semantics and complete data. Omit it if applicability cannot be
  determined. A path list alone cannot reconstruct file operations.
  Independently require proof of tool identity, actual input, result and
  pre/post correlation. Never derive a tool base directory from agent `cwd`.

## 3. What owns execution

Build one registration plan per target **before** writing files. Identify
an authored command by source package, event and array index, and an SDK
hook by id. Group the latter by event in declaration order. A source
occurrence gets one owner; identical authored entries at distinct indices
are two occurrences. Never deduplicate by command text.

| Output | TypeScript hooks | Authored 1.1 commands |
| --- | --- | --- |
| Standard package | One generated standard command per event | Independent entries in the same root file |
| Named native package, TypeScript alone | Existing native dispatcher | None |
| Named package with verified direct 1.1 execution | Prefer the native dispatcher for native features; use a standard group only when its semantics fit and its route is verified | Client owns the portable entries |
| Named package needing translation | Native dispatcher, with an adapter-owned integration point | A verified bridge launches each command; no discoverable portable registration remains |

The last two rows are conditional. Select a route that works over the
entire version range and delivery mode. Do not split a TypeScript chain
between routes. If interaction between the routes is unproved, including
duplicate discovery, reject the combination. A named build must report
which route it chose. A standard package re-imported without `entry`
is ordinary input: its bundled command is opaque. Never unpack it into
TypeScript hooks or register it twice. A new `entry` adds a new group;
reject a generated path collision rather than replacing the old bundle.

Inside a TypeScript group, [ADR-0003](0003-one-dispatcher-composition.md)
and [ADR-0005](0005-terminal-effects.md) still apply. A terminal effect
ends that chain. **Between** portable commands, §7.3.3 applies: invoke
every eligible handler across enabled plugins with the same event input,
independent of earlier decisions, and aggregate results. No ordering,
result chaining or shared in-memory state. A per-plugin bridge cannot by
itself guarantee cross-plugin semantics. Require a proven host aggregation
point or report the limitation; reject it for a required guarantee.

| Boundary | Merge rule |
| --- | --- |
| Session and completed tool | All successful contexts; a failed command contributes nothing and cannot itself stop progress. |
| Prompt | Any denial wins; expose a reason. If prevented, discard the submission and all its context, including for later turns. Otherwise include all successful contexts. |
| Pending tool | Any denial wins. An authored `allow` can satisfy discretionary permission only for the unchanged call, subject to other denials, policy, sandbox and intrinsic interaction. No decision leaves the normal flow intact. |
| Stop | All successful reasons request **one** continuation, subject to the client's permitted limits. A failure cannot cause continuation. |

Native transformations **must precede** `PreToolUse` (§7.3.6). A subsequent
change invalidates any earlier `allow`. A bridge must prove it sees the
final call before discretionary permission and can enforce the result.
An SDK `requestApproval` is not an `allow`. No new SDK allow effect is
needed to run authored commands. Where approval semantics are unverified,
do not auto-approve; report the shortfall and decline a faithful route.
A native terminal decision must survive the additional work, including
timeouts. If a bridge could lose a block or replace an approval prompt with
a denial, fail the mixed build rather than skipping eligible commands or
calling the route exact. Test each outcome, event and failure mode separately.

## 4. Load versions and write each file once

`@hooknostic/agent-plugin` owns offline, version-discriminated input,
inventory, issues and serialization. Pin the
[published schemas](https://github.com/agentplugins/agent-plugins-spec/tree/v1.1.0/schemas/1.1.0)
with provenance. The text controls where a schema is insufficient.

1. Select by exact canonical manifest `$schema`, never by plugin version,
   feature sniffing, range or network lookup. Report and ignore unknown
   top-level manifest keys; a different manifest violation rejects a 1.1
   package. Model 1.1's `displayName`, privacy and terms URLs, icon assets and
   per-server extensions as well as hooks. Preserve opaque extension
   objects, without interpreting unknown namespaces. Ignore unrecognized
   assets as a reader; reject nonconforming reserved paths on export.
2. Keep 1.0 behavior. A root `hooks.json` under 1.0 is **not** portable
   hook input. A 1.0 → 1.1 export can revalidate and reserialize compatible
   components, including MCP. Refuse a pre-existing ambiguous root hook
   file rather than activating, replacing or silently dropping it. Require
   explicit migration or exclusion. Never “repair” a mismatched 1.1 source
   by rewriting its identifiers first.
3. In 1.1, missing fixed locations are fine. An invalid or version-mismatched
   `hooks.json` disables that component; an unknown event or invalid array
   skips that member; a bad handler skips only that index. `hooks: {}` is
   valid, an empty event array is not. Retain valid siblings and report
   issues with original pointers. Apply MCP's independent failure boundaries.
   Keep the compiler's stricter escaping-link rejection (ADR-0011).
4. Loader recovery is distinct from permission to ship. Fail the build
   for invalid or undeliverable selected hook declarations,
   including command containment failures. A blanket warning policy must
   not ship the rest of a package without a guard. Exclude the source
   deliberately or fix it. Keep ordinary component policies for other items.
5. Check `./` commands against the contained final tree and canonical
   executable modes, including deferred materializer output. Bare names
   are external requirements, never resolved against the builder's PATH
   as proof of target availability. Arguments are opaque. Preserve files
   and declared modes, including runtime dependencies. Fail collisions
   with generated files or materializers. The standard promises no
   dependency installation. Flag unresolved `${HARNESS}` and `${SKILL_REF:…}`
   in skills per [ADR-0037](0037-skill-context-tokens.md); a format target
   supplies neither an agent name nor an invocation syntax.
6. One output owner writes each of `plugin.json`, `mcp.json`, `hooks.json`
   from validated data. Reserve these paths before copying loose files.
   All emitted **standard** documents must agree on one version. For
   example, the current Copilot projector writes a 1.0 manifest and
   serializes `source.mcp`; widening the loader alone would allow a
   mismatched pair. A downgrade must account for every lost 1.1 feature.
   Codex's native generator already owns root `hooks.json`; never merge
   the two grammars or let a native extension path alias the portable
   file. Reject ambiguity. Validate the complete staged tree again.

## 5. Runtime contract and failure policy

Share a protocol codec and result reducer between export and translation.
Keep native event timing and final application in the adapter. No compiler
dependency in the shim. Plan a runtime when there is a generated handler
**or** an authored command needs a bridge; today's `entryPath` check
alone misses component-only translation.

- **Generated command:** accept the expected event on stdin, check required
  data and ignore unknown additive properties recursively. Retain raw data.
  Write only the event's valid result on stdout, with diagnostics on stderr.
  No opinion is zero bytes, never `{}`. Validate nonempty text: skip empty
  context and reject unusable reasons through effect validation. Resolve
  reasonless `preventStop()` before claiming full support; inventing a
  continuation instruction changes behavior.
- **Hosting authored commands:** one fresh process each, one executable
  token and separate argv, no shell interpolation. Resolve `./` under the
  real plugin root and bare names by platform rules. Run there, expand
  only `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` in args, once, non-recursively.
  Pass one UTF-8 JSON object then EOF; drain both streams concurrently,
  bound resources, wait for exit, and clean up on cancellation or timeout.
  Accept only exit 0 with blank JSON whitespace or one valid result.
  Extra output, bad encoding, nonzero exit or timeout is a failure, never
  a decision. Keep child diagnostics separate from the host response.
- **State:** supply both reserved variables, overriding ambient equivalents.
  Data must be writable, dedicated to the installed instance, shared with
  its MCP processes and retained across updates. Capture lifecycle and
  isolation before claiming that route. A checkout, temporary directory
  or plugin name alone cannot supply this identity. Start with package
  delivery; refuse projected portable handlers on project targets until an
  instance contract exists. No new SDK state service.
- **Budgets:** keep the TypeScript per-handler timeout and context cap
  inside its group. Never clip other successful commands' contexts to
  spend that group's budget. A bridge needs explicit per-process time and
  output bounds, including a worst-case scheduling budget plus gathering
  and process allowance ([ADR-0039](0039-process-allowance.md)). A standard
  handler declaration has no timeout or `onFailure` key. An unknown host
  deadline is not a guaranteed budget.
- **Failures:** `runtime.onHookError` controls the SDK dispatcher per
  [design §10.3](../design.md#103-error-and-timeout-policy), including
  its separate rules for thrown handlers, timeouts, HN401, source loading
  and internal failures. It cannot control an external client's process
  policy. A failed authored invocation contributes no result. A client may
  additionally prevent a prompt or tool call on failure; never undo a
  successful denial. Report process-level fail-closed guarantees separately,
  and only with effect evidence. Do not infer them from a valid `deny`.

## 6. Checks before shipping

Give each authored event its own component id, e.g.
`agent-plugin.hooks.UserPromptSubmit`. An opaque authored command can
return **any** valid result for that event. A checked route must cover
them all; evidence for observation alone cannot license a guard. A known
TypeScript group can be checked against its declared subset. For named
targets keep the existing fidelity levels, evidence rules
([ADR-0043](0043-capability-evidence.md)), version intersections and
shortfall reporting. Distinguish direct, translated and unavailable
routes. Missing evidence never counts as a pass.

| Increment | Acceptance evidence |
| --- | --- |
| 1. Client discovery | Keep the native and bare-manifest controls. Repeat the prompt probe for installed packages, supported platforms and candidate version boundaries. |
| 2. Versioned package model | Offline 1.0 regressions; 1.1 manifest, MCP, assets and hooks; invalid sibling isolation, containment, exclusions, overlay collisions, modes and coherent output versions. |
| 3. Shared protocol | Producer schema checks and tolerant handler reads; real child argv, cwd, data, EOF, stdout, stderr, failures and limits. Use constructed protocol cases separately from captured client fixtures. |
| 4. First round trip | Build `prompt.before` → 1.1, move it outside the workspace, reload as `components.root` with **no** `entry`, re-export and run. Compare registrations, bytes of opaque files, ordered SDK context, empty reply and denial. Add an authored sibling and a second plugin. |
| 5. Checked delivery | Run the resulting artifact on the client. Assert model-visible tokens, denial reasons, no denied prompt/context on later turns, failure modes, package updates, single ownership and cross-plugin aggregation. Promote fixtures and validation records only for supported paths. |
| 6. Other boundaries | Capture session creation vs resume, rewritten and denied tool markers, permission and policy precedence, subagents, result correlation, mixed file operations, absent profiles, stop/continuation limits and cancellation. Add playback and drift coverage per supported route. |

The [probe and independent replay](../../.capture/agent-plugins-1.1/README.md)
demonstrate one-event bundling, relocation and consumption without the
TypeScript source. The compiler's actual export → reload → re-export test
remains a release gate. It must catch a second dispatcher, a dropped
command and a false success on missing evidence.

## Review points

- **SDK compatibility:** review the typed profile and continuation fields,
  and the handling of reasonless `preventStop()`. Prompt support needs
  neither a tool-profile guess nor a change to stop semantics.
- **Selection:** independent commands can depend on state initialized by a
  different event. Is excluding the whole file sufficient, or do authors
  need an explicit per-event choice?
- **Translation:** review the per-instance data contract and child limits
  before enabling a bridge. Until the adapter proves the relevant route,
  a build error is preferable to an apparent successful installation.
