# Hooknostic — Implementation Plan and Technical Design

*Portable lifecycle hooks for coding-agent harnesses.*

> This is the deep technical reference — the complete contracts, diagnostics, adapter
> interfaces, and milestones. For a gentler introduction to the same ideas, start with
> [Core concepts](concepts.md); for hands-on material, see
> [Getting started](getting-started.md) and the [tutorials](tutorials/).

> Converted from `crossharness_implementation_plan.docx` (baseline 2026-08-20) with the
> project renamed **hooknostic** (packages `@hooknostic/*`, CLI `hooknostic`, config
> `hooknostic.config.ts`, build report `hooknostic-build.json`, diagnostic codes
> `HN…`). Version-range examples have been updated to the actually-installed harness
> versions recorded in [baseline-2026-08-20.md](./baseline-2026-08-20.md).

| | |
| --- | --- |
| Baseline date | August 20, 2026 |
| Primary implementation | Node.js 22.22.2+ (22.x), 24.15.0+ (24.x), or 26+ / TypeScript / ESM |
| Initial harness targets | Claude Code, OpenAI Codex, OpenCode |
| Companion standard | Agent Plugins 1.0 (native projection) and 1.1 (loading and standalone export) |

## 1. Executive summary

Hooknostic is a TypeScript SDK and compiler for authoring coding-agent lifecycle hooks
once and compiling them into harness-native integrations. It can also project an
Agent Plugins 1.0 package into a harness-native plugin without redefining that peer
standard.

The central design rule is that **event availability and effect semantics are
separate**. A harness may expose a "before tool" event while differing in whether code
can block the call, ask for approval, rewrite input, add model-visible context, or merely
observe. Hooknostic makes those differences explicit through a semantic capability matrix
rather than hiding them behind optimistic adapters.

**Core contract:** author TypeScript hooks once. Hooknostic checks whether each
configured harness can implement the declared semantics, reports
exact/emulated/approximate/unsupported mappings, and emits the smallest native bridge for
every valid target.

## 2. Context and problem statement

### 2.1 The portability gap

Harnesses share portable extension mechanisms (Agent Skills, MCP), but lifecycle hooks
remain fragmented. Claude Code and Codex expose command-oriented hook protocols with JSON
payloads; OpenCode exposes JS/TS plugin callbacks with a different event vocabulary and
process model. Identical plugin behavior gets reimplemented three times.

Agent Plugins 1.0 is complementary: it standardizes a portable package and provides
client-extension namespaces/directories for non-portable data. Hooknostic validates the
portable package and projects representable components into a separate native output;
it never mutates or forks the Agent Plugins root schema.

### 2.2 Interoperability baseline

See [harness-support.md](./harness-support.md) for the current validated versions
(generated from the adapter metadata), and
[baseline-2026-08-20.md](./baseline-2026-08-20.md) for the dated primary-source
snapshot.

**Important constraint:** native hook APIs are moving targets. Capability data is
versioned; decoders are tolerant of additive vendor fields. "Harness X supports Y" is
never a timeless boolean.

## 3. Product definition, goals, and non-goals

### 3.1 Product definition

A build-time compiler plus a small runtime dispatcher. Input is a TypeScript hook plugin,
an Agent Plugins package, or both, plus target configuration. Hook compilation and package
projection are independent phases composed into one atomic per-target output.

### 3.2 Goals

- Single-source hook logic for multiple harnesses.
- Explicit, inspectable capability semantics rather than silent degradation.
- Compile-time target selection and compatibility diagnostics.
- Self-contained native artifacts, independently distributable per target.
- An adapter contract allowing new harnesses without changing core SDK semantics.
- Normalized tool/action vocabulary retaining native names and raw payloads.
- Deterministic composition of multiple portable handlers in one native entry point.
- Versioned capability matrices and fixture-driven conformance tests.
- Versioned, inspectable Agent Plugins 1.0 projection into native plugin layouts.

### 3.3 Non-goals for v0.1

| Non-goal | Reason |
| --- | --- |
| Policy engine / guardrail DSL | Interoperability layer, not a security product. |
| MCP runtime abstraction | MCP is already portable; projectors only translate native configuration. |
| Agent Skills authoring abstraction | Skills define their own portable convention; projectors validate and copy them, rewriting only the `${SKILL_DIR}` token ([ADR-0028](decisions/0028-skill-directory-token.md)) and OpenCode's names (ADR-0021). |
| Custom tool abstraction | Separate problem. |
| Daemon / background service | Unjustified lifecycle/state/socket complexity. |
| Persistent state API | Portable process-lifetime semantics deferred ([ADR-0002](decisions/0002-invocation-stateless-contract.md)). |
| UI / marketplace / registry | Distribution is separate from compilation. |
| Perfect semantic parity | The capability model exists because parity is impossible. |

## 4. Design principles

| Principle | Consequence |
| --- | --- |
| Semantics over names | Normalize meaning, not vendor event strings. |
| Events ≠ effects | Observing a lifecycle point doesn't imply every control effect. |
| Degradation must be visible | Approximation/emulation recorded and surfaced; nothing silently dropped. |
| Raw data remains accessible | Every event keeps native payload + native identifiers. |
| One native dispatcher per lifecycle point | Hooknostic owns ordering/composition ([ADR-0003](decisions/0003-one-dispatcher-composition.md)). |
| Portable code is invocation-stateless | Module memory is not durable portable state ([ADR-0002](decisions/0002-invocation-stateless-contract.md)). |
| Tolerant readers, strict writers | Decode liberally, preserve unknowns, emit only validated outputs. |
| Reproducible builds | Versions, resolutions, diagnostics captured in the build report. |
| Agent Plugins is a peer | Project its package model; never redefine or mutate it ([ADR-0011](decisions/0011-agent-plugin-native-projection.md)). |

## 5. System architecture

```
user TypeScript hooks
        │
        ▼
@hooknostic/sdk
        │
        ▼
normalized Plugin IR
        │
        ├── capability analysis ── diagnostics / build report
        │
        ▼
portable runtime bundle
        │
        ├──────────────┬──────────────┐
        ▼              ▼              ▼
Claude adapter     Codex adapter   OpenCode adapter
        │              │              │
 hooks.json        hooks.json       JS/TS plugin
 command shim      command shim     in-process shim
```

The compiler is the authoritative place where portability is assessed. Adapters must not
silently drop an effect at emission time; incompatibility under the configured policy
produces a diagnostic **before** final artifacts are committed.

### Subsystems

| Subsystem | Responsibility |
| --- | --- |
| SDK (`@hooknostic/sdk`) | Authoring API; canonical event/effect/tool types; capability IDs; config helpers. |
| Core (`@hooknostic/core`) | Config/source loading, Plugin IR, target resolution, capability analysis, bundling + emission orchestration. |
| Runtime (`@hooknostic/runtime`) | Dispatch: adapter decode → portable handlers → effect composition → adapter encode/apply. |
| Adapters | Capability matrices, decoders/encoders, detection, artifact generation, validation. |
| CLI (`hooknostic`) | `check` / `build` / `doctor` / `inspect`, human + JSON diagnostics, target narrowing. |
| Testkit | Fixtures, fake adapters, and `describeAdapterContract` — the obligations every adapter must meet, as tests a third-party adapter can run. |

## 6. Canonical hook model

### 6.1 Event taxonomy

```ts
type HookEventName =
  | "session.start"
  | "session.end"
  | "prompt.before"
  | "model.request.before"
  | "tool.before"
  | "tool.after"
  | "tool.error"
  | "permission.request"
  | "context.compact.before"
  | "context.compact.after"
  | "agent.start"
  | "agent.stop"
  | "turn.stop";
```

Do not add a normalized event merely because one vendor exposes it. Worktree, task,
notification, file-watcher, message-display, setup, etc. remain vendor extension events
until at least two harnesses demonstrate a stable shared semantic need.

`model.request.before` is the one standing exception, and ADR-0016 records why: it is
named for a moment every harness *has* (assembling a request to the model) rather than
for a vendor feature, and only OpenCode currently exposes a hook at it. The alternative
was overloading `session.start`, whose once-per-session contract the channel does not
meet. Treat the exception as narrow: a one-harness event is admissible only when the
moment is universal and no existing event names it honestly.

### 6.2 Canonical event envelope

```ts
interface BaseHookEvent {
  schemaVersion: 1;
  event: HookEventName;

  harness: {
    id: string;
    version?: string;
    nativeEvent: string;
  };

  session: {
    id?: string;
    cwd: string; // the directory the harness reports for this event (ADR-0045)
  };

  correlation: {
    turnId?: string;
    toolCallId?: string;
    agentId?: string;
    parentAgentId?: string;
  };

  // The model the harness reports on this event, verbatim from its own payload
  // (ADR-0049). Rated per event and target as model.id and model.provider.
  model?: {
    id: string;
    provider?: string;
  };

  raw: unknown;
}
```

Optional identifiers are intentional; adapters must not invent IDs the native harness
does not provide. `model` follows the same rule: an adapter sets it only from the
event's own payload, from the native events its profile declares as that field's
sources for the target's range, and never from configuration, another event or the host.

### 6.3 Tool invocation normalization

```ts
interface ToolInvocation {
  kind:
    | "shell"
    | "file.read"
    | "file.write"
    | "file.edit"
    | "web.fetch"
    | "web.search"
    | "agent"
    | "mcp"
    | "other";

  nativeName: string;
  input: unknown;

  // Present when the harness exposes the split: parsed from a name that keeps
  // it (Claude, Codex), or stated outside the name (results of pi's own MCP
  // tools, ADR-0032).
  // Absent means fall back to `nativeName` and `raw`.
  mcp?: {
    server?: string;
    tool?: string;
  };

  // Normalized shell view, present when the adapter's shape table knows this
  // tool's argument keys and the input matches them; absent means uncaptured
  // or not matching -- fall back to `input`.
  // commandKey/cwdKey expose the native keys for hand-built replaceInput calls.
  // dialect is the grammar family the command runs in, where the adapter can
  // establish it (ADR-0029); absent means unknown, never POSIX by default.
  shell?: {
    command: string;
    cwd?: string;
    commandKey: string;
    cwdKey?: string;
    dialect?: "posix" | "powershell" | "cmd";
  };

  // Normalized file view (ADR-0026), present when the adapter's file shape
  // table knows this tool: every path the call targets, verbatim, plural
  // because one patch can touch several files. Read-only; absent means
  // uncaptured, not matching, a search or listing tool, or an unparseable
  // patch -- fall back to `input`.
  file?: {
    paths: string[];
    pathKey?: string; // the native argument naming one file
    patchKey?: string; // the native argument holding patch text
  };

  // The directory the call executes in, in the executor's path namespace
  // (ADR-0045): the base for its relative targets. An optional field rated
  // per target (tool.before.tool.cwd and the other tool-scoped events). Each
  // adapter declares its source: `input` (re-derived after a rewrite),
  // `envelope` (stated beside the call; a rewrite drops it) or `none`.
  // Absent means not established, never "the session's directory".
  cwd?: string;

  // Agent Plugins 1.1 only: a partial view reported for this call, when
  // recognized and valid. See §13.1 and ADR-0051.
  readonly profile?: ToolProfile;
}
```

Each adapter derives `shell` from a per-tool **shape table** (`ShellShapes`),
which also drives the inverse: `updateShell` is lowered through the same table,
so the normalized read and the portable write cannot skew (Decision 0007).

The view's `dialect` has two sources and no third (Decision 0029). A shape entry
declares one where the tool itself pins a grammar family, as Claude Code's
`Bash` and `PowerShell` do. Where the host's configuration picks the
interpreter, as on OpenCode, the shim listens for the shell the harness states
and the decoder attaches its family. Where neither exists, as on Codex, the
dialect is absent. An adapter never infers one from the host platform.

The category is best-effort classification for portable matching; `nativeName` and
`event.raw` remain available for intentional harness-specific behavior.

### 6.4 Effect model

Effects are semantic actions a hook asks the harness to perform; they are never assumed
to exist merely because the event exists. Initial family (event-scoped equivalents):

- Block/prevent the pending action — `block(reason)`
- Request/escalate approval — `requestApproval(reason)`
- Replace pending tool input — `replaceInput(input)`
- Rewrite the shell command portably — `updateShell({ command })` (lowered per
  target to a `replaceInput` under the tool's own native key; legal only where
  `event.tool.shell` is defined)
- Add model-visible context — `addContext(text)`
- Replace/redact tool output — `replaceOutput(output)`
- Prevent agent/turn stop — `preventStop(reason?)`
- Block continuation after a completed tool event — `blockContinuation(reason)`
- Show the user a message without changing control flow — `notify(message)`

Every helper maps to an event-scoped capability. A generic `allow()` helper is
intentionally omitted: returning no effect means continue, avoiding vendor-specific
permission-bypass nuances. A handler may return one effect or an ordered list; a list
means exactly what consecutive handlers returning its elements would, and a terminal
effect must be its last element ([ADR-0025](decisions/0025-effect-lists.md)).

## 7. Capability semantics and compatibility analysis

### 7.1 Capability identifiers

Stable, event-scoped semantic strings:

```
tool.before.observe          tool.after.observe            session.start.observe
tool.before.block            tool.after.output.replace     session.start.context.add
tool.before.requestApproval  tool.after.blockContinuation
tool.before.input.replace                                  context.compact.before.observe
tool.before.context.add                                    context.compact.before.block

session.start.notify

turn.stop.observe
turn.stop.prevent
turn.stop.notify
```

Using an event implicitly requires its `observe` capability; additional effects are
explicitly declared.

### 7.2 Support levels

| Level | Definition | Compiler meaning |
| --- | --- | --- |
| `exact` | Native behavior matches the semantic contract. | No degradation diagnostic. |
| `emulated` | Different native mechanism, equivalent observable behavior. | Acceptable under default policy; recorded. |
| `approximate` | Useful behavior exists; semantics differ materially. | Warning or error per configured minimum fidelity. |
| `unsupported` | Adapter cannot implement the capability. | Error for required; informational for optional. |

### 7.3 Hook capability declaration

```ts
hook("tool.before", {
  id: "protect-shell",

  capabilities: {
    block: "required", // tool.before.block
    "input.replace": "optional", // tool.before.input.replace
  },

  async run(event, ctx) {
    // portable implementation; ctx.capabilities.has("input.replace")
  },
});
```

The map is both the compiler's static capability manifest and the definition of which
effect helpers the hook may return. TypeScript generics make undeclared effects a
compile-time error where practical; runtime validation remains mandatory.

Keys may be written relative to the hook's event (`block`) or as full ids
(`tool.before.block`); `hook()` stores the full id, so the IR, build reports and every
diagnostic print full ids, and declaring one capability under both spellings throws.
`ctx.capabilities.has()`/`level()` accept exactly the declared capabilities, in either
spelling: probing an undeclared one could only ever answer for an effect the hook may
not return, so it is a compile error rather than a silent `false`.

### 7.4 Required versus optional

| Declaration | Meaning | Build behavior |
| --- | --- | --- |
| `required` | Behavior depends on the capability. | Must meet the target's compatibility policy or the target fails. |
| `optional` | Hook can operate without it; feature-detect at runtime. | Never blocks the build; recorded as info/metadata. |

Under either declaration, a capability the target supports below `exact` but within the
floor is reported as HN101 (`info`) with the adapter's rationale: nothing short of exact
is silent (ADR-0022). An optional capability below the floor is HN102 instead, and is
unavailable at runtime.

```ts
if (ctx.capabilities.has("input.replace")) {
  return replaceInput(rewritten);
}
return; // continue without the optional enhancement
```

An unavailable optional capability does **not** permit returning its effect anyway; doing
so is a hook runtime error (HN401) handled per the configured hook-error policy.

### 7.5 Compatibility policy

```ts
compatibility: {
  minimum: "emulated",
  onBelowMinimum: "error",
  optionalUnavailable: "info",
}

targets: {
  opencode: {
    compatibility: { minimum: "approximate", onBelowMinimum: "warn" },
  },
}
```

Fidelity order: `exact > emulated > approximate > unsupported`. Project default:
`minimum: "emulated"; onBelowMinimum: "error"`. Per-target overrides allow intentional
degradation. The same policy applies to every discovered Agent Plugin component, in
package projection and project delivery alike. A supported component below the minimum
is an HN206 at `onBelowMinimum`, and it is still emitted when that is `"warn"`. An
`unsupported` component follows `components.onUnsupported` instead. A deviation
(ADR-0019) is not a level, so this policy never acts on one: `components.onDeviation`
does. Nor is a degradation, an item the projection cannot deliver at its component's
level, which `components.onDegraded` governs (ADR-0022).

### 7.6 Target-scoped hooks

```ts
hook("session.start", {
  id: "claude-codex-bootstrap",
  targets: { include: ["claude", "codex"] },
  async run(event) { /* ... */ },
});
```

Intentional scoping is not a portability failure and emits no warnings.

### 7.7 Capability analysis algorithm

1. Resolve configured build targets, requested modes, and version ranges.
2. Load each adapter's versioned capability matrix for the range.
3. For each hook included in a target, require the implicit `<event>.observe`.
4. Evaluate every declared required/optional capability against adapter support.
5. Compare support level to the target's minimum-fidelity policy.
6. Emit stable diagnostics with hook ID, capability, target, requested/available
   fidelity, and adapter rationale.
7. If any fatal diagnostic exists, do not commit final artifacts (stage to a temp dir).
8. Record all capability resolutions (including optional misses) in
   `hooknostic-build.json`.

## 8. Build system and target selection

### 8.1 Configuration

Choose a harness and version range for a native target, or a
[format and exact spec version](#131-standalone-agent-plugins-11-export) for a
standard package. A build may select both.

```ts
// hooknostic.config.ts
import { defineConfig } from "@hooknostic/sdk";

export default defineConfig({
  project: { root: "." },
  entry: "./src/hooks.ts",

  compatibility: {
    minimum: "emulated",
    onBelowMinimum: "error",
    optionalUnavailable: "info",
  },

  targets: {
    claude:   { version: ">=2.1.139 <3",  delivery: "package", output: "./dist/claude" },
    codex:    { version: ">=0.153 <1", delivery: "package", output: "./dist/codex" },
    opencode: { version: ">=1.18 <2", delivery: "package",  output: "./dist/opencode" },
  },

  components: {
    root: ".",
    targets: ["claude", "codex"],
    runtimePackage: {
      manifest: "./runtime.package.json",
      lockfile: "./runtime.package-lock.json",
    },
  },
});
```

Version ranges are examples; adapters derive and document tested ranges from real
fixtures and releases. A mode can narrow one: Codex `delivery: "package"` requires
`>=0.153 <1`, where its local hooks build from `>=0.148 <1`, because hook delivery
from an installed plugin is only established from 0.153.

`runtimePackage` is an optional projection input for an agent-plugin component
whose runtime imports npm dependencies. Each projector defines how, or whether,
it can materialize that package. Claude projects the selected npm manifest and
lockfile to its plugin root; see [ADR-0012](decisions/0012-claude-plugin-runtime-dependencies.md).
Because Claude's install skips lifecycle scripts, a lockfile entry declaring
`hasInstallScript` fails the build unless its name appears in the optional
`runtimePackage.allowInstallScripts` — which records the author's judgement that
the package runs without its script, and never causes the script to run.
It is the only route to that root pair: a `package.json` or `package-lock.json`
in the package root or in the Claude client-extension overlay is omitted, since
Claude would install it without the validation `runtimePackage` inputs receive.
The root name is matched case-insensitively, like inventory exclusions. Omitting
a declared overlay file degrades the client-extension component, so it follows
`onUnsupported`: an HN205 error by default, a recorded omission under `"warn"`.
An adapter may declare a named omission on an unsupported component; accepting
its qualified ID in `components.accept` reports HN205 as information while
retaining unsupported support and skipped counts (ADR-0031). This does not
accept invalid input, missing projectors, or required hook capabilities.

The same reasoning reserves the rest of Claude's native configuration against
the package root. `.mcp.json`, `hooks/hooks.json`, and anything under
`.claude-plugin/` are projector output, merged from the portable components and
the Claude client extension. A package-root file at one of those paths is
neither input, so it is a fatal HN503 rather than being copied there — it would
otherwise become the native overlay without passing the validation the portable
components receive. Move such a file under `com.anthropic.claude-code/` to
declare it as a Claude client extension. Unlike an omitted overlay file this is
not governed by `onUnsupported`: it is a package claiming the projector's own
output paths, not a valid component Claude cannot represent.

### 8.2 CLI target narrowing

Config defines the allowed target set; CLI flags only narrow it:

```
hooknostic build
hooknostic build --target claude
hooknostic build --target claude,codex
hooknostic check --target opencode
```

### 8.3 Compiler pipeline

```
load config
    ↓
load + bundle-safe evaluate source metadata
    ↓
build normalized Plugin IR
    ↓
resolve selected targets + version ranges
    ↓
capability analysis
    ↓
ERROR/WARN/INFO diagnostics
    ↓ (only if target set is buildable)
bundle portable runtime once
    ↓
compile per-target shims + manifests
    ↓
validate generated artifacts
    ↓
write hooknostic-build.json
    ↓
atomically commit dist outputs
```

The capability pass precedes final emission; semantic incompatibility is never discovered
after artifacts are partially written.

### 8.4 Self-contained target outputs

Each target directory is independently distributable; the small bundled runtime is
duplicated per target.

```
hooknostic.config.ts
hooknostic-build.json                   ← the build report, beside the config
dist/
├── claude/                          ← package and hooks in one plugin
│   ├── .claude-plugin/plugin.json
│   ├── hooks/hooks.json
│   └── runtime/hooknostic.mjs
├── codex/                           ← package and hooks in one plugin
│   ├── .codex-plugin/plugin.json
│   ├── .mcp.json
│   ├── skills/…
│   ├── hooks.json
│   └── hooknostic/hooknostic.mjs
└── opencode/                           ← delivery: "package"
    ├── package.json          ← exports["./server"]
    ├── index.js             ← the only module OpenCode loads
    ├── hooknostic.js
    ├── hooknostic-agent-plugin.js
    └── package/…
```

A target's package and its hooks share one `output`. A projection replaces that
output wholesale, so the projected package is necessarily the harness's hook
channel: Claude reads `hooks/hooks.json`, Codex its native manifest's `hooks`
key, OpenCode the module its `exports["./server"]` names. Core verifies this
rather than trusting it — every compiled hook artifact path must appear in the
returned plan, and a projection that drops one fails the target with HN301. A
projector may rewrite an artifact's contents (Claude merges its own hooks
document into the generated one); dropping the path would install a package that
looks complete and runs nothing, which nothing else in the build would notice.

OpenCode supports both project-file delivery (`.opencode/plugins/`) and package
delivery (`package.json` plus `exports["./server"]`); the emitted shape follows
`target.delivery`.

### 8.5 Build report

```json
{
  "schemaVersion": 2,
  "hooknosticVersion": "0.1.0",
  "source": "./src/hooks.ts",
  "targets": {
    "claude": {
      "status": "success",
      "adapter": "@hooknostic/adapter-claude@0.1.0",
      "requestedVersion": ">=2.1.139 <3",
      "capabilities": { "exact": 11, "emulated": 1, "approximate": 0, "unsupported": 0 },
      "projection": {
        "status": "success",
        "copiedFileCount": 4,
        "contentDigest": "sha256:…",
        "components": {
          "agent-plugin.skills": { "support": "exact", "discovered": 1, "emitted": 1, "skipped": 0 }
        },
        "omissions": []
      }
    }
  },
  "diagnostics": []
}
```

The report schema is versioned so CI tooling can consume it without parsing terminal
text.

Schema version 2 also permits `authorExclusions` on package and project target
reports: `patterns` lists the target's configured rules, and `matches` records
source `path`, `status` (`omitted` or `exposed`), and identifiable `component` and
`name`. Exposure records include `nativePath`, `reader`, and `writer` (or
`authored`). These records are separate from unsupported `omissions`. Target
`sourceFiles` lists retained source input; top-level `components.sourceFiles`
remains the aggregate inventory. Target `mcpServers` identifies retained MCP
commands. Project-command JSON includes these target reports. See ADR-0038.

## 9. Diagnostics and developer experience

### 9.1 Compiler-style diagnostics

Each diagnostic: stable code, severity, hook ID, source location when available, target,
capability, adapter/version context, remediation hint.

```
HN201 capability unsupported

  src/hooks.ts:18
  hook "approve-database"

  requires: tool.before.requestApproval
  target:   codex
  support:  unsupported

  The Codex adapter can observe and block at this lifecycle point,
  but cannot reproduce Hooknostic requestApproval semantics for
  the configured target range.

  Remediation: make the capability optional, add a target-specific
  fallback, exclude codex from this hook, or narrow the build target.
```

| Family | Meaning |
| --- | --- |
| HN1xx | Degradation/informational compatibility diagnostics. |
| HN2xx | Required capability/event/version incompatibilities. |
| HN3xx | Adapter generation or artifact validation failures. |
| HN4xx | Runtime contract violations (undeclared/unsupported effects). |
| HN5xx | Configuration or source-model errors. |

Initial codes: **HN101** degraded capability, **HN102** optional capability unavailable,
**HN201** required capability unsupported, **HN202** event unavailable, **HN203** target
version outside adapter data, **HN204** artifact mode unsupported, **HN205** valid Agent
Plugin component unsupported, **HN206** Agent Plugin component below the minimum fidelity
(still emitted under `onBelowMinimum: "warn"`), **HN301** adapter
generation failure, **HN302** output commit failure, **HN401** unsupported effect returned
at runtime, **HN501** invalid configuration or hook source, including a config or
hook source that fails while it loads (§10.3), **HN502** bundled CLI entry point,
**HN503** invalid Agent Plugin input, unsafe path, or unmergeable overlay,
**HN504** Yarn Plug'n'Play install outside Yarn's runtime.
A config or hook source that fails to bundle because it imports from
`@hooknostic/sdk` a name that `@hooknostic/sdk/schemas` exports, a schema that
moved there in 0.13.0, gets an HN501 remediation naming the subpath, the import
to write instead, and the upgrade guide. A name missing from the SDK's schemas
entry itself gets none: that import already names the subpath. For a config the
hint replaces the generic remediation, which follows it only when the bundle
failed for another reason too. `check`, `build`, `inspect --config`, `sync`,
`verify`, `recover` and `doctor` print it with the diagnostic, and their `--json`
lists it under `diagnostics` (the last four since #260). `dispatch`, which bundles the hook source itself, prints the
same text as an indented `Remediation:` line under its `failed to bundle entry`
error (#247).
**HN103** an effect was truncated or dropped by a runtime budget.
**HN104** a declared executable mode cannot apply to a skill the target discovers
in place. **HN105** a declared MCP environment names a server that cannot receive
it -- one `mcp.json` does not declare, or a remote server with no child to
receive a value -- so nothing is forwarded for that name; or a stdio server's
`env` declares a key that Windows treats as its own variable but Node's spawn
merges with another the generated launcher passes, such as `PLUGıN_ROOT` beside
`PLUGIN_ROOT`, so on Windows it never reaches the server. That one is reported
after projection, for each target whose output starts the server through the
self-resolving launcher, and only for a pair Windows was captured keeping apart.
Both are warnings. **HN106** an emitted
Agent Plugin component instance that the target harness treats differently from
the specification. Each is a deviation declared on the adapter's profile, and it
is fatal under `components.onDeviation: "error"` (ADR-0019). **HN107** project
wiring was written into a linked git worktree at a path the harness reads from the
root checkout instead, currently Codex's `.codex/hooks.json`. It is a warning, and
the message names the root checkout (ADR-0015). **HN108** a hook declares an optional
event field (`fields`) that the target produces below exact: an error where the field
is never produced, the `onBelowMinimum` severity where its level is below
`compatibility.minimum`, information otherwise or when accepted by id in
`compatibility.accept` (ADR-0027). **HN109** the zod package the SDK's `zod/v4`
import reaches (the first on its `node_modules` path, whether or not it provides
`zod/v4`) is outside the SDK's `zod` peer range, or has no readable version, so
the runtime bundles Hooknostic's own Zod instead. It is a warning, reported once
per build, and it names the version and path found, the range, and the copy
bundled. It names each Zod's path as HN110 names the SDK's: relative to the
configuration's directory when inside it, and saying so, and absolute
otherwise, as for a CLI installed outside the project, whose own Zod's path
may name a home directory. In a Plug'n'Play project, a Zod served from Yarn's
install, inside a zip archive or behind a virtual folder, is named
`from Yarn's Plug'n'Play install` instead of by its machine-specific cache
path: the project's Zod under Yarn's runtime, and Hooknostic's own under
`yarn hooknostic` (#256). Every other Zod is named by its path, relative or
absolute as above. A project with no reachable Zod gets Hooknostic's copy
without one.
User code that imports Zod still bundles the project's copy (ADR-0040).
**HN110** the CLI running a build and the project's `@hooknostic/sdk` are on
different releases, so the build would mix one release's SDK with another
release's compiler and shims. The CLI's version is the one it stamps into the
build report as `hooknosticVersion`; the SDK's is the `version` in the manifest
of the `node_modules/@hooknostic/sdk` that a walk from the configuration's
directory finds, the one the runtime bundles. A build resolves the SDK from
each file that imports it instead, so an SDK only a nested `entry` reaches is
not the one HN110 judges (#258). Any difference in version counts,
prereleases included, because the two are released in lockstep; build metadata
(`+local.1`) is ignored, as semver orders it. The message names the SDK's
directory relative to the configuration's directory when it is inside it, and
says so: `at node_modules/@hooknostic/sdk (relative to the config's directory)`.
A committed build report then names no machine's path when the SDK is inside
the configuration's directory; one outside it, such as a workspace root's
hoisted install, is named absolutely. In a Plug'n'Play project, an SDK served
from Yarn's install, inside a zip archive or behind a virtual
folder (`__virtual__`, Yarn 2's `$$virtual`), is named by that install instead:
`@hooknostic/sdk from Yarn's Plug'n'Play install is 0.11.9` (#225). Its path is
unreadable, and usually machine-specific: it runs through `__virtual__` into
Yarn's global cache, whose hash, depth and folder differ by machine. It is a
warning, reported at most once per run (`doctor --json` aside, below), even when
the configuration fails to load, so `check`, `build`, `sync` and `verify` all
report it beside a load failure that the skew may cause, and so does `recover`,
which reports it only beside a load failure. `doctor` makes its own check for
any configuration it is given, whatever its targets deliver and even when it
fails to load, after its version line and before the load, but only for an SDK
its own lookup finds (#257): where that line reads `not found`, as for an SDK
only `NODE_PATH` reaches, or `not looked up`, as in a Plug'n'Play project
outside Yarn's runtime, doctor's own check is silent. With project-delivery
targets, doctor also lists the report of the `verify` it runs, whose HN110 comes
from the build's lookup; that lookup walks `node_modules` as the version line's
does (#258), so neither warns about an SDK the version line reads as `not found`.
It never changes an exit code: `check` and `build` print it, `sync` and
`verify` list it with their other build diagnostics, and `doctor --json` lists
its own check's under a top-level `diagnostics`. That is the exception to once
per run: in a project run, the JSON's `project.diagnostics`, the `verify`
report, may repeat it. It is silent when no SDK
resolves, when either version is not valid semver, and in this repository's
workspace, whose examples resolve `packages/sdk` at the CLI's own version. The
SDK counts only when a `node_modules` folder in the config's directory or an
ancestor holds a `@hooknostic/sdk` with a `package.json`, or Yarn's runtime
serves a Plug'n'Play project: one that
only `NODE_PATH` (which pnpm's bin shims set) or a global folder reaches is not
the project's, as for `doctor`, and the build does not bundle it either (#246,
#258). It is also silent under another install's Plug'n'Play runtime, as under
`yarn dlx` in a Plug'n'Play project: looking up the project's SDK there would
load its runtime beside dlx's and break the build (#216); `yarn dlx` is
unsupported (ADR-0041). It is silent too for a CLI installed by npm inside
another Yarn Plug'n'Play project's tree and started with the project's own
`node -r ./.pnp.cjs`, which Yarn reports as served by that other project
(#269). Add
`hooknostic` to the project's devDependencies at the same version as its
`@hooknostic/sdk`, and run that CLI from the project directory:
`npx hooknostic`, or `pnpm exec hooknostic` in a pnpm project (a project made
by pnpm 12's `pnpm init` names pnpm in `devEngines`, so `npx` refuses to run
there), or `yarn hooknostic` under Yarn Plug'n'Play. Without a local install,
and always under Yarn Plug'n'Play, `npx` fetches the registry's latest instead.
Outside Plug'n'Play, `npx` and `pnpm exec` are both named rather than
detecting the package manager. The advice prints each install command with the
SDK's version (without build metadata) filled in, so it runs as printed (#259):
`npm install --save-dev --save-exact hooknostic@<version>` (npm would otherwise
save a `^` range), `pnpm add -D --allow-build=esbuild hooknostic@<version>`, or
`yarn add -D hooknostic@<version>` under Yarn Plug'n'Play. pnpm 12 refuses
esbuild's install script without `--allow-build`, and pnpm before 10.4 refuses
the option, so it is printed when the nearest `node_modules/.modules.yaml`
that names a pnpm release, pnpm's record of the install, names pnpm 10.4 or
later. With no recorded release it is left out of a `node_modules` project's
pnpm command, which may be an npm project, and kept, with a note for pnpm
before 10.4, in a pnpm Plug'n'Play project's. Under pnpm's `nodeLinker: pnp`,
which also writes `.pnp.cjs`, the advice is pnpm's, not Yarn's: the manifest
is pnpm's when the `.modules.yaml` beside it says `nodeLinker: pnp`, whatever
else is there, or, without that record, when `pnpm-lock.yaml` is beside it and
`yarn.lock` is not. The record wins because it shows who installed last:
Yarn's install deletes it (YN0031), while `pnpm import`, the way from Yarn to
pnpm, leaves `yarn.lock` beside pnpm's manifest and record. pnpm
Plug'n'Play is best effort, as `yarn dlx` is for Yarn: in the recorded capture
(`.capture/pnpm-pnp`, pnpm 12.21.0 on Windows) `pnpm exec hooknostic` built a
working artifact, and HN110 and doctor saw the project's SDK, but no suite
runs it. pnpm's runtime resolves a package through its directory, which Node
resolves by `main` alone, so the SDK names `main` beside `exports` (#259); an
SDK of 0.13.0 or earlier has none. Under `pnpm exec` HN110 is then silent,
doctor reports the SDK `not-found`, and a build bundles the CLI's own SDK for
its shims beside the project's for the hooks, the mix #258 fixed elsewhere;
`node node_modules/hooknostic/bin/hooknostic.mjs` avoids all three, as the
capture's bundle table shows. With pnpm's `symlink: false` no build resolves
the SDK at all, and pnpm 11's runtime, which is Yarn's, reads as another
install's, so HN110 is silent there as under `yarn dlx`.
**HN111** a hook budget exceeds the time the harness grants the target's
delivery, whatever native timeout the artifact declares. Today one case:
a Claude Code target with `delivery: "package"` whose `session.end` hooks
have more than 1,500 ms of handler budget between them. Each hook counts its
`timeoutMs`, or `runtime.timeoutMs` when it declares none. The hooks reference
gives a plugin's SessionEnd hooks 1.5 s in all by default, and the plugin's own
`timeout` does not raise it. In `.capture/claude-hook-outputs` (section 3) a
package-delivered hook doing 3 s of work was cancelled under a generated
`timeout` of 20 s; one doing none or 1 s finished. The generator decides it
from the SessionEnd entry it emits and hands it back through the compile
options' `warn`, never by reading `hooks.json` back. The budgets are summed
because the target's SessionEnd hooks run in turn in one dispatch under one
shared budget, so the warning is raised once per target, naming every hook and
the emitted timeout. It compares handler budgets, not the emitted timeout:
that always adds `runtime.processAllowanceMs`, which is plugin-wide, so lowering
it to silence the warning would shrink every other event's start-up margin.
The remediation names three ways out: lower `timeoutMs` to 1,500 ms or less in
all, which silences it; deliver the project way, whose settings-file
`timeout` raises the budget (to at most 60 s per the reference); or have users
set `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`. Silence is no guarantee: the
capture measured 1 s of work finishing and 3 s being cut, nothing in between.
It is always a warning: the build passes the generator a callback that stamps
the severity, so no `components.*` or `compatibility` setting turns it into an
error. The build report (`hooknostic-build.json`) records it with the other
diagnostics; the target's generated artifacts are byte-identical to a build
without it, and the build's exit status is unchanged. Project delivery,
other harnesses and other events never raise it.
**HN504** a build under a Yarn Plug'n'Play manifest needs a module from Yarn's
install that this process cannot read, because Hooknostic is running without
Yarn's PnP runtime: under plain `node`, `npx`, a global install or `pnpm dlx`.
esbuild reads Yarn's zip archives itself, but what Hooknostic reads beside a
module -- the SDK's manifest, licence notices -- would come back missing, so
the build fails instead of bundling around it. pnpm's `nodeLinker: pnp` never
gives it: pnpm serves packages from real directories under `node_modules/.pnpm`
(`.capture/pnpm-pnp`). `yarn dlx` loads a runtime, but
not the project's, so a build that needs Hooknostic's own Zod fails the same
way. It is an error, reported once per build, naming the module and the PnP
manifest, or under `yarn dlx` where Hooknostic's own Zod failed to resolve.
Under `yarn hooknostic` itself, where the CLI is in the project's install, a
failure to resolve Hooknostic's own Zod keeps esbuild's error instead. On
Linux with Node 22, `yarn dlx` sharing Yarn's global cache with the project
fails with HN501 "controlled by multiple pnpapi instances", whatever the Zod
version. Run Hooknostic through Yarn from the project, `yarn hooknostic`, with
`hooknostic` as a devDependency, or start a CLI installed elsewhere under the
project's runtime from the project directory with
`node -r ./.pnp.cjs <dir>/hooknostic/bin/hooknostic.mjs`. Every other
invocation, `yarn dlx` included, is unsupported (ADR-0040, ADR-0041).

#### HN502 — bundled CLI entry point

A hook source is *bundled*, not executed as a program, so the idiomatic ESM
main-module guard behaves differently than it does in the source tree:

```ts
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
```

After bundling, both sides of that comparison name the **generated artifact**,
so a guard that was dormant in the source becomes unconditionally true and its
command-line body runs on every hook dispatch. A command shim reads the event
payload before it loads the hook source, so the body finds stdin already
consumed. Whatever else it does still runs inside the hook. The command shim's
process guard (§10.3) keeps it from deciding the call. A body that throws
synchronously, or calls `process.exit`, while the hook source loads is reported
as an internal error, and the call proceeds without the hooks. An async
`main()` that rejects, or exits, later is reported once, and the hooks still
decide. Before the guard, both ended the process with a non-zero code and no
reply, and a non-zero exit can block: Copilot's `preToolUse` denies the call on
any, and on Claude Code exit 2 blocks a prompt or a compaction. The body's side
effects still happen on every dispatch, so HN502 still warns.

This only happens where the harness **executes** the artifact. An adapter
declares which it is via `shimExecution`: `"command"` (Claude, Codex, Copilot — spawned
as `node <artifact>`, so `process.argv[1]` *is* the artifact) or `"module"`
(OpenCode — imported in-process, so `process.argv[1]` stays the harness's own
entry and the guard remains false). Adapters that declare neither are treated
as unknown and never reported.

HN502 is therefore raised once per build, naming the command-executed targets it
affects. Keep the command-line entry point in a module the hook source does not
import, or gate it on an explicit environment variable.

Detection is a bounded regex over the bundle that requires an actual comparison
between `import.meta.url` and `process.argv[1]` — reading both values for
unrelated reasons is not reported. It is a warning, not an error, because no JS
parser is available to the published CLI to make the check structural.

### 9.2 Distinct commands

| Command | Question answered |
| --- | --- |
| `hooknostic check` | Would `build` succeed? Runs analysis, bundling, projection, and artifact validation in memory; writes no target artifacts. Trusted materializers still run and may use network or persistent caches. |
| `hooknostic build` | Check + stage + atomically commit target artifacts. |
| `hooknostic doctor` | Are installed harness versions detected and within validated ranges? Which hooknostic, project `@hooknostic/sdk` and Node.js versions are these? |
| `hooknostic inspect <target>` | Why does this adapter map a capability/event the way it does? |
| `hooknostic dispatch --target <id>` | What do these hooks decide for this portable event on this target, and what native reply follows? Runs the source in process (ADR-0023). |

## 10. Runtime and handler composition

### 10.1 One native hook dispatcher

One native entry point per lifecycle event/matcher group; portable handlers dispatched
internally ([ADR-0003](decisions/0003-one-dispatcher-composition.md)).

```
native lifecycle event
        ↓ adapter.decode(native)
normalized event
        ↓ handler A → apply mutation/context
handler B sees updated event
        ↓ handler C
composed HookResult
        ↓ adapter.encode/apply(result)
```

### 10.2 Composition rules (v0.1)

1. Sequential execution in declaration order after matcher filtering.
2. Input replacements apply immediately; later handlers see updated input. A
   replacement is read once, when accepted, into a frozen structural copy that keeps
   every value as the hook wrote it (`-0` included): the value the target validates,
   later handlers see, and the adapter emits. A later handler changes it only by
   returning a replacement of its own (ADR-0003, 2026-12-09 amendment). A payload
   that is not a JSON value is refused as HN401 when it is read. That includes an
   object the engine or host made with state no own property shows, whatever its
   prototype, for the kinds the runtime can tell. On every supported runtime, by
   checks that do not depend on Bun's engine-class self-check: typed arrays, `Date`,
   `Map`, `Set`, `Promise`, errors and most boxed primitives. On Node by those
   checks, but on Bun only while its engine-class check passes its load-time check
   and lists the class: `Blob`, `File`, web streams and event and encoding objects.
   On Bun only, under that same condition: `URL`, `Headers`, `WeakRef` and other
   natively implemented objects. On a Bun build nobody has observed, the union of the
   observed builds' lists applies once the load-time check passes there, an unlisted
   class refuses nothing, and a kind that build names differently is accepted until
   it is observed and listed. ADR-0003's 2026-12-10 note lists each kind tested per
   runtime, and the ones not detected (the `Intl` kinds tested, and `Temporal.Instant`
   on Bun 1.4.2 and 1.4.4). For any other object the copy, and so what an adapter
   writes, is only its own enumerable JSON data.
3. Context additions and notifications accumulate in declaration order, each under
   its own conservative configurable size cap.
4. `block`, `requestApproval`, `preventStop` and `blockContinuation` are terminal;
   `replaceInput`, `replaceOutput`, `updateShell`, `addContext` and `notify` are not. An effect is
   terminal iff applying it makes every later handler's decision unsound
   (ADR-0005, superseding the earlier rules 4-6).
5. Post-tool: output replacements apply immediately, read once as in rule 2.
6. Reserved (folded into rule 4 by ADR-0005).
7. No effect = continue unchanged. A returned list applies element by element under
   rules 1–6, each element validated on its own; a terminal effect before the end of
   the list rejects the whole list as HN401 (ADR-0025).
8. First terminal effect in declaration order wins; the runtime records the terminator.

### 10.3 Error and timeout policy

```ts
runtime: {
  onHookError: "continue",     // default for a general SDK
  timeoutMs: 5_000,
  processAllowanceMs: 5_000,   // build-time: time for the harness to start the process
  contextCharLimit: 16_000,    // accumulated model-visible context per dispatch
  notifyCharLimit: 2_000,      // accumulated user-visible notification text
}
```

Fail-open by default; security-sensitive users may opt into `onHookError: "block"`. It
turns a handler that throws or times out into a terminal block, recorded with the hook's
id and error, on every event whose `<event>.block` the target rates, at any fidelity. The
compatibility floor (§7.5) filters what a hook sees in `ctx.capabilities`, not this
policy (ADR-0039, 2026-12-15 amendment). Three such blocks are approximate, and the
policy reaches them at every minimum:

- Codex PreCompact. `continue: false` skips the compaction and interrupts the whole
  turn: `codex exec` exits 1.
- OpenCode 1.x `permission.request`. The ask is rejected through the server API, best
  effort.
- OpenCode 2.x `permission.request`, where the build admits the hook. The evaluation
  becomes a deny.

An effect dispatch refuses (HN401) is still judged by the failing hook's own view, so a
block below the floor cannot get through as a refused `block(...)`. The runtime provides
an `AbortSignal` and translates the timeout to native hook timeout settings where
possible. A timeout fails the handler before its signal aborts, so a handler whose
promise settles on the abort has still timed out, and its result is dropped.

`onHookError: "block"` also covers a failure of the hook *process*, where a harness has
a switch for it. Such a failure is one the dispatcher never sees: the process cannot
start, crashes, passes its native deadline, or prints an invalid reply. The Claude Code
and Codex generators then emit `onFailure: "block"`, only on the native events whose
`<event>.block` capability the target rates:

- PreToolUse, UserPromptSubmit, PermissionRequest and PreCompact, on both (Codex
  PreCompact observed on 0.173.0 and 0.175.0, ADR-0039's 2026-12-10 amendment).

A failed process then blocks what a failing handler blocks. So does a reply the
harness rejects, which is why every reply an adapter can send must be one its
harness accepts (`.capture/codex-reply-acceptance`). Claude Code honours this
from 2.1.295 and Codex from 0.173.0. It is emitted whatever the target range, because
the earlier builds that were tried ignore the key and keep failing open: Claude Code
2.1.238 and 2.1.294, and Codex 0.148.0 and 0.172.0. Claude Code 2.1.139 through 2.1.237
was not tried, and Codex 0.140.0 and 0.147.0 rest on a source read. The default emits
nothing. Other events
never get the switch: on Codex it would drop a SessionEnd handler, make a failing Stop
hook loop, and end the turn on SessionStart (ADR-0039, 2026-12-08 amendment;
`.capture/hook-on-failure`).

Shims also fail open on their own internal errors: a defect in Hooknostic, such as a
rewrite the host object will not take, must not become a block. A deliberate block is
not an internal error: the OpenCode shims, where a block is a throw, tell the two apart
by throwing blocks as a dedicated class. Every shim asks its block and
decode-error class checks through the runtime's `isInstance`, which answers false where
`instanceof` would throw, as it does on a revoked proxy.

One internal error does block, on OpenCode 2.x, whatever `onHookError` says (#355).
While a hook's `requestApproval` is due on `execute.before`, failing open would run the
call unapproved. So two internal errors are reported and then block the call: an
earlier hook's rewrite that cannot be written, and an approval request that cannot be
built.

`onHookError: "block"` governs hook failures only, not internal errors. A native command shim
that catches its own internal error still exits 0 with an empty or valid reply, so the
native switch above cannot turn it into a block. That includes a hook source that
throws while it loads: the shim reports it, and the call proceeds without hooks under
`"block"` too. An error the shim cannot catch, such as a bundle that fails to load or a
process that dies, is a process failure, and blocks where the switch is emitted.

A generated [Agent Plugins command](#131-standalone-agent-plugins-11-export)
reports invalid input or a caught module-load error on stderr and exits 1
without a decision. The standard has no `onFailure` key or process deadline
setting. A client can choose to prevent a prompt or tool call on process
failure. A successful denial from another command still wins.

Every shim reports what it fails open over, as
`hooknostic internal [<native hook>]: <message>`, with the stack on the following lines
under `HOOKNOSTIC_DEBUG`. The in-process shims (OpenCode v1 and v2, Pi) report through
the runtime's `reportInternalError` on `console.error`. The command shims (Claude Code,
Codex, Copilot) write `formatInternalError` and a newline to stderr, and still exit 0.
The report carries no HN code, because those name problems a hook author can act on,
and it is not deduplicated, like handler errors. Two things are never reported: a
deliberate block, and a payload the decoder says is not ours. The second stays silent,
apart from the command shims' `HOOKNOSTIC_DEBUG` "ignored payload" trace. Best-effort
posts, such as notifications, toasts, permission replies and stop-prevention messages,
keep their own silent catches, as their capability rationales state.

A command shim shares its process with the hook source, so it also guards that process
against code outside any handler (#186). The runtime's `guardCommandShim` is the first
thing each command shim installs, and it stays for the life of the process:

- **Async failures.** `unhandledRejection` and `uncaughtException` listeners report each
  error object once, in the internal-error format, and the shim carries on. Before the decision
  the hooks still decide. After it, nothing more is written to stdout. A rejection that
  `--unhandled-rejections=strict` raises as an uncaught exception first is reported once,
  from the rejection. Node warns against continuing after an uncaught exception; the
  shim continues anyway, because the alternative is an exit the harness may read as a
  block. Each `process.exit` throws a new error, so those are reported once per exit
  code.
- **`process.exit`.** The hook source's `process.exit` throws a `HookSourceExitError`
  (`the hook source called process.exit(<code>)`). At load it is a load error; inside a
  handler it is that handler's error, so `onHookError` applies and an intentional
  `process.exit(2)` no longer blocks on Claude Code. `onHookError: "block"` is the
  portable replacement. Where a throw cannot unwind (inside an `uncaughtException`
  emit, in a `beforeExit` loop, during `exit`, or once the shim finishes), it reports
  synchronously and leaves with the decided code, or 0 before one.
  - The guard learns it is inside an `uncaughtException` emit from
    `uncaughtExceptionMonitor`, which Node emits before every `uncaughtException`
    listener, including one the hook source prepends.
  - It resets that flag with a tick queued from the monitor, ahead of any tick a
    listener queues. So a listener's `process.nextTick(() => process.exit(1))` throws,
    is reported, and the hooks still decide.
  - Before the decision, `beforeExit` means the shim's own await can never settle.
  - An exit whose throw already reached `uncaughtException` and comes again with the
    same code means the hook source is looping on it. That happens with a listener
    that stays registered and exits again on the guard's own error, or with a
    `beforeExit` listener the hook source prepends ahead of the guard's. The second
    call leaves instead of throwing, so the loop ends on its second round.
  - A named `import { exit } from "node:process"` is caught too, because the guard
    syncs the builtin module's exports.

  The shim's own exits use the original function.
- **Exit-code pin.** An `exit` listener sets the exit code to the decided code, or 0
  before one, over a `process.exitCode` the hook source set and over Node's 13 for an
  unsettled top-level await. It is registered twice. One copy stays where the guard
  installed it, ahead of every `exit` listener the hook source adds, so a listener that
  throws, which makes Node skip the listeners after it, cannot skip that one. The other
  moves to the end of the `exit` listeners on every path into an exit the guard sees
  coming: finishing, the stub leaving, and `beforeExit`, which covers a loop that empties
  before the shim finishes, as under a top-level await that never settles. So a hook
  source's listener that resets the code runs before it. The forced exit after finishing
  uses the code decided by the time it fires, so a stray failure after finishing that
  raised it still counts. If that exit throws, because an `exit` listener of the hook
  source's threw, the shim calls it again; Node is leaving by then and skips the
  listeners.
- **Keep the decided exit code.** Each command shim records the decided code as soon as
  `apply` produces it, before it writes the reply. From then on a stray failure keeps
  the decided exit code, so it neither adds a block nor removes one: Claude Code's exit
  2 stays 2. The guard's writer uncorks a stderr a handler left corked, and a report
  starts on a line of its own after a block reason that did not end in a newline.
- **Not necessarily the reply.** An exit that cannot unwind and lands while the reply is
  still flushing leaves at once, with the decided code. So the reply itself can be cut
  short: Claude Code's block reason can be lost while stderr is slow, and on POSIX,
  where pipes are asynchronous, a JSON reply could be truncated. This is not a
  regression; before the guard such an exit ended the process with its own code.

Every shape the guard covers then ends on exit 0 or the decided code, the two exits each
harness's captured evidence covers. The guard targets accidental failures in the hook
source. A hook source that deliberately rearranges Node's process listeners can defeat
it, because the hook source runs as trusted code: Hooknostic is not a sandbox. It does
not cover these:

- `process.reallyExit`, which `signal-exit` wraps and the guard leaves alone;
  `process.kill(process.pid)`; `process.abort()`; or an `exit` listener added after the
  pin last moved to the end, such as one a `beforeExit` listener adds, or one added after
  the shim finishes when the forced exit ends it.
- An `exit` listener that throws while the process leaves from an exit the guard could
  not unwind inside an `uncaughtException` listener: Node exits 7. Elsewhere the pin
  ahead of it still sets the code, and the decided code stands; on a forced exit after
  finishing, the throw goes unreported.
- A listener of the hook source's own on `uncaughtException` or
  `uncaughtExceptionMonitor` that throws, or that exits ahead of the guard. For
  example, `(e) => { throw e }`, or a monitor listener prepended to call
  `process.exit(1)`: Node exits 7.
- `process.setUncaughtExceptionCaptureCallback(...)`, which makes Node skip the
  `uncaughtException` listeners: an uncaught exception is swallowed, with exit 0 and no
  report.
- `process.removeAllListeners("uncaughtException")`, which takes the guard's listeners
  with it: the next uncaught exception crashes the process the way Node does by
  default, with no reply and no report. The exit-code pin, an `exit` listener, still
  exits 0, or the decided code.
- `process.removeAllListeners()` with no argument, which removes the monitor, `beforeExit`
  and `exit` listeners as well. `finish()` restores only the exit-code pin, so an
  uncaught exception before then crashes with Node's own exit code, with no reply and
  no report.
- `process.removeAllListeners("unhandledRejection")` under
  `--unhandled-rejections=warn` or `warn-with-error-code`. Node then prints its own
  warning and raises nothing, so there is no Hooknostic report, and the pin exits 0.
  Under the default and `strict` modes Node raises the rejection as an uncaught
  exception, and the guard reports it from there.
- A line the hook source leaves unterminated on stdout or stderr. The guard tracks only
  what it writes itself, so a report that follows such a line is glued onto it.

The in-process shims leave the process to their host. `hooknostic dispatch` runs the
source in the CLI's own process and guards it (#189):

- It installs the guard once per run, since the guard owns process listeners, before it
  claims stdout. As each event starts it calls `scope()`, so a failure that recurs is
  reported against every event it reaches, and an exit that escaped in one event throws
  again in the next. Each event waits one zero-delay timer before the next starts, so a
  0 ms tail or a microtask rejection is labelled `[event N]`; that label is best effort.
- It decides 1 up front: until every result is written, a process the hook source ends
  is a failure, with some or all result lines missing, since they are written at the end.
  The two pins keep an `exit` listener the hook source added from resetting that 1 or
  skipping it by throwing. One added after the pin last moved can still change it, and
  a throwing one still ends an exit from inside an `uncaughtException` listener with 7,
  as listed above. The run then exits 1 if anything was reported outside a handler, and
  a report after the last result moves a 0 to 1. Dispatch's own 2 takes precedence, and
  handler errors stay 0. If dispatch itself throws, the CLI still releases stdout and
  finishes with 2, so a leaked handle cannot hold it open. A run that ends early skips dispatch's own cleanup, so the CLI also
  removes the staged hooks' temp directory from an `exit` listener.
- On a module target, whose shim does not intercept `process.exit`, the guard's `onExit`
  queues each exit code once per event. If the guard reports that exit, its line gets a
  note that the adapter's shim does not intercept it; otherwise the note gets its own
  line at the end of the event. Either way the run exits 1, and one exit is never two
  lines.
- A load that never settles is a load failure, and the run exits 2 with no results
  (#201). The config loads in a window, as for the other commands below: a
  `process.exit`, a rejection or a timer throw while it loads, or an event loop that
  empties under it, is its **HN501**, with the config's wording, and its staged
  directory is removed from an `exit` listener too. Every load of the hook source,
  including the fresh instance a command target takes for each event, gets a stall
  check only: a `beforeExit` listener that fails it as `failed to dispatch through
  entry <entry>: its top-level await never settles`, or `its default export is a
  thenable that never settles`. There is no window around the hook source, so a
  rejection or a timer throw while it loads stays a stray labelled `[event N]`, as
  above.
- `--unguarded` skips the guard and keeps the earlier behaviour. Only the
  `hooknostic` command installs it, claims stdout, removes staged hooks from an
  `exit` listener, or forces an exit. `dispatchEvents()` and the exported `runCli`,
  with or without an injected `io`, never do: they share the caller's process.

Every other command that evaluates the config or the hook source in the CLI's own
process (`check`, `build`, `sync`, `verify`, `recover`, `doctor`, and `inspect
--config`) runs that evaluation under the same guard (#193):

- It installs the guard on the first evaluation and keeps it for the life of the
  process. A command that evaluates nothing runs as before.
- Each load is a window: the `import()`, adopting the default export, and one
  zero-delay timer, so a microtask rejection or a 0 ms tail belongs to it. Each
  window starts with `scope()`, so an exit code that escaped earlier throws again
  there.
- A `process.exit`, a rejection or a timer throw inside a window fails that load,
  and so does an event loop that empties under it. The command reports it as
  **HN501**: `failed to load config|entry <path>: <message>`. A config's exit reads
  `the config called process.exit(<code>)`; the entry's keeps the runtime's
  `the hook source called process.exit(<code>)`. A load that can never settle
  reads `its top-level await never settles` or `its default export is a thenable
  that never settles`. The command exits 2.
- A throw while reading the entry's default export, from a getter or a proxy, is
  HN501 as well: `invalid plugin source: reading the default export threw:
  <message>`.
- The guard decides 2 up front: until the command finishes, a process that user
  code ends is a failure. An exit the guard cannot unwind, such as one from the
  source's own `uncaughtException` listener, leaves with 2 and a `hooknostic
  internal` line.
- A failure outside every window is a stray. It is reported as a `hooknostic
  internal` line, with its stack under `HOOKNOSTIC_DEBUG`, and the exit code
  becomes at least 2, so verify's drift exit of 1 becomes 2.
- The command leaves through the guard's `finish`, after flushing stdout and
  stderr, so a handle that user code leaked cannot hold it open. A consumer that
  closes stdout early does not fail the command. A run that ends early skips the
  load's own cleanup, so the CLI also removes each staged module's temp directory
  from an `exit` listener.

The limits:

- A stray does not hold back what the command writes. `build` or `sync` may
  already have written its output by the time a stray fails the command.
- Attribution is best effort. A failure after the window's zero-delay timer is a
  stray, even if the load scheduled it, and one inside a window is that load's,
  even if a module loaded earlier scheduled it. Two failures inside a window are
  strays instead: a second one in a window whose load already failed, and a
  rejection that comes before a synchronous throw from the same module
  (`Promise.reject(a); throw b`), since a load whose `import()` itself rejects
  gets no zero-delay drain. Either way the command exits 2.
- A stray is not attributed to a module, so one that the config's own
  `process.exit` causes keeps the runtime's wording, `hooknostic internal: the
  hook source called process.exit(<code>)`. Only a load failure names the config.
- A load that never settles while a handle it leaked keeps the loop alive still
  hangs, under `dispatch` too: the loop never empties, so there is no stall to
  detect. A load removes its staged module once its import resolves, so a run
  killed while it waits on a thenable default export leaves nothing behind. One
  killed before its import resolves, as under a top-level `await` that never
  settles, keeps its staged directory: a kill runs no `exit` listener.
- Only the `hooknostic` command installs the guard. `buildProject()`,
  `runProject()`, `loadConfig()`, the `run*` command functions, `dispatchEvents()`
  and the exported `runCli`, with or without an injected `io`, never do, and never
  replace `process.exit`, add process listeners, take over stdout, or force an
  exit. User code they evaluate runs in the caller's process as any module it
  imports would: a `process.exit` there ends the caller's process, and a handle it
  leaks keeps it alive.

Each native deadline is `ceil((sum of the event's handler budgets + processAllowanceMs) / 1000)`
seconds: the handler budgets bound what the dispatcher runs, and the allowance covers what
is not a handler — process start, stdin, decode and stdout flush. A harness that caps an
event's timeout gets as much of the allowance as fits, never less than zero, so only the
handler budgets themselves can make a build refuse (ADR-0039). The allowance is build-time;
the bundled dispatcher does not read it. One deadline has a third part: GitHub Copilot CLI's
`agentStop` entry adds the 1 s its dispatcher may wait for the stop transcript before any
handler runs, when a reaching hook declares `turn.stop.lastMessage` (ADR-0027, ADR-0039).

### 10.4 Process lifetime and state

Portable hooks are invocation-stateless
([ADR-0002](decisions/0002-invocation-stateless-contract.md)). v0.1 has no persistence
abstraction.

## 11. Adapter contract

### 11.1 Responsibilities

Declare ID + tested native version ranges; expose versioned capability matrices with
rationale; decode native events to canonical; encode/apply canonical effects to native
outputs; compile manifests/shims; detect installed versions for `doctor`; validate
generated artifacts; provide fixtures for every supported event/effect combination.

### 11.2 Interface

```ts
export interface HarnessAdapter {
  readonly id: string;
  readonly adapterVersion: string;

  supportedHarnessVersions(): VersionRange[];
  capabilities(target: TargetSpec): CapabilityMatrix;
  detect?(): Promise<DetectionResult>;

  compile(
    plugin: PluginIR,
    target: TargetSpec,
    bundle: RuntimeBundle,
  ): Promise<GeneratedArtifact[]>;

  validateArtifacts?(
    artifacts: GeneratedArtifact[],
    target: TargetSpec,
  ): Promise<Diagnostic[]>;

  runtime: RuntimeAdapter;
}

export interface RuntimeAdapter {
  decode(nativeEvent: unknown, invocation: InvocationContext): Promise<HookEvent>;
  apply(
    result: HookResult,
    nativeEvent: unknown,
    invocation: InvocationContext,
  ): Promise<NativeHookResult>;
}
```

### 11.3 Tolerant decoding

Validate only the fields needed; retain unknown native fields in `event.raw`; canonical
objects and generated native outputs are strict. Never invent missing correlation IDs or
reinterpret unsupported control semantics.

### 11.4 Versioned capability data

```ts
// Illustrative -- a fake harness; real profiles live in
// packages/adapter-*/src/profile.ts and docs/harness-support.md.
const capabilityProfiles = [
  { range: ">=1.0 <1.5", matrix: fooV1Capabilities },
];
```

When a requested range overlaps incompatible profiles, resolve the least-capable
guaranteed intersection or require the user to narrow the range. Never assume the newest
profile for a broad range.

A requested range is read as the builds it admits: stable builds only unless it names a
prerelease (node-semver's `<X.Y.Z-0` for `<X.Y` names none), and a prerelease of the build
a profile starts at belongs to the profile that ends there, never to the one whose
evidence starts on the stable build. `inspect` and `doctor` read ranges the same way
([ADR-0043, amendment of 2026-12-15](decisions/0043-capability-evidence.md#amendment--2026-12-15-which-builds-a-target-range-holds)).

## 12. Initial target adapters

### 12.1 Claude Code

Plugin mode: `hooks/hooks.json` invoking the bundled Node runtime via plugin-root
placeholders, plus `.claude-plugin/plugin.json` for standalone artifacts. Prefer exec
form (`command` + `args`). JSON stdin → decode → dispatch → structured JSON/exit
behavior. Preserve event-specific blocking distinctions; never use exit 2 as a generic
deny where Claude does not honor it.

### 12.2 Codex

Local mode: repo-level `.codex/hooks.json` invoking the bundled runtime under
`.codex/hooknostic/`. Codex loads these hooks only for trusted projects and requires
per-hook trust (or an explicit trust bypass); generation never modifies trust state.
Some tool paths bypass hooks, so `tool.before.observe` is documented as tool-path
coverage, not a security boundary.

### 12.3 OpenCode

Local mode: bundled JS module under `.opencode/plugins/`. The module returns native
callbacks (`tool.execute.before/after`, permission/session events), normalizes each
event, invokes the same portable runtime, and applies effects by mutating callback output,
throwing, or posting back into the session (v1 `client.session.promptAsync`, v2
`session.synthetic`: the only channel for stop prevention and notification) per OpenCode semantics. Persistent module memory is never exposed as a
feature.

### 12.4 Capability matrices are adapter-owned

Matrices are built from current docs + verified fixture behavior, with rationale and
source/date metadata for every non-exact mapping. The CLI renders matrices from
adapter-owned facts; this document is not normative truth for any cell.

## 13. Agent Plugins projection

### 13.1 Standalone Agent Plugins 1.1 export

`format` selects the [published wire contract](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md).
For an entry-only export, `definePlugin` supplies the name and optional version
and description. Use a valid portable name; the compiler does not rename it.

```ts
// hooknostic.config.ts
import { defineConfig } from "@hooknostic/sdk";

export default defineConfig({
  entry: "./src/hooks.ts",
  targets: {
    portable: { format: "agent-plugins", specVersion: "1.1.0", output: "./dist/portable" },
  },
});
```

```ts
// src/hooks.ts
import { addContext, block, definePlugin, hook } from "@hooknostic/sdk";

export default definePlugin({
  name: "review",
  hooks: [
    hook("session.start", {
      id: "welcome",
      capabilities: { "context.add": "required" },
      run: () => addContext("Review the changelog before proposing a release."),
    }),
    hook("prompt.before", {
      id: "release-gate",
      capabilities: { block: "required" },
      run: ({ prompt }) => prompt === "Release now" ? block("Request a review first.") : undefined,
    }),
  ],
});
```

```sh
hooknostic inspect portable --config hooknostic.config.ts
hooknostic check --target portable
hooknostic build --target portable
```

Distribute the output directory. It contains `plugin.json`, a single
`hooks.json` and, for generated hooks, `runtime/hooknostic.mjs`. The host needs
`node` on its executable search path (the build reports the supported range).
The command loads bundled code from the moved package. `ctx.plugin.root` is
its current directory root, `harness.id` is `agent-plugins`, and there is
no harness version. The received standard input survives as `event.raw`.

- `session.start` maps to `SessionStart` (a new root session) and can add
  context. `prompt.before` maps to `UserPromptSubmit` and can add context
  or deny with a nonempty reason. Clients must send external submissions
  and should omit internal tasks. Copilot sends both. No opinion emits zero
  bytes. `dispatch` simulates the TypeScript group only: supply `session.id`,
  absolute `session.cwd` and, for a prompt, `prompt`.
- `tool.before` maps to `PreToolUse` and can deny the pending call with
  `block(reason)`. `tool.after` maps to `PostToolUse` and can add context
  to a completed result, including a reported failure. See
  [tool hooks](#tool-hooks-in-a-standard-package) for matcher restrictions.
- `turn.stop` maps to `Stop` and can [request a continuation](#continuing-after-a-response)
  after a normal root response. The client reports whether the current work
  is already a continuation.
- Hooks apply by default. Scope a native-only hook with `targets.exclude:
  ["portable"]` or include only the named native targets. A missing event,
  required effect or declared field fails export even with a warning policy.
  An entry alone must have at least one applicable hook. Unsupported optional
  effects follow `optionalUnavailable`; check `ctx.capabilities.has` at runtime.
- Keep the selected TypeScript hooks for each event [stable](decisions/0059-agent-plugins-stable-declarations.md).
  The generated command checks their ids, order, matchers, capabilities,
  fields and timeouts against the build before matching any hook. A mismatch
  fails that command without a decision, even under `onHookError: "block"`.
  Read installation settings [inside `run`](writing-hooks-safely.md#load-a-portable-guards-policy-inside-run).
- Each TypeScript handler gets [its own copy](decisions/0060-agent-plugins-private-events.md)
  of the original event, including `raw`. A logger can redact its copy of
  `tool.input` while the next guard still sees the pending call. `tool.profile`
  stays read-only. Return an effect to influence the group's reply.
- Add `components: { root: "./plugin" }` to include a package, or use it
  instead of `entry` to re-export without generating a runtime. With both
  sources the names must match and declared versions cannot conflict.
  The manifest wins; missing version and description come from the entry.
  A 1.0 source is revalidated as 1.1. Migrate or explicitly exclude its
  opaque root `hooks.json` first. Direct project skills/MCP, `runtimePackage`,
  `mcpEnvironment`, native skill tokens and invocation policies cannot be
  projected into a standalone standard package.
- Declare `$schema` once. Conflicting versions invalidate a document even
  for a 1.0 target: the order of two manifest keys must never decide whether
  a guard is discovered. Reading or exporting 1.1 also checks for repeated
  standard fields in `plugin.json` and `mcp.json`, including on upgrade.
  A repeated plugin name is fatal. A repeated server name or setting fails
  by default; `components.onInvalid: "warn"` skips that server and reports
  its JSON pointer. A repeated `mcpServers` key affects the whole component.
  A 1.0-only build keeps the last value when the version is unambiguous.
- Use a [reverse-domain namespace](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#8-extensions)
  such as `org.example.editor` for each key in `extensions`. Ordinary loads
  accept arbitrary names. When writing 1.1, including upgrades, Hooknostic
  requires at least two nonempty dot-separated parts without whitespace,
  control characters, `/` or `\`. HN503 points to the key in the manifest,
  selected MCP server or selected handler, even with `onInvalid: "warn"`.
  Hooknostic neither verifies domain ownership nor interprets nested keys.
- All five authored event arrays are supported. Commands, repeated entries
  and extensions retain their order and contents. One generated command per
  applicable event follows the authored ones. Only the TypeScript chain
  within that command runs in declaration order. A client can run the
  independent commands in any order. Re-import treats a bundled command as
  opaque; adding another entry that needs the same runtime path is an error.
  Excluding just the old bundle leaves its registrations pointing at the
  new one. A prompt command would run the new prompt hooks twice, or
  silently stop guarding prompts if the new bundle only handles session
  starts. Both fail with HN503. Keep the old script at a separate path and
  update its registration, or explicitly remove the old registration.
  `node ./runtime/hooknostic.mjs UserPromptSubmit` names the same script
  as the generated command because the client starts it in the plugin root.
  The check recognizes direct `node` and `node.exe` launches, including
  `--`, common Node options and Windows path aliases. It does not follow
  wrappers or interpret unknown options.
- In a standalone export, `node review.mjs`, `node ./review.mjs` and
  `node ${PLUGIN_ROOT}/review.mjs` all require the exact file `review.mjs`,
  with matching case. Include it or supply it with `components.materialize`.
  HN503 points to the command if the file is missing after exclusions.
  Use `node tools/index.js` instead of `node tools` and `node release.js`
  instead of `node release` when those are the files you ship. Node's fallback
  lookup can run a different file after an exclusion. The check covers the
  direct package entry file, not external paths, script arguments or imports.
- Exclude `hooks.json` via `components.excludeFor` to omit the authored file
  for one target, or use `components.excludeHookEventsFor` to omit specific
  [authored events](decisions/0053-agent-plugins-event-selection.md).
  An invalid selected handler always fails the build. HN503 points to
  `/command` or `/args/N` for a NUL character or an unpaired surrogate:
  the command could fail to launch or receive a different policy string.
  Empty arguments, spaces and valid Unicode pass through literally. For a
  `./` command, declare its path in `components.executableFiles` or provide
  it as a materialized executable. Bare commands are host requirements.
  `check` and `build` never run authored handlers to test availability.
- If a selected `hooks.json` command might lose a `node_modules` directory
  to the default exclusions, `check` and `build` fail with HN503. This
  includes re-imported packages and native delivery. If the root directory
  contains only development tools, set `components.exclude: ["node_modules"]`.
  For a nested one, name its path relative to `components.root`. The
  [rule applies per target](decisions/0053-agent-plugins-event-selection.md#source-dependencies-2026-12-20)
  after file and event selection. `checkAgainst` uses the export's exclusions.

Without `checkAgainst`, the report says `agent compatibility: not checked`.
To check the **same directory** against a client, add `checkAgainst: ["editor"]`
and configure `editor` as a native package target. Run `hooknostic check
--target portable` or `hooknostic build --target portable`. This uses the
client's adapter and entire requested range without selecting `editor` for
output or changing which hooks apply. With a 1.1 source, set
`components.targets: ["portable"]` if you also build the native target with
just the entry. A native build checks its own distinct artifact.

[`dispatch`](testing-your-hooks.md#agent-plugins-11-exports) checks each
client's support for all selected TypeScript groups before running the first
event. It uses the standard protocol for the simulation. Only `check` and
`build` validate the actual package and its authored commands.

The first [direct client profile](../.capture/agent-plugins-copilot/README.md)
covers Copilot CLI 1.0.128 and 1.0.129 on Windows and Linux x64 for headless
`-p` root sessions and text prompts, via `--plugin-dir`, a local marketplace
or a git marketplace. Pin the client's `version` to one of those builds or
their exact union. A caret range includes unverified builds. The profile
checks hook-only packages with `SessionStart`, `UserPromptSubmit`,
`Stop` and
[generated tool groups](#tool-hooks-in-a-standard-package), no
extensions, and `.mjs` modules at the root or under `runtime/` (filenames
with ASCII letters, digits, dots, underscores and hyphens). Commands use
`node` with a packaged `${PLUGIN_ROOT}/…mjs` script and optionally the event
name or `${PLUGIN_DATA}`. Node must be on the client's PATH. This verifies
delivery under the reported conditions, not the behavior of your code.
An uncovered build, missing route, additional component or unverified
handler fails with HN205, even if a native projection could support it.

**A portable prompt does not prove user intent.** Copilot also runs
`UserPromptSubmit` for [internal task delegation](../.capture/agent-plugins-copilot/README.md#can-a-guard-identify-a-delegated-prompt).
Submitting the exact task text externally in the same session produced
identical input. A guard can block the child request while the parent
continues. Do not filter repeated text: that would skip a real submission.
See [the worked example](tutorials/05-portable-hooks.md#check-a-specific-client)
and [ADR-0058](decisions/0058-agent-plugins-prompt-origin.md).

When passing multiple `--plugin-dir` arguments, use **distinct `name`
values in `plugin.json`**. Copilot [warned and skipped the second directory](../.capture/agent-plugins-copilot/README.md#what-if-two-plugins-have-the-same-name)
even though the folder names differed. A prompt that only the skipped
guard would have denied reached the model. Both same-name guards ran when
installed from separate marketplaces. `check` verifies the package; the
installer controls which directories Copilot loads.

When a probe covers the requested builds and a selected event, `check`
and `build` explain what went wrong with direct delivery. For example,
[Copilot's older build](../.capture/agent-plugins-copilot/README.md)
skipped the prompt guard. [Codex rejected the manifest](../.capture/agent-plugins-boundaries/README.md#will-codex-install-a-standard-11-manifest)
before it could see any hooks. `inspect --component agent-plugin.hooks.SessionStart`
shows the direct result even where a separate native build can translate
the event. Its JSON names the direct controls as `directCounterEvidence`,
separate from `evidence` for a working route and `counterEvidence` for
failed translation. A range that also includes untested builds gets no
such explanation.

Successful installation alone is insufficient. In the
[Claude Code probes](../.capture/agent-plugins-boundaries/README.md#which-claude-code-installations-run-hooks)
the marketplace listed the standard export as enabled, but its session,
prompt and stop commands never ran. With two enabled native plugins of
the same name from different marketplaces, only one ran hooks. Claude Code
therefore needs a [separate native build](#translating-sessionstart-and-stop-for-claude-code)
and an explicit installation assumption. It cannot satisfy `checkAgainst`.

Format targets use neither `adapter`, `version`, `delivery` nor native
packaging options and have no `sync` or `verify` placement.

Selecting a format target produces build report schema 3 (`check --json`:
schema 2). Its `format` and `specVersion` replace `adapter` and
`requestedVersion`. `standard` records command pointers, ordered hook ids,
requirements, external commands, the output digest and requested clients.
For generated groups, `standard.failurePolicy` reports `onHookError` and
maps each event that can deny on a handler error to its block capability
in `denyOnHandlerError`. This map is empty under `"continue"`. Under
`"block"`, even an observer can trigger a denial, so a generated-only
route must cover that capability too. `moduleLoadFailure: "failed-invocation"`
and `processFailure: "client-decides"` distinguish a
[failed command](writing-hooks-safely.md#load-a-portable-guards-policy-inside-run)
from a denial. Re-importing the command does not recover its policy.

`standard.clients` records the direct route's scope, evidence and any
package-specific problems. For a generated-only route, `generatedEvidence`
lists the additional installation probes covering the requested builds.
Native-only selections
keep build schema 2 and check schema 1. All selected outputs commit together.
If a 1.1 build stops before generation, `SKIP` means the target never
reached final validation. `check --json` reports `ok: false, skipped: true`
for that target. Run `check --target portable` to check it independently.
When validation does run, `check` keeps each completed verdict. A failed
`build` marks uncommitted siblings `skipped` even if they passed validation.

Each object in a generated command's input must have [unique JSON
keys](decisions/0065-agent-plugins-repeated-input-keys.md). A repeated
key fails the invocation before loading the plugin, even with
`onHookError: "block"`. JSON Lines simulations check the same rule
before running the first event.

#### Tool hooks in a standard package

The client can omit `tool_profile`. A guard filtered by kind could miss a
call before it gets to check for missing data. Write the policy in an
unfiltered handler. For example, this guard permits only a recognized file
read or a file modification containing no move or delete. It blocks every
other call, including an unclassified one:

```ts
hook("tool.before", {
  id: "review-files",
  targets: { include: ["portable"] },
  fields: ["tool.profile"],
  capabilities: { block: "required" },
  run({ tool }) {
    const profile = tool.profile;
    if (profile?.name === "file.read") return;
    if (profile?.name !== "file.modify") return block("Expected a recognized file operation.");
    for (const op of profile.input.operations) {
      if (op.kind === "move") return block(`Review the move from ${op.from} to ${op.to}.`);
      if (op.kind === "delete") return block(`Review deletion of ${op.path}.`);
    }
  },
});
```

Returning nothing expresses no opinion. A denial covers the entire call.
`match.kind` fails export even on observers. A hook that only observes or
adds context can explicitly use `match.nativeName`; the build warns that
the name is client-specific. A guard cannot use it, even with optional
`block`. The wire has no result for input or output replacement, a request
for approval, pre-tool context or `blockContinuation`.

`tool.profile` is read-only. Narrow it by `name`: `shell`, `file.read`,
`file.modify`, `mcp`, `web.fetch` or `web.search`. Read `input` and, for a
completed call, `result` in the [standard's spelling](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#736-pretooluse).
For example, `profile.result?.exit_code` on a shell call can be nonzero.
Absent, unknown or malformed profiles leave the view undefined. The
client's own `tool.nativeName`, `tool.input`, `output` and `raw` survive.
The format supplies no `tool.cwd` or native shell, file or MCP argument
mapping. [ADR-0051](decisions/0051-agent-plugins-tool-profiles.md) explains why.

**Exact numbers.** `tool.input`, `output`, `tool.profile` and `raw` use
JavaScript numbers. For a numeric id that might lose digits, read its
[original text](decisions/0061-agent-plugins-number-text.md) with
`ctx.rawNumberText?.("/tool_input/release")`. The path is a JSON Pointer
into the received `raw` object. For example, `/tool_profile/input/arguments/id`
addresses an MCP argument. Check `tool.profile` first when relying on the
profile's meaning. Missing values, strings and invalid pointers return
`undefined`. See [testing numeric ids](testing-your-hooks.md#testing-numeric-ids).

An MCP argument or result can contain a valid JSON number outside the range
of JavaScript numbers. The [profile stays available](decisions/0063-agent-plugins-mcp-overflow.md):
`1e309` becomes `Infinity` in both the profile and `raw`. Use the original
text when recording that value; `JSON.stringify` would write `null`.

For `dispatch`, supply `correlation.toolCallId`, `tool.nativeName` and
`tool.input` as well as the session. Add `output` for `tool.after`. To
simulate a recognized call, include `tool.profile` with a result only on
`tool.after`. Omit `tool.kind`; the decoder assigns it. A supplied `raw`
must agree with the event. In JSON Lines this includes the [exact spelling
of repeated numbers](decisions/0064-agent-plugins-fixture-number-agreement.md).
Declare `fields: ["correlation.toolCallId"]` when reading the id in a hook.

`dispatchEvents()` takes [JSON data](testing-your-hooks.md#object-fixtures)
for standard exports. It checks the whole batch before dispatch and copies
each occurrence of a reused object as a separate value. For instance, use
`{}` to simulate an absent field, rather than `{ reviewer: undefined }`.

**Checking tool hooks on Copilot.** Keep the TypeScript `entry` and run
`hooknostic check --target portable` with `checkAgainst: ["editor"]`.
The verified builds can deliver `PreToolUse` observations and denials
and `PostToolUse` observations and context, including on delegated calls.
The check permits `tool.profile`. It fails with HN205 if any selected
hook declares `correlation.toolCallId`: [two calls can share an id in one
session](../.capture/agent-plugins-boundaries/README.md#does-the-call-id-identify-a-unique-pending-call).
If your hook pairs calls by id, keep the declaration. Reading `raw` instead
does not make the id unique.

An authored or re-imported tool command has no field declarations to
check. `inspect editor --component agent-plugin.hooks.PreToolUse` therefore
reports the authored route as unsupported and explains the narrower
`checkAgainst` route. A standalone export still accepts these commands
and passes through the id. See [ADR-0054](decisions/0054-agent-plugins-generated-groups.md).

#### Continuing after a response

At `Stop`, the root agent has finished a response and would yield control.
Use `preventStop` to ask it to continue. For example, request one review
pass, then abstain when the client reports that a hook already requested
the current work:

```ts
import { hook, preventStop } from "@hooknostic/sdk";

const review = hook("turn.stop", {
  id: "review",
  targets: { include: ["portable"] },
  fields: ["continuationActive"],
  capabilities: { prevent: "required" },
  run({ continuationActive }) {
    if (continuationActive === false) return preventStop("Check the changes against the original request.");
  },
});
```

`continuationActive` applies to the current work, regardless of which hook
requested it. It is optional in the SDK. Test for `=== false` to avoid
requesting work when the flag is unknown. For a format target, `dispatch`
requires `true` or `false` alongside `session.id` and `session.cwd`. The
wire supplies neither `lastMessage` nor a continuation count. This event
does not signal a subagent stop, cancellation or session end.

The same hook can target native Claude Code, Codex and Copilot CLI by
including those target names in `targets.include`. The native boolean
`stop_hook_active` supplies the value. Copilot also sends `turn.stop`
for a child, where the flag is unreliable and the decoder omits it.
Its native `turn.stop.prevent` is approximate: a block there only requests
a follow-up on the [root](../.capture/copilot/README.md#root-and-child-continuation-flags).
In `-p`, even [the same plugin's native prompt guard](../.capture/agent-plugins-copilot/README.md#can-a-plugins-own-prompt-guard-block-preventstop)
can see the instruction and prevent the follow-up.

`preventStop()` sends `hooknostic: continue working`. An explicit empty
string produces HN401 and lets later hooks run. A valid instruction ends
the TypeScript group. The client combines successful reasons from independent
commands into **one** continuation request, subject to its own limits.
The response already produced stays in place. See
[ADR-0052](decisions/0052-agent-plugins-stop.md).

#### Named Agent Plugins 1.1 packages

Use a named package target to build for a specific client. For example,
given a 1.1 `plugin.json`, `hooks.json` and the scripts they reference in
`./plugin`, this builds two different packages:

```ts
import { defineConfig } from "@hooknostic/sdk";

export default defineConfig({
  components: { root: "./plugin" },
  entry: "./src/hooks.ts",
  targets: {
    editor: { adapter: "copilot", version: "1.0.129", delivery: "package", output: "./dist/editor" },
    portable: { format: "agent-plugins", specVersion: "1.1.0", output: "./dist/portable" },
  },
});
```

Both keep authored commands in the root `hooks.json`. In `portable` the
TypeScript hooks become standard commands there too. In `editor` they use
Copilot's native dispatcher in `com.github.copilot/hooks/hooks.json` and
keep `ctx.harness.id === "copilot"`. This matters on resume: Copilot's
native `session.start` fires again with `how: "resume"`, while portable
`SessionStart` runs only on a new session. Either source can deny a prompt.
The order of the TypeScript chain is local to its dispatcher.

Native Copilot `prompt.before` hooks can declare
`fields: ["correlation.agentId", "correlation.parentAgentId"]`. For a
delegated `explore` task, those were the child and parent session IDs.
They are optional: absence does not establish user origin. `UserPromptSubmit`
has neither field, so a TypeScript hook that declares either needs to be
scoped out of a standard export.

The [direct profile](../.capture/agent-plugins-copilot/README.md) requires
at least one portable command. The selected commands determine which
TypeScript hooks can run natively in the **same** package:

- With `SessionStart`, `UserPromptSubmit` or both, you can include any
  combination of native `session.start`, `prompt.before` and `turn.stop`.
  A [native review hook](../.capture/agent-plugins-copilot/README.md#native-stop-without-portable-stop)
  can ask for a follow-up without a `Stop` command in `hooks.json`.
  A portable prompt guard skips that follow-up. A [native prompt guard](../.capture/agent-plugins-copilot/README.md#native-prompt-and-stop-in-one-named-build)
  sees the instruction and can block it, even in the same plugin.
- With `Stop`, optionally alongside either or both of those portable events,
  you can include native `session.start`, `turn.stop` or both. The
  [installation checks](../.capture/agent-plugins-copilot/README.md#native-session-and-stop-hooks-alongside-portable-stop)
  saw two portable instructions and one native instruction reach a single
  follow-up. All three hooks saw the flag change to `true`.

In either case, a required `turn.stop.prevent` is `approximate` on Copilot.
It only works on the root and a native prompt guard can block the
follow-up. To accept that limit, set `compatibility: { minimum: "approximate" }`
on `editor`.

Combining portable `Stop` with a native `prompt.before` fails with HN205.
Copilot sends the [continuation instructions](../.capture/agent-plugins-copilot/README.md#native-prompt-hooks-and-portable-stop)
through the native prompt handler again. Portable `UserPromptSubmit` ran
for the submission and skipped the continuation. To keep a prompt
guard and `Stop` together, build the standard package with
`checkAgainst: ["editor"]` or scope the TypeScript prompt hook to
`portable` and keep an authored portable guard in `editor`.

If you need a native prompt hook in `editor`, you can keep authored
`Stop` commands in `portable` and omit them from `editor`. A TypeScript
`turn.stop` hook selected for `editor` still runs natively:

```ts
import type { ComponentConfig } from "@hooknostic/sdk";

const components = {
  root: "./plugin",
  excludeHookEventsFor: { editor: ["Stop"] },
} satisfies ComponentConfig;
```

`check` and `build` list the omitted source pointers, including repeated
commands. In JSON see `projection.authorExclusions.hookEvents` on a named
target or `standard.authorExclusions.hookEvents` on a format target.
`checkAgainst: ["editor"]` on `portable` still checks the full export.
Keep dependent handlers together if one initializes state the other needs.

Omit `entry` to deliver just the authored commands, including an existing
portable export of supported events. Its bundled commands are opaque.
For tool hooks, use `checkAgainst` on the original TypeScript export.
Adding a new dispatcher
that would overwrite an existing runtime fails the build.

Even after excluding your own `Stop`, a native prompt hook can add context
to or block [another plugin's continuation](../.capture/agent-plugins-copilot/README.md#can-a-siblings-stop-reach-a-native-guard).
There was no origin field on that native prompt. An authored native registration, another component,
or an uncovered version fails the build. Project delivery requires 1.0.

```sh
hooknostic inspect editor --config hooknostic.config.ts --component agent-plugin.hooks.UserPromptSubmit
hooknostic check --target editor --json
hooknostic build --target editor
```

`inspect` lists the verified native combinations for each portable event
(`nativeCompanions` in JSON). `requires` names a required portable event.
Every event in `requiresNative` must be selected for the target. All
selected hooks must fit one combination. `check` and `build` also
validate the final files. `projection.direct` reports the route, authored
JSON pointers, native hook ids and the evidence for each. Its `scope`
explains when the plugin's own guard can block its follow-up. A successful
`editor` check applies to `dist/editor`; add `checkAgainst: ["editor"]`
to `portable` to check `dist/portable` as well.

#### Translating SessionStart and Stop for Codex

Use this when you have a 1.1 package with `SessionStart`, `Stop` or both
and want to install it through a local Codex marketplace. The input can be an
earlier standalone export, including a bundled TypeScript group. The
consumer needs only that directory. No `entry` or project SDK is needed.

```ts
export default {
  components: { root: "./plugin" },
  targets: {
    editor: {
      adapter: "codex",
      version: "0.179.0",
      delivery: "package",
      output: "./dist/editor",
      hookBridge: {},
    },
  },
};
```

Point the marketplace entry at `dist/editor`. Codex loads its native
`.codex-plugin/plugin.json` and a single native `hooks.json`. The
portable package lives under `portable/` inside the installation. Each
command sees that directory as its working directory and `PLUGIN_ROOT`,
the project's absolute path as input `cwd`, and the installation's
persistent directory as `PLUGIN_DATA`. The bridge creates that directory.
On resume the native start fires again but portable `SessionStart` does not.

`Stop` runs after a normal root response, even an empty one. On the first
response, all successful `continue` reasons from all installations go into
**one follow-up**. Each reason is enclosed in bracket lines so that even
whitespace-only text survives. A continuation runs the commands again with
`continuation_active: true`. They can observe that response and update state,
but the bridge will not ask for another pass. The flag covers requests from
other hooks too. A new external prompt resets it, including on resume.
Independent native hooks can still request work. The bridge reports an
unhonored request on stderr; `codex exec` did not display that notice in
the [installation probes](../.capture/agent-plugins-boundaries/README.md#translated-stop).
See [ADR-0056](decisions/0056-agent-plugins-stop-bridge.md).

The [tested route](../.capture/agent-plugins-boundaries/README.md#translated-packages)
covers Codex CLI 0.179.0 and 0.180.0-alpha.8, Windows and Linux x64,
`codex exec`, with Node on PATH. Use `node` with a first argument such as
`${PLUGIN_ROOT}/start.mjs` or `${PLUGIN_ROOT}/runtime/hooknostic.mjs`.
Additional arguments are passed separately, with only the two reserved
placeholders expanded once. The selected package must have at least one
command and contain only the two standard documents and `.mjs` files at
the root or under `runtime/`. Extensions, other portable events, skills,
icons, MCP and pre-existing native registrations are outside this route.
To select just the authored starts for `editor`, use `excludeHookEventsFor`
as above.

For an unsupported event, `inspect --component` and the build diagnostic
explain a known failure when the probes cover the full requested range.
`inspect --json` lists those records as `counterEvidence`. For other
ranges a missing route means support is unverified. Before suggesting
`hookBridge: {}`, `check` tests the selected package without evaluating
the entry or running providers. Opting in also checks the native hooks
and final files.

In the [prompt probe](../.capture/agent-plugins-boundaries/README.md#can-two-native-codex-plugins-implement-portable-prompt-denial),
context from a denied prompt reached the model on resume. The
[native tool probes](../.capture/agent-plugins-boundaries/README.md#can-codex-translate-tool-events)
show why the bridge rejects `PreToolUse` and `PostToolUse`. A plugin saw
the original command even when a sibling rewrote it before execution.
A missing image returned an error to the model without firing a post hook.
The native call id could also repeat within one session.

You can also set `entry: "./hooks.ts"` in the same config. On these
builds, `session.start`, `prompt.before` and `turn.stop` hooks targeting `editor` run
in the normal Codex dispatcher. They see `ctx.harness.id === "codex"` and
`ctx.plugin.root` points at the installed `portable/` directory. Native
starts also see resume; native prompts can see delegated tasks. A
[native stop](../.capture/agent-plugins-boundaries/README.md#native-and-translated-stop-in-one-package)
can request work even during a continuation. The native dispatcher
keeps its own handler order, deadlines and error policy. There is no
ordering guarantee between the dispatcher and the translated commands.
Use TypeScript target selectors to scope out other entry events or a hook
you already included in a previous export. An imported command is opaque:
adding its original entry again requests a second execution.

Translation is `emulated`. `check` and `build` fail without explicit
opt-in or if any requested build lacks evidence. `checkAgainst` always
requires the client to read the unchanged standard package. Use
`hooknostic inspect editor --config hooknostic.config.ts --component agent-plugin.hooks.Stop`
to see the conditions; `check --json` and `build --json` include
`projection.bridge` with the route, command pointers, limits and evidence.
`nativeTimeoutSecondsByEvent` gives each registration's deadline;
`nativeTimeoutSeconds` is the longest. When `Stop` is selected,
`maxConsecutiveContinuations` is `1`.
`native` lists selected entry hooks; `nativeEvidence` records the separate
checks for running them alongside the bridge.
`deferred` means a diagnostic run skipped a materializer. A build validates
the resulting package before committing it.

The defaults are `hookBridge: { timeoutMs: 5000, maxOutputBytes: 1048576 }`
per child. The byte limit counts stdout and stderr together. Each wave
of up to four children gets the timeout plus five seconds for possible
tree termination. Each event's deadline counts only its own waves, adds
`runtime.processAllowanceMs` once and rounds up to seconds. These are separate from `runtime.timeoutMs`
and `runtime.contextCharLimit` inside an exported group. Each failed child
loses only its own reply. For example, if one command writes two `reason`
fields in a single `Stop` reply, the bridge reports `invalid reply` for that
command. If two commands return the same reason, both copies count.
Codex receives the combined output and can
present large output as a preview with a path to the complete text.
See [ADR-0055](decisions/0055-agent-plugins-command-host.md).

#### Translating SessionStart and Stop for Claude Code

Use this target only if the installer can keep the plugin's `name` unique
across **all enabled plugins**, including those from other marketplaces.
Another enabled plugin of the same name can prevent every hook in this
one from running. A package build cannot inspect the eventual installation.

```ts
export default {
  components: { root: "./plugin" },
  targets: {
    editor: {
      adapter: "claude",
      version: "2.1.353",
      delivery: "package",
      output: "./dist/editor",
      hookBridge: { assumeUniquePluginName: true },
    },
  },
};
```

Point a [local marketplace](installing-artifacts.md#translated-agent-plugins-11)
at `dist/editor`. The [installation tests](../.capture/agent-plugins-boundaries/README.md#translated-claude-sessionstart)
cover Claude Code 2.1.353 on Windows and Linux x64, `claude -p`,
user-scope installs and Node on PATH. Startup and `--resume … --fork-session`
create new root sessions. A same-id resume or a delegated task runs no
portable start commands.

The same target accepts [portable `Stop` commands](../.capture/agent-plugins-boundaries/README.md#translated-claude-stop)
alone or with `SessionStart`. On normal root completion the bridge runs
every `Stop` command. Claude combines the successful reasons from all
installations into **one follow-up**. Commands run again after that response
with `continuation_active: true`, even in a plugin that never asked for
the follow-up. The bridge then suppresses further requests. A new external
submission starts a new chain. See [ADR-0056](decisions/0056-agent-plugins-stop-bridge.md).
Claude can show a preview of a long reason with a path to the full text.

Supply a hook-only package of `node` commands with a first argument like
`${PLUGIN_ROOT}/start.mjs` or `${PLUGIN_ROOT}/runtime/hooknostic.mjs`.
The same script, argument and per-command limits as for Codex apply.
An earlier export containing a TypeScript dispatcher works as a command.
Select only `SessionStart` and `Stop` commands, with no extensions, skills,
icons or MCP servers. If present, `author`
needs a nonempty `name`. The outer `.claude-plugin/plugin.json` carries
the native identity. The complete standard package under `portable/`
supplies `PLUGIN_ROOT` and the child working directory. `PLUGIN_DATA`
uses the directory Claude assigned this installation.

You can add `entry: "./hooks.ts"` with `session.start`, `prompt.before` and `turn.stop`
hooks targeting `editor`. These [native hooks](../.capture/agent-plugins-boundaries/README.md#native-hooks-alongside-claude-translation)
see `ctx.harness.id === "claude"` and the installed `portable/` directory
as `ctx.plugin.root`. A native start also runs on same-session resume.
A native prompt guard sees the external submission, not the continuation
reasons or a delegated task. It can block the submission before a model
request or `Stop`. Claude combines [native and translated stop reasons](../.capture/agent-plugins-boundaries/README.md#native-and-translated-stop-in-one-package)
in the same follow-up. Only the translated commands have the bridge's
one-follow-up limit. The native dispatcher keeps its own chain order,
deadlines and error policy. There is no ordering guarantee relative to
translated commands. Use target selectors to exclude other entry events
or hooks already bundled in an imported export.
`projection.bridge.native` lists selected entry hooks; `nativeEvidence`
reports the separate coexistence checks for each translated event.

`hookBridge: {}` alone fails. `inspect --json` reports
`requiresUniquePluginName: true`; `check` and `build` report the condition
and record `projection.bridge.assumeUniquePluginName: true` in JSON.
See [ADR-0057](decisions/0057-agent-plugins-installation-assumption.md).

Distinct names do not make `UserPromptSubmit` safe to translate. In the
[prompt controls](../.capture/agent-plugins-boundaries/README.md#does-claude-wait-for-both-prompt-hooks),
a fast denial interrupted the other plugin's hook before it finished.
That could prevent the next batch of commands from starting. Claude
still blocked the prompt and kept its context out of later requests.

The [Claude tool controls](../.capture/agent-plugins-boundaries/README.md#can-claude-translate-tool-events)
also rule out independent translation of `PreToolUse` and `PostToolUse`.
Both plugins saw the original path before a `Read` even when a sibling
changed the path. Both saw the original text after a `Read` even when a
sibling replaced the text the model received. A parent and child can also
share a call id within one session. Native TypeScript hooks on `tool.before`,
`tool.after` and `tool.error` can declare `correlation.agentId` to read
the child's id when present. Root calls omit it.

### 13.2 Native projection

Hooknostic treats Agent Plugins as a peer and read-only source format
([ADR-0011](decisions/0011-agent-plugin-native-projection.md)). The public
`@hooknostic/agent-plugin` package validates Agent Plugins 1.0 and 1.1, inventories the
file tree safely, and defines a target-neutral projector contract. Projectors belong to
adapters and carry versioned component support profiles. The [loader](../packages/agent-plugin/README.md)
selects an exact release by manifest schema. Only a 1.1 package has a portable
`hooks.json` component. Native package builds require [direct delivery](#named-agent-plugins-11-packages)
or explicit translation for [Codex](#translating-sessionstart-and-stop-for-codex)
or [Claude Code](#translating-sessionstart-and-stop-for-claude-code) for 1.1 input.
The 1.0 projector never handles it, even under warning policies.

```
my-plugin/
├── plugin.json
├── skills/
├── mcp.json
├── hooknostic.config.ts
├── src/hooks.ts
└── dist/claude/
    ├── .claude-plugin/plugin.json
    ├── skills/
    ├── .mcp.json
    └── hooks/hooks.json         # only when hook source is present
```

`entry` is optional for package-only builds. Client-extension directories are consumed
as overlays, never generated beside the source. Valid but unrepresentable components
produce HN205; invalid or unsafe input and unmergeable overlays produce HN503. A target
listed under `components.targets` whose adapter has no projector is an HN205 error
regardless of `onUnsupported`: that policy degrades individual components, never a
whole projection, so a build can never commit an empty package as a success. An invalid
component the loader would skip (a malformed skill or MCP server) is an HN503 error by
default; `onInvalid: "warn"` restores the loader's lenient skip-and-continue. An emitted
component the harness treats differently from the specification is an HN106 deviation:
a warning by default, and fatal under `onDeviation: "error"`. Nothing is omitted either
way (ADR-0019). An emitted item the projection cannot translate, such as an OpenCode skill
it cannot name for its plugin, or a skill whose text keeps a reference the target shows
the model as written (ADR-0028), is an HN101 degradation: fatal by default, and a warning
under `onDegraded: "warn"`. Any deviation or degradation id listed in `components.accept`
ships whatever the policy says, and is still reported, as information (ADR-0022).

A skill's optional `metadata["hooknostic/allow-implicit-invocation"]` accepts only
the strings `"true"` and `"false"`. It normalizes to `SkillPolicy.allowImplicitInvocation`
on both source records and introduces the separate component capability
`agent-plugin.skills.invocation-policy`. Canonical policy projects after native
overlays; absence preserves authored native behavior. An unavailable gate fails,
or the whole skill is omitted under `onUnsupported: "warn"`. Named acceptance of
`<adapter>:skill-implicit-invocation-unenforced` permits ungated emission with an
informational HN101 and the actual support level retained. In-place authored
sources require the separate `<adapter>:skill-policy-in-place` acceptance to be
left unchanged. Neither acceptance relaxes other shortfalls or ownership checks.
Invalid portable policy remains fatal under `onInvalid: "warn"`. Shared native
destinations compose all readers' edits and omissions before emission (ADR-0030).

Inventory is deny-listed, never allow-listed. The loader always omits `.git`,
`node_modules`, `.env`, `.env.*`, and `.npmrc` at any depth; core additionally omits the
config file, the hook `entry`, every target output, the build report, and staging
directories. `components.exclude` globs add to that set and apply before component
discovery: excluding `mcp.json`, a skill directory, or its `SKILL.md` removes that
component, while `plugin.json` cannot be excluded. The build report lists every
inventoried file under `components.sourceFiles`; the source content digest covers
those files' paths, bytes, and modes. A 1.1 package uses the order of
`sourceFiles` for this digest, so the same inventory has the same digest
when exported, reloaded or assembled from per-target inventories. The
separate 1.1 output digest includes directories. Both that digest and
`authorExclusions.matches` use the same locale-independent full path
order as `sourceFiles`. Claude
projection retains existing package directories used as portable MCP working
directories, even when they are empty; these appear in the target projection's
`directories` list and content digest. Staging validates their paths and file
collisions before creating them, just as it does for files. Any
non-excluded symlink escaping the package root rejects the package before component
contents are parsed.

## 14. Repository and package structure

pnpm TypeScript monorepo; adapters are internal workspace packages. The SDK, Agent Plugin
loader/contracts, and CLI are published. The published CLI is therefore
self-contained (`packages/cli/scripts/bundle.mjs`): core and the adapters are inlined into
`dist/index.js`; each adapter's runtime shim is prebundled into `dist/shims/<id>.mjs`
(runtime inlined, SDK root and `/schemas` external — the build aliases both to the user
project's copy so an artifact carries exactly one SDK/zod copy, the SDK's schemas taking
Zod from the project when it installs one in the SDK's peer range and from the CLI's own dependency otherwise,
[ADR-0040](decisions/0040-sdk-schemas-subpath.md)); and the emitted declarations import
nothing but `@hooknostic/sdk`. `packages/cli/src/package.test.ts` proves the
registry-install story offline. Publishing `@hooknostic/core` and `@hooknostic/testkit` for
third-party adapters is a post-stabilization step that reuses the SDK's dist pattern.

The SDK has two entries. The root, `@hooknostic/sdk`, is the authoring API and
canonical types in plain TypeScript; it loads no Zod at runtime and names none in its
declarations, so authors install no Zod. `@hooknostic/sdk/schemas` holds the Zod 4
runtime schemas and needs the SDK's `zod` peer.

```
hooknostic/
├── packages/{agent-plugin,sdk,core,runtime,cli,adapter-claude,adapter-codex,adapter-opencode,testkit}/
├── fixtures/{claude,codex,opencode}/
├── examples/{basic,rewrite-shell,context-injection,agent-plugin}/
├── package.json / pnpm-workspace.yaml / tsconfig.json
```

| Package | Public? | Purpose |
| --- | --- | --- |
| `@hooknostic/sdk` | Yes | Authoring API and public types; Zod runtime schemas at `@hooknostic/sdk/schemas`. |
| `@hooknostic/agent-plugin` | Yes | Agent Plugins 1.0 and 1.1 loader and schemas; 1.1 writer and 1.0 native projection contracts. |
| `hooknostic` | Yes | CLI binary. |
| `@hooknostic/core` | Not initially | Compiler/IR/capability analysis. |
| `@hooknostic/runtime` | Not initially | Dispatcher/runtime. |
| `@hooknostic/adapter-*` | Not initially | Harness adapters. |
| `@hooknostic/testkit` | Maybe later | For external adapter authors post-stabilization. |

**Build technology:** Node `^22.22.2 || ^24.15.0 || >=26.0.0`, TypeScript, ESM; pnpm workspaces; esbuild for the
dependency-free per-target runtime `.mjs`; Zod internally (measure size/cold-start before
shipping it inside hook bundles); no daemon; explicit Windows path/executable support.

## 15. Test strategy

### 15.1 Fixture corpus

Native input/output examples stored by harness version; prefer fixtures captured from
real harness executions.

```
fixtures/codex/0.148/
├── pre-tool-bash.input.json
├── pre-tool-bash.canonical.json
├── pre-tool-block.output.json
├── pre-tool-rewrite.output.json
├── session-start.input.json
└── post-tool.input.json
```

### 15.2 Layers

| Layer | Proves |
| --- | --- |
| SDK type tests | Invalid event/effect/capability combos fail type-checking. |
| Canonical schema tests | IR/events/effects/report validate deterministically. |
| Capability analysis tests | Policies produce stable diagnostics. |
| Adapter decode tests | Native → canonical is correct and additive-tolerant. |
| Adapter apply tests | Canonical effect → native output matches fixtures. |
| Generation snapshot tests | Manifests/hooks/plugins are stable and valid. |
| Runtime composition tests | Ordering, mutation, terminal effects, errors, timeouts. |
| Smoke tests | Generated artifacts load in installed harnesses. |

### 15.3 Golden round-trip

```
native fixture → adapter.decode → canonical fixture → handlers → canonical HookResult
→ adapter.apply → expected native result
```

### 15.4 CI matrix

Unit/fixture tests on Linux/macOS/Windows. Harness smoke tests may move to
scheduled/release CI. No claimed support without fixture coverage + recent smoke
validation.

## 16. Versioning

Three separate version kinds: Hooknostic package version (API behavior), canonical schema
version (serialized events/effects/report), and harness capability profile ranges. A new
harness release normally means a profile/fixture update, not a canonical schema change.
`doctor` warns when a detected harness is newer than the validated range; `build` uses
configured ranges (reproducibility), never the locally installed version. Avoid `latest`
in reproducible configs.

The package version has one carrier in the CLI, `HOOKNOSTIC_VERSION`, which
`set-versions.mjs` rewrites and `versions.test.ts` pins to the CLI's manifest. It is
what `hooknostic --version` prints, alone, what HN110 calls "this hooknostic", and the
build report's `hooknosticVersion`. `doctor` reports it beside Node.js's version and
the project's `@hooknostic/sdk` version, which it looks up as HN110 does (#246, #258):
from the `node_modules` folders of the config's directory and its ancestors, never
through `NODE_PATH`, outside Plug'n'Play; through Yarn's runtime in a Plug'n'Play
project; and, like HN110, never under another install's Plug'n'Play runtime. HN110
beside them judges an SDK that lookup found (#257).

## 17. Operational and trust considerations

- Hooks execute code in the developer environment; Hooknostic is not a sandbox.
- Preserve each harness's trust/review mechanisms; never auto-bypass trust prompts.
- Never describe pre-tool hooks as a complete security boundary.
- Generated command hooks use exec/argument-array forms; never interpolate untrusted
  payload into shell strings.
- Runtime diagnostics avoid dumping secrets from raw tool input by default.
- v0.1 `build` is pure artifact generation; nothing mutates user/global harness config.

## 18. Milestones

- **M0** Repo + decision records + baseline doc.
- **M1** Canonical SDK and schemas.
- **M2** Capability compiler (fake adapters prove the model first).
- **M3** Runtime dispatcher (bundled, cold-start validated).
- **M4** Claude adapter (profile, fixtures, generation, smoke).
- **M5** Codex adapter.
- **M6** OpenCode adapter.
- **M7** build/report/doctor/inspect UX; atomic writes.
- **M8** Agent Plugins integration + examples.
- **M9** Hardening: cross-platform tests, fixture audit, docs, API review, RC.

## 19. v0.1 acceptance criteria

| Area | Criterion |
| --- | --- |
| Authoring | One TS hook source + one config serves Claude, Codex, OpenCode. |
| Capability safety | Every used capability statically declared and resolved per target pre-emission. |
| Diagnostics | Unsupported required behavior → deterministic error with target, hook, capability, remediation. |
| Degradation | Approximate/emulated mappings explicit and policy-surfaced. |
| Artifacts | Each target output self-contained and independently distributable. |
| Runtime | Deterministic declaration-order execution with documented terminal/mutation semantics. |
| Escape hatch | Native event/tool names and raw payload accessible from the normalized API. |
| Versioning | Build report records adapter version, ranges, resolutions, diagnostics. |
| Testing | All advertised capabilities fixture-covered; critical outputs smoke-validated. |
| Agent Plugins | Combined packages use only formal extension mechanisms. |

## 20. Deferred work

Persistent storage API; fallback graphs (`requestApproval → block`); third-party adapter
SDK; OpenCode npm delivery scope; more adapters (Cursor, Gemini CLI, Antigravity CLI, Kiro CLI,
Goose, Qwen Code); fixture recording command; persistent-runtime performance mode; additional
normalized events; formal Agent Plugins proposal.

## 21. Implementation sequence

Prove the semantic compiler before native adapters — never let the first vendor surface
dictate the core abstraction.

| PR | Deliverable | Exit condition |
| --- | --- | --- |
| 1 | Monorepo + decision-record skeleton | Build/test/lint green. |
| 2 | Canonical types | Type tests + runtime schema tests pass. |
| 3 | Config + Plugin IR | Example source → deterministic IR. |
| 4 | Capability resolver + fake adapters | Expected HN diagnostics for all cases. |
| 5 | CLI `check` + JSON | CI passes/fails from semantic analysis alone. |
| 6 | Runtime dispatcher | Composition/mutation/terminal/error/timeout covered. |
| 7 | Claude adapter | Artifact + fixtures + smoke. |
| 8 | Codex adapter | Artifact + fixtures + smoke. |
| 9 | OpenCode adapter | Local plugin + fixtures + smoke. |
| 10 | build/report/doctor + Agent Plugins example | End-to-end three-target example. |

**Priority rule:** under schedule pressure, shrink the normalized event surface before
weakening capability semantics.

## Appendix A — authoring example

```ts
// src/hooks.ts
import { definePlugin, hook, block, updateShell, addContext } from "@hooknostic/sdk";

export default definePlugin({
  name: "portable-repo-hooks",

  hooks: [
    hook("tool.before", {
      id: "protect-and-normalize-shell",
      match: { kind: "shell" },
      // Relative keys: "block" is tool.before.block, the id reports print.
      capabilities: { block: "required", "input.replace": "optional" },
      run({ tool }, ctx) {
        // Undefined for an uncaptured shape or an input that does not match
        // it; a guard refuses what it cannot read. Past this line tool.shell
        // is defined, which is also what makes updateShell legal below.
        const command = tool.shell?.command;
        if (command === undefined) return block(`Unrecognized ${tool.nativeName} input`);
        if (command.includes("rm -rf /")) {
          return block("Refusing destructive root deletion");
        }

        if (ctx.capabilities.has("input.replace") && command.startsWith("npm ")) {
          // Portable write-back: the rewrite lands under whichever key this
          // harness's captured shape names, with every sibling input field
          // (OpenCode v2's `workdir`, say) preserved.
          return updateShell({ command: command.replace(/^npm /, "pnpm ") });
        }
      },
    }),

    hook("session.start", {
      id: "repo-context",
      capabilities: { "context.add": "optional" },
      run(event, ctx) {
        if (!ctx.capabilities.has("context.add")) return;
        return addContext(`Working directory: ${event.session.cwd}`);
      },
    }),
  ],
});
```

## Appendix B — build configuration example

```ts
// hooknostic.config.ts
import { defineConfig } from "@hooknostic/sdk";

export default defineConfig({
  project: { root: "." },
  entry: "./src/hooks.ts",
  compatibility: { minimum: "emulated", onBelowMinimum: "error", optionalUnavailable: "info" },
  runtime: { onHookError: "continue", timeoutMs: 5_000 },
  targets: {
    claude: {
      version: ">=2.1.139 <3", delivery: "package", output: "./dist/claude",
      // Claude's input.replace is approximate (auto-mode review of rewritten calls).
      compatibility: { minimum: "approximate" },
    },
    codex:    { version: ">=0.148 <1", delivery: "project",  output: "./dist/codex" },
    opencode: {
      version: ">=1.18 <2", delivery: "project", output: "./dist/opencode",
      compatibility: { minimum: "approximate", onBelowMinimum: "warn" },
    },
  },
  components: {
    root: ".",
    targets: ["claude"],
    runtimePackage: {
      manifest: "./runtime.package.json",
      lockfile: "./runtime.package-lock.json",
    },
  },
});
```

## Appendix C — definition of done for a new adapter

- Adapter ID, native version ranges, source-date metadata documented.
- Every advertised normalized event has ≥1 native input fixture.
- Every advertised non-observe effect has an expected native output/apply fixture.
- Every matrix cell has a support level + rationale for non-exact values.
- Decode retains native event/tool names and raw payload.
- Unknown additive native fields do not break decoding.
- Generated artifacts pass native schema/config validation where available.
- `check`/`build` produce deterministic diagnostics for unsupported required
  capabilities.
- `doctor` detects the version or explicitly reports detection unavailable.
- ≥1 end-to-end smoke test loads a generated plugin in a real harness within the claimed
  range.
- Windows path/command behavior tested if the harness supports Windows.
- Adapter-specific behavior does not leak new concepts into the canonical core without an
  established cross-harness case.
- Generated artifact paths are unique POSIX-style relative paths (no absolute paths, no
  `.`/`..`/empty segments, no backslashes); `executable` is honored on POSIX; `compile()`
  and `validateArtifacts()` failures surface as HN301, never as crashes.
- The adapter's shim is prebundled into the CLI (`packages/cli/scripts/bundle.mjs`) and
  routed by `defaultAdapterRegistry()`; the simulated registry-install test passes.
