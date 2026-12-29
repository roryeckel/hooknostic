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
  [--diff-out <file>] [--entries-out <file>] [--verdict-out <file>] \
  [--work <dir>]
node scripts/harness-surface.mjs --matrix [<lane>] [--version <version>]
```

| Exit | Meaning |
| --- | --- |
| 0 | extracted; with `--compare`, equal to the committed snapshot |
| 4 | extracted; differs from the committed snapshot |
| 6 | extraction failed: a fetch, an unpack, a limit, a registry check, or an expected declaration missing |
| 2 | usage error |

With `--compare`, `--verdict-out` writes the small verdict file that
`report-surface` reads: lane, version, exit code and verdict, and for a
comparison the baseline, the entry count, the fingerprint (a SHA-256 of
the canonical entries) and a preview. The preview is the first findings as
plain data: at most 50 entries and 64 KiB, each value at most 300
characters and each path segment at most 200. An extraction failure writes
the verdict with its reason, one line of at most 500 characters.
`--entries-out` writes the complete diff as structured JSON, whatever its
size, for inspection only. `--diff-out` writes a Markdown rendering of the
diff for the step summary. The rendering is bounded at 40,000 characters,
and package text appears in it only inside code spans
(`scripts/harness-surface-render.mjs`).
`--matrix` prints the lanes to check (see "Which builds are checked").

No harness code runs. Packages are fetched with `npm pack` or a checked
`npm ci --ignore-scripts --omit=optional`, and one Git directory with a
shallow, blob-less sparse fetch. The TypeScript checker reads declaration
files without emitting or executing anything. JSON is found by scanning
tarball and binary bytes. `--work` names a parent directory to keep the
downloads in: each run unpacks into a fresh private child of it
(`run-XXXXXX`, mode 0700 on POSIX), so a reused directory cannot hold a link
that a run would follow. Each run logs
`surface metrics: fetched <bytes> bytes in <ms> ms` to stderr.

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

Only `surface` is compared. `version`, `sources` and `toolchain` describe
where a snapshot came from. `toolchain.typescript` is the checker that read
the declarations; it is `null` for Codex, whose sources are schemas.
`toolchain.declarationPackages` is the name and version of every installed
package whose declarations the checker loaded. When a snapshot changes but
the harness did not, these two say whether a dependency or a TypeScript
upgrade moved it.

## Fetching and unpacking

Every archive is untrusted input, and its handling is bounded:

- **Exact registry coordinates.** `npm pack` must report exactly the package
  and version requested. A launcher's platform package is accepted only in
  the exact form each launcher has used: Codex's
  `npm:@openai/codex@<v>-linux-x64` and Copilot's `<v>`. A range, a tag, a
  URL, git or a file source fails. Installs (OpenCode, pi) resolve a
  lockfile first. Every entry must be a `sha512`-checked tarball from the
  configured https registry, at an exact version, and the requested package
  must be the requested version. A link, git, file or URL source, or another
  host, fails before anything is installed, and `npm ci` then installs from
  that lockfile.
- **Streaming with limits.** Tarballs stream through gunzip and a tar reader
  and are never held whole. The reader verifies each header's checksum,
  requires the ustar magic and an octal size, and rejects input that ends
  inside a header or an entry. The limits are below. Exceeding one fails the
  extraction.

  | Limit | Value | Largest seen (2026-12-08) |
  | --- | --- | --- |
  | Compressed tarball | 512 MiB | 168 MiB (Copilot linux-x64) |
  | Expanded archive | 1 GiB | 391 MiB (Codex linux-x64) |
  | One entry | 640 MiB | 279 MiB (Codex `bin/codex`) |
  | Pax header or long name | 1 MiB | |
  | One kept file | 64 MiB | 4.3 MiB (Copilot `api.schema.json`) |
  | Copilot SEA asset | 384 MiB | 130 MiB, which expands to 353 MiB |

  The Codex binary is scanned as it streams. The Copilot binary is held in
  memory, up to the entry limit, while the SEA asset is located. Every
  candidate SEA entry is checked, and exactly one must be a gzip stream.
- **A fresh directory per run.** Kept files are written only under a
  directory the run created empty. Names must stay under it, and a second
  entry with the same name fails rather than overwriting the first.
- **Retries.** npm and git fetches are tried three times, 5 s and then 20 s
  apart. A malformed archive or a missing declaration fails at once. The
  workflow makes a second whole attempt a minute after a failed one.

## Sources

| Lane | Published source | Provenance | Recorded |
| --- | --- | --- | --- |
| `claude` | `@anthropic-ai/claude-agent-sdk` `sdk.d.ts`, from the SDK release whose `package.json` names this build as `claudeCodeVersion` | type-derived | `HOOK_EVENTS`; per event, `<Event>HookInput` (without the `BaseHookInput` fields) and `<Event>HookSpecificOutput`; `BaseHookInput`, `SyncHookJSONOutput`, `AsyncHookJSONOutput`, `HookCallbackMatcher`; referenced types; hook types no event names; `BUILTIN_TOOL_NAMES` |
| `claude` | `@anthropic-ai/claude-code` `sdk-tools.d.ts` | type-derived | every `*Input` tool interface |
| `codex` | `@openai/codex@<v>-linux-x64`: `bin/codex`, draft-07 `<event>.command.input`/`.output` schemas embedded in the binary | schema-derived | per event, input and output schema |
| `codex` | `github.com/openai/codex` at tag `rust-v<v>`: `codex-rs/hooks/schema/generated/` | schema-derived (release-tag source) | only what differs from the binary: `sourceOnly`, schemas generated but not embedded, by event; `sourceDiffers`, the tag's descriptor for each schema whose descriptor differs from the binary's, by title |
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
  The SDK lookup trusts the SDK's own `claudeCodeVersion` field. No single
  registry query lists that mapping: an x-range `npm view` drops custom
  fields. So the lookup checks at most three SDK releases whose patch number
  matches the build's (0.3.337 for 2.1.337, the scheme so far), newest
  first. Then it checks at most twelve other releases, published from two
  days before to thirty days after the CLI build, nearest first. This finds
  an SDK published later or outside the scheme. A build with no such release
  fails extraction; nothing is guessed.
- **Codex: schema files in npm.** Neither the launcher package
  (`bin/codex.js`) nor the platform package ships schema files. The binary
  embeds them verbatim. On 0.174.0 all 23 embedded schemas (twelve events)
  equal the tag's generated files once parsed and key-sorted. The tag alone
  is a weaker link to the published build. It is kept as a second source
  because 0.174.0 generates `model-request.command.input` (PreModelRequest,
  PostModelRequest) without embedding it: the binary embeds only the schemas
  it validates against.

  The binary scan is deliberately narrow. It finds an object only if its
  first key is `$schema`, with at most 64 bytes of whitespace after the `{`,
  the object is at most 1 MiB, it parses, and its title matches
  `<event>.command.(input|output)`. A schema embedded any other way is not
  found. If an upstream build changed how it serializes some schemas, a
  partial match would look like a legitimate removal under `events`. The
  tag cross-check is the guard: such a schema reappears under `sourceOnly`
  in the same diff. Read a removal from `events` together with
  `sourceOnly` before believing it. The two sources are compared as
  descriptors, so a description-only edit at the tag changes nothing, while
  any change to a schema that already differs is a change to its recorded
  descriptor.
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

Refreshed since, each after triage of its lane's issue:

| Date | Lane | Version | Change | Touches an adapter claim |
| --- | --- | --- | --- | --- |
| 2026-12-14 | `opencode-v2` | 2.4.5 → 2.5.1 | `env_secret.updated` joins the subscribable events (103). Its data is the secret's `name`, `scope` and optional `projectID`, never its value, and no `sessionID`. Request messages in the `compaction`, `context`, `generate` and `title` hooks gain a readonly `native`, which `@opencode/plugin`'s `message.d.ts` declares as the new name for `providerMetadata` | No. The shim drops events from no session it knows before decoding, and the decoder maps neither the event nor any message field. A message's `native` stays in `event.raw` like the rest of the envelope |

Runs on Windows (Node 24.20.0) and in `node:24.23.0-bookworm` (the CI Node
version) produced byte-identical files for all six lanes. A second Windows
run matched too. The same builds were extracted again through the bounded
readers and the registry checks. Every `surface` was unchanged; the
snapshots gained `toolchain`, and Codex's `sourceDiffers` became an empty
map.

### Refreshed 2026-12-14: `claude` 2.1.347

Run on Windows. The result is byte-identical to the `surface-claude` artifact
of harness-watch run 49413878041, whose six entries it takes in:

- `BaseHookInput` gains optional `model` and
  `context_window: {context_window_size}`. SessionStart's own optional
  `model` moves there. The fixtures capture both on PreToolUse, PostToolUse
  and Stop (`fixtures/claude/2.1`, `*-model`).
- `ArtifactInput` gains optional `search`.
- The `ClaudeDesign` and `SendFeedback` tool input types are gone. No adapter
  table names any of these tools.

Later refreshes:

- `pi` 1.10.0 (2026-12-14): 41 events, 36 `ExtensionAPI` members, 8 tools.
  It adds `registerPendingNamespace` and `getPendingNamespaces`, and the
  `google-interactions` value of `provider_stream_event`'s `api`. The adapter
  maps none of them. The file is byte-identical to harness-watch run
  49413878041's `surface-pi` artifact. The surface lane does not expand
  `NormalizedBuildSystemPromptOptions`, so it did not show the
  `before_agent_start` `systemPromptOptions.model` key that the drift lane
  found (`fixtures/pi/1.3/README.md`).
- `claude` 2.1.354 (2026-12-21, #482): the snapshot is byte-identical to
  run 50933090359's `surface-claude` artifact. Its declarations add the same
  three optional fields as 2.1.353 in run 50808390569. The decoder reads
  `UserPromptSubmit.prompt` for `prompt.before` and would leave `attachments`
  in `raw`. Neither run's prompt capture included it. The tool map reads
  neither `ArtifactInput.origin` nor `ReportFindingsInput.findings[].branch`;
  tool input passes through verbatim.
- `opencode-v2` 2.6.6 (2026-12-21, #483): the declarations add
  `session.asset.added`, `session.asset.removed` and `session.asset.updated`
  to the subscription and `session.experimental.step` to the session hooks.
  The decoder maps none of the asset events, and the shim does not register
  the step hook. The snapshot is byte-identical to the `surface-opencode-v2`
  artifact from both 50808390569 and 50949110964.
- `codex` 0.179.0 (2026-12-21, #481): the snapshot is byte-identical to
  the `surface-codex` artifact from runs 50808390569 and 50933090359. The
  input schemas for `PreToolUse`, `PostToolUse`, `Stop` and `SubagentStop`
  add optional `workspace_roots` (`string[]`). Both drift runs captured
  the first three events without that field; neither captured `SubagentStop`.
  The decoder would preserve `workspace_roots` in `raw`. It reads `cwd`
  for `session.cwd` and, where supported, `tool.cwd` (ADR-0045).
- `opencode-v2` 2.6.7 (2026-12-28, #508): the snapshot is byte-identical to
  run 52316105847's `surface-opencode-v2` artifact. The declarations remove
  `env_secret.updated` from the subscribable event union. It never carried a
  `sessionID` and the shim drops session-less events before decoding; the
  decoder maps neither it nor any field it carries. The R6b adapter test keeps
  it closed if the event appears again. No adapter claim relies on it.

## Which builds are checked, and how they are reported

`--matrix` (the `surface-detect` job) checks a lane while npm's `latest` is
newer than the version of its committed snapshot. It does not consult the
playback baseline. A version that playback has already recorded stays
eligible until a human refreshes the snapshot, so a failed or skipped
surface check is retried on the next run. A pinned dispatch, and a lane with
no snapshot yet, are always checked. The cost of this choice is a repeated
check while a snapshot is behind; an unchanged result writes no issue.

`report-surface` runs one leg per lane. Each leg downloads only its lane's
`surface-<lane>` artifact, into `surface-evidence/surface-<lane>/`. The exact
name is the pattern, so it matches one artifact or none, and
download-artifact v8 extracts a single match directly into the path given
(`artifacts.length === 1` in v8.0.2's `src/download-artifact.ts`). It keeps
at most one open issue of each kind per lane:

- `harness-watch: <lane> hook surface changed`. It is opened for the first
  changed verdict. A later build adds a comment only when the fingerprint of
  its findings differs from the last one this workflow recorded in the
  issue. Fingerprints are read only from text the workflow wrote. A human
  closes the issue with the snapshot refresh.
- `harness-watch: <lane> hook surface extraction failing`. This incident is
  opened when an extraction still failed after its retries and the
  workflow's second attempt, or when a leg produced no verdict at all
  (timeout, crash). Neither case is ever read as unchanged. A newer failing
  version adds a comment, and the next run that extracts the lane closes it.

Every lane's verdict and action also go to the step summary. The reporter
treats the downloaded artifacts as untrusted. It reads the fingerprint from
the verdict file, which must be under 256 KiB. It checks the lane, version
and verdict enum, the exit code against the verdict, the fingerprint's
form, and each preview entry's shape: a known kind, a path of bounded
strings, and bounded string values, with no other field. A malformed
verdict (JSON `null`, say) is that lane's invalid evidence, never a crash.
The reporter never reads the complete `surface-entries-<lane>.json`, so a
diff of any size is reported.

No Markdown from an artifact is posted. The reporter renders the findings
itself from the checked preview, with the same module as the step summary.
Every package-derived string, the failure reason included, goes into a code
span that no input can close, with line breaks escaped. No span is ever
empty: two adjacent backticks would open a span rather than close one, so
an empty string is shown as `""`. Two spans always have the reporter's own
text between them. A link, mention, issue reference, HTML or a marker in
package text is therefore inert. The prose around it is the reporter's own. Each body stays below GitHub's
65,536-character limit and points to the complete entries file in the
artifact.

## Cost (measured 2026-12-08)

One run per lane on Windows, with a warm npm cache. "Fetched" counts packed
tarballs, installed `node_modules` and the sparse Git directory:

| Lane | Fetched | Wall time |
| --- | --- | --- |
| `claude` | 1.6 MB | 7 s |
| `codex` | 154.9 MB | 11 s |
| `copilot` | 176.6 MB | 9 s |
| `opencode-v1` | 55.5 MB | 17 s |
| `opencode-v2` | 119.7 MB | 32 s |
| `pi` | 125.5 MB | 22 s |

A hosted runner's time was not measured: no hosted run was authorized for
this work. Each surface leg also installs the workspace (about 20 s with
the pnpm cache), and a cold npm cache adds download time. A week in which
every lane is checked fetches about 630 MB. There is no caching
infrastructure.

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
  change a snapshot when the harness did not change. `toolchain` records
  both, so a diff can be checked against them. Refresh the snapshots in the
  same PR as a TypeScript upgrade.
- Until a snapshot is refreshed, every newer build is compared with the old
  one, so findings accumulate. The lane's single issue gains a comment only
  when they change.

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
