# Harness hook-surface snapshots

Committed snapshots for the advisory `surface` lane in
`.github/workflows/harness-watch.yml`, one `<lane>.json` per harness-watch
lane, and the procedure that produces them.

## Question

For one harness build, what hook and plugin surface do its **published
artifacts** declare (hook events, payload fields, output fields and decision
values, tool names and argument types, plugin context members), and how does
that differ from the snapshot committed here?

Playback and drift are regression nets: they replay what the adapters already
use. Neither can see an upstream addition, such as a new hook event, a new
output field or a new decision value. A manual changelog review on 2026-12-08
found several that the scheduled runs had passed over. This lane turns such
additions into issues.

## Method

```bash
node scripts/harness-surface.mjs <lane> --version <version> \
  [--out <file>] [--compare .capture/harness-surface/<lane>.json] \
  [--diff-out <file>] [--work <dir>]
```

| Exit | Meaning |
| --- | --- |
| 0 | extracted; with `--compare`, equal to the committed snapshot |
| 4 | extracted; differs from the committed snapshot (the diff is printed and written to `--diff-out`) |
| 6 | extraction failed: a fetch, an unpack, or an expected declaration missing |
| 2 | usage error |

No harness code runs. Packages are fetched with `npm pack` or
`npm install --ignore-scripts --omit=optional`, and one Git directory with a
shallow, blob-less sparse fetch. The TypeScript checker reads declaration
files without emitting or executing anything. JSON is found by scanning
tarball and binary bytes. `--work` keeps the downloads for inspection.

Normalization, so that formatting-only upstream changes do not fire:

- Every object is written with sorted keys. Name lists are sorted, and union
  members are sorted and de-duplicated.
- Doc comments, declaration order, whitespace, JSON Schema descriptions and
  defaults are not recorded.
- A type is a descriptor. A string is used for primitives, literal unions
  (`"allow" | "ask" | "deny"`) and named types. An object is
  `{fields: {name: {type, optional?, readonly?}}, closed?}`. A union with
  object members is `{anyOf: [...]}`, and an array of objects is `{array}`.
  `closed` is JSON Schema's `additionalProperties: false`. `readonly` matters
  for OpenCode 2.x, where mutable payload members are what a hook may change.
- A root type, such as a hook's input, is opened into its fields. Below it,
  anonymous object types open two more levels, and named types stay names.
  Where a surface names a type it does not open, the lane records that type
  once under `referencedTypes` (Claude, Copilot).
- A branded primitive (`string & Brand<"SessionID">`) is that primitive.
  Symbol-keyed members are omitted. A dependency's generic arguments that are
  not plain names are written as `…`, so a dependency's internals do not move
  the snapshot.
- The diff compares objects key by key and name lists by membership. It keys
  union members by a literal discriminant both sides share (`role=assistant`),
  so a field added to one member is reported as that field.

Only `surface` is compared. `version` and `sources` describe where a snapshot
came from.

## Sources

| Lane | Published source | Provenance | Recorded |
| --- | --- | --- | --- |
| `claude` | `@anthropic-ai/claude-agent-sdk` `sdk.d.ts`, from the SDK release whose `package.json` names this build as `claudeCodeVersion` | type-derived | `HOOK_EVENTS`; per event, `<Event>HookInput` (without the `BaseHookInput` fields) and `<Event>HookSpecificOutput`; `BaseHookInput`, `SyncHookJSONOutput`, `AsyncHookJSONOutput`, `HookCallbackMatcher`; referenced types; hook types no event names; `BUILTIN_TOOL_NAMES` |
| `claude` | `@anthropic-ai/claude-code` `sdk-tools.d.ts` | type-derived | every `*Input` tool interface |
| `codex` | `@openai/codex@<v>-linux-x64`: `bin/codex`, draft-07 `<event>.command.input`/`.output` schemas embedded in the binary | schema-derived | per event, input and output schema |
| `codex` | `github.com/openai/codex` at tag `rust-v<v>`: `codex-rs/hooks/schema/generated/` | schema-derived (release-tag source) | only what differs from the binary: `sourceOnly` (generated but not embedded) and `sourceDiffers` |
| `copilot` | `@github/copilot-linux-x64`: the Node SEA asset `copilot.tgz` inside the binary, then `schemas/api.schema.json` | schema-derived | `HookType` enum, whose description says discovery emits the file-configurable subset |
| `copilot` | the same asset, `copilot-sdk/types.d.ts` | type-derived | `SessionHooks` handlers' input (without `BaseHookInput`) and output; referenced types |
| `opencode-v1` | `@opencode-ai/plugin` `dist/index.d.ts`, with the `@opencode-ai/sdk` npm resolves | type-derived | every `Hooks` member's input and output (`config` by name only: its payload is configuration); bus events from the `event` hook's `Event` union; `PluginInput` |
| `opencode-v2` | `@opencode/plugin` `dist/promise/*.d.ts`, with the `@opencode/client` npm resolves | type-derived | `Context` members and each domain's member names; every `*Hooks` map's payloads, keyed `<domain>.<hook>`; the event types `ctx.event.subscribe` accepts |
| `pi` | `@earendil-works/pi-coding-agent` `dist/core/extensions/types.d.ts` and `dist/core/tools/index.d.ts` | type-derived | every `ExtensionAPI.on` overload's event and result; `ExtensionAPI` members; `ToolName`; `*ToolInput` types |

No lane uses a doc-derived source. The platform-package choice is fixed at
linux-x64, so the snapshot does not depend on the host OS.

Sources considered and rejected:

- **Claude: the hooks reference page.** It is doc-derived and unversioned,
  while the Agent SDK declarations are published per build. The CLI package
  itself ships only `sdk-tools.d.ts`, which has tool inputs but no hook types.
  The SDK lookup trusts the SDK's own `claudeCodeVersion` field. It checks only
  SDK releases whose patch number matches the build's (0.3.337 and 2.1.337),
  because no single field lists the mapping. A build without such an SDK
  release fails extraction; nothing is guessed.
- **Codex: schema files in npm.** Neither the launcher package
  (`bin/codex.js`) nor the platform package ships schema files. The binary
  embeds them verbatim, and the scan finds every object whose first key is
  `$schema` and whose title matches `<event>.command.(input|output)`. On
  0.174.0 all 23 embedded schemas (twelve events) equal the tag's generated
  files once parsed and key-sorted. The tag alone is a weaker link to
  the published build. It is kept as a second source because 0.174.0
  generates `model-request.command.input` (PreModelRequest, PostModelRequest)
  without embedding it: the binary embeds only the schemas it validates
  against.
- **Copilot: `@github/copilot-sdk` and the hooks reference page.** The SDK
  package versions independently of the CLI (1.0.34 against CLI 1.0.122), so
  it cannot be matched to a build. The reference page is doc-derived and
  unversioned. The launcher package ships only `npm-loader.js`. The binary's
  plain text holds no hook names: the CLI's JavaScript, schemas and SDK
  declarations sit in the gzip asset `copilot.tgz` of its Node SEA blob. That
  asset is found by its length-prefixed key, which no string literal matches.
  The bundled `cli-main.js` was not used: reading an event table out of
  minified code needs heuristics.
- **OpenCode 2.x: the `@opencode/cli` binary.** The plugin package is
  published in lockstep with the CLI and carries the declarations plugins
  compile against.

## Snapshots (2026-12-08)

Each lane's current playback baseline build:

| Lane | Version | Contents |
| --- | --- | --- |
| `claude` | 2.1.337 | 35 hook events (23 with a specific output), 54 built-in tool names, 44 tool input types |
| `codex` | 0.174.0 | 12 events with embedded input schemas (11 with output); `model-request` only at the tag |
| `copilot` | 1.0.122 | 15 `HookType` values, 12 SDK handlers |
| `opencode-v1` | 1.19.6 | 21 hooks, 32 bus events |
| `opencode-v2` | 2.4.5 | 26 context members, 22 hooks, 102 subscribable event types |
| `pi` | 1.8.0 | 41 events, 34 `ExtensionAPI` members, 8 tools |

Runs on Windows (Node 24.20.0) and in `node:24.23.0-bookworm` (the CI Node
version) produced byte-identical files for all six lanes. A second Windows
run matched too.

The same day, the newest builds compared against these snapshots as follows.
These results show what the lane reports. They are not evidence about the
harnesses:

- Codex 0.175.0: exit 4. PreToolUse gains `parent_tool_use_id`,
  `workspace_cwd`, `review_only` and `tool_target_is_remote`. PostToolUse gains
  the same fields except `review_only`.
- Claude Code 2.1.339: exit 4, because `ClaudeDesignInput` is removed from
  the tool inputs.
- OpenCode 2.4.6: exit 4. The assistant and user request messages in four
  session hooks gain an optional `native`.
- Copilot 1.0.123: exit 0.

## What this establishes, and what it does not

A snapshot records what the published declarations and schemas of one build
say. **A surface change is a lead for a capture, never evidence of
behaviour.** In particular:

- A declared field may be absent at runtime, and a declared output may be
  accepted and then ignored. The harness-capture skill decides both.
- Copilot's `SessionHooks` are SDK callback types, not the command-hook wire
  shape. Their inputs carry `workingDirectory` and a `Date` where command
  hooks receive `cwd` and epoch milliseconds. `HookType` is the event-name
  list hooks are configured with.
- Codex events the binary handles without an embedded schema are visible only
  through the tag, and only if the tag generates a schema for them.
- Claude's hook configuration (`settings.json` handler types and fields) is
  not in `sdk.d.ts`. `HookCallbackMatcher` is the SDK-side matcher.
- npm resolves the OpenCode and pi packages' dependencies afresh on every
  install, and a newer TypeScript can print a type differently. Either can
  change a snapshot when the harness did not change. Refresh the snapshots
  in the same PR as a TypeScript upgrade.
- The lane runs only for builds `detect` reports, against the committed
  snapshot. Until a snapshot is refreshed, every newer build's issue repeats
  the earlier changes.

## Provenance boundary

A snapshot is not a fixture, a capture, or a `ValidationRecord`. It never
upgrades a claim. The lane never writes a committed snapshot. Refreshing one
is a reviewed human PR after triage:

```bash
node scripts/harness-surface.mjs <lane> --version <version> --out .capture/harness-surface/<lane>.json
```

`scripts/harness-surface.test.mjs` checks that every committed snapshot is in
the generated form and names its sources' provenance. A claim that cites a
snapshot carries that source's provenance class (type-derived or
schema-derived), as the harness-capture skill records it.

## Samples

`samples/` holds cut-down declaration files and schemas in each source's
shape. The unit tests run the extractors on them. They are test inputs, not
harness evidence.
