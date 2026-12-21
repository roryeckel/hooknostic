# Configuration and commands

Install `hooknostic` and `@hooknostic/sdk` with Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`.
Configuration is executable TypeScript or JavaScript; review it and its imported providers before
running a command. Paths resolve from `hooknostic.config.ts`.

## Choose your sources and delivery

| Input | Configuration | Use |
| --- | --- | --- |
| Portable hooks | `entry: "./src/hooks.ts"` | Hooks alone or alongside components |
| Agent Plugins 1.0 package | `components: { root: "./portable" }` | Standard manifest, skills, MCP, and supported client extensions |
| Agent Plugins 1.1 package | `components: { root: "./portable" }` | [Standard export](design.md#131-standalone-agent-plugins-11-export) or [direct hook delivery](design.md#named-agent-plugins-11-packages) |
| Direct project components | `components: { skills: ["./skills"], mcp: "./mcp.json" }` | Repository integration without a package manifest; either field can be used alone |

At least one of `entry` and `components` is required. Package-root and direct-component
inputs are mutually exclusive. `components.targets` optionally narrows which configured
targets receive components; hooks retain their configured target set.

An agent target has a version range, `delivery`, and output directory. A target name
defaults to its adapter id; set `adapter` explicitly for multiple named targets.
A target name, and a name in `components.excludeFor`, `components.excludeHookEventsFor`,
`components.mcpOverrides` or a materializer's `inputs`, cannot be `__proto__`.
JavaScript treats that name as an object's prototype; such a configuration fails
with HN501. An MCP server may be named
`__proto__`, so a server of that name can have both `components.mcpEnvironment` entries
and `components.mcpOverrides.<target>.servers` overrides. Write its key as a computed
`["__proto__"]` key: an object literal entry written as `__proto__: {...}` sets the
object's prototype instead of adding an entry, and fails with HN501 in either record.

- `delivery: "package"`: native distributable output. Components require package identity.
- `hookBridge: {}`: opt a package target into [verified native translation](design.md#translating-sessionstart-and-stop-for-codex)
  of `components.root` commands. Requires a selected 1.1 package. The optional positive
  integers `timeoutMs` (default `5000`) and `maxOutputBytes` (default `1048576`) apply
  to each command, counting stdout and stderr together. The bridge runs up to four
  at once. Codex can translate `SessionStart`, `Stop` or both. `Stop` runs
  again on a continuation but can request only one follow-up per chain.
  Selected `entry` hooks stay native and need separate evidence for
  running alongside the commands. This setting cannot satisfy `checkAgainst`.
- `hookBridge: { assumeUniquePluginName: true }`: required for
  [Claude Code `SessionStart` and `Stop`](design.md#translating-sessionstart-and-stop-for-claude-code).
  The installer must keep the name unique across **all enabled plugins**,
  including other marketplaces. The compiler cannot check that on the
  recipient's machine. The same command limits and one follow-up per
  chain apply. Omit the assumption for Codex.
- `format: "agent-plugins"`: standard package output. Use `specVersion: "1.1.0"` and
  `output` in place of the agent settings. Optional `checkAgainst` names configured
  package targets to check against the same bytes. Try the
  [portable hooks walkthrough](tutorials/05-portable-hooks.md).
- `delivery: "project"`: project artifacts. Direct components and synchronization use
  `project: { root: "." }`. Only one synchronized target per adapter is allowed.
- Build ranges select the adapter behavior; installed versions do not change compilation.
  See [harness support](harness-support.md) and [OpenCode families](opencode-families.md).
- A range that reaches outside an adapter's validated data fails with HN203. Claude Code
  targets start at 2.1.139, because earlier builds never run the hooks Hooknostic
  generates; see [Claude Code before 2.1.139](getting-started.md#claude-code-before-21139)
  for what to change.

## Compatibility and component policies

Support levels are `exact`, `emulated`, `approximate`, and `unsupported`.
`compatibility.minimum` defaults to `emulated`; `onBelowMinimum` defaults to `error`.
Set these globally or on a target. Optional hook capabilities must be checked at
runtime with `ctx.capabilities.has(...)`, which accepts the key as declared
(`"input.replace"`) or its full id (`"tool.before.input.replace"`).

A hook that reads an optional event field lists it in `fields`
(`fields: ["lastMessage", "correlation.turnId"]`). A declared field a target never
produces fails the build with HN108; a derived one (`emulated`, `approximate`) follows
`minimum` and `onBelowMinimum`. `compatibility.accept` lists the field shortfalls you
have handled, as `<adapter>:<field id>` (`"opencode:turn.stop.correlation.turnId"`);
an accepted one is still reported, as information. Global and per-target lists add
up, and an id nothing rates below exact is an error. `hooknostic inspect <target>
--field <id>` shows a rating and its rationale (ADR-0027).

| Component option | Default | Meaning |
| --- | --- | --- |
| `onInvalid` | `error` | Invalid component the loader would skip |
| `onUnsupported` | `error` | Valid component the target cannot represent |
| `onDegraded` | `error` | Emitted item falls short of its component's advertised fidelity |
| `onDeviation` | `warn` | Harness behavior departs from Agent Plugins 1.0 |
| `accept` | `[]` | Qualified deviation/degradation ids explicitly accepted by the author |

An accepted instance remains visible as information in diagnostics and the report.
Unknown ids fail validation. Acceptance does not make unsupported components work.
An unsupported component can declare a named omission (ADR-0031). Pi declares
`pi:mcp-sse-omitted` on 1.x, which rejects the legacy SSE transport, and
`pi:mcp-stdio-omitted`, `pi:mcp-streamable-http-omitted`, and
`pi:mcp-sse-omitted` on a `>=0.84 <1` target, which has no native MCP channel.
List only the omissions you intend in `components.accept`:

```ts
components: {
  root: ".",
  accept: ["pi:mcp-sse-omitted"],
}
```

This permits Pi's SSE MCP servers to be skipped while keeping other
unsupported components fatal. HN205 becomes informational for the accepted
omission; reports retain `unsupported` support and skipped counts. The same rule
applies to project delivery. Adapter IDs qualify acceptance even when a target
uses another name. `inspect` lists the available omission IDs and their evidence.

The MCP specification itself is moving away from that transport. It has
discouraged HTTP+SSE since protocol version 2025-03-26, and revision
2026-07-28 classifies it as Deprecated: eligible for removal after a
deprecation window, and not to be adopted by new implementations
([SEP-2596](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2596)).
A server that also serves Streamable HTTP avoids the omission. This changes
no support level: each harness's SSE cell still records only what that
harness was observed to do.
Portable source files may still be copied into a package; native MCP registration
is omitted. Acceptance never changes required hook capabilities or invalid-input policy.
For strict translation, set `compatibility.minimum: "exact"` and
`components.onDeviation: "error"`. For a known exception, accept its specific id
instead of reducing every diagnostic to a warning.

## Skills that run their own scripts

A skill that runs a script it ships names it with `${SKILL_DIR}` in the SKILL.md body:

```markdown
Run `node "${SKILL_DIR}/scripts/status.mjs" --project "<the user's project directory>"`.
```

Projection writes each target's form: `${CLAUDE_SKILL_DIR}` on Claude Code, which it
expands to the skill's absolute directory; `<absolute path of the directory containing this SKILL.md>`
on Codex; and `.` on OpenCode and Pi, whose skill instructions ask the model to resolve
relative paths against the skill's directory. Codex's model must fill the explicit
placeholder from the SKILL.md path supplied by the harness. This improved the measured
command bodies, but Codex performs no runtime expansion and correct model substitution
is not guaranteed. Each Codex body rewrite therefore fails the build as
`codex:skill-directory-model-substitution` (HN101). After reviewing the skill, use
`components.accept: ["codex:skill-directory-model-substitution"]` to ship it with an
informational diagnostic. Acceptance records the dependency on the model.

Codex and OpenCode both write project skills to `.agents/skills`. A combined project
sync with `${SKILL_DIR}` would produce different bytes at the same path, so sync
rejects the conflict before writing. Use package delivery for separate projections,
or author skill text that both targets can share.

Only the body is rewritten, on package and project delivery alike. A skill-text reference a target shows
the model as written, such as `${CLAUDE_PLUGIN_ROOT}` on Codex or `${PLUGIN_ROOT}`
anywhere, fails the build as the `<adapter>:skill-reference-unexpanded` degradation
(HN101); a shell parameter like `${HOME}` is left to the shell. The model may still run
the command from the skill's directory, so pass the project to the script rather than
relying on the working directory ([ADR-0028](decisions/0028-skill-directory-token.md)).

### Identifying the target and naming sibling skills

Use `${HARNESS}` to pass the build-time projection identifier to a script, and
`${SKILL_REF:setup}` to name an available sibling skill:

```markdown
Run `node "${SKILL_DIR}/scripts/status.mjs" --harness ${HARNESS}`.
If setup is needed, run ${SKILL_REF:setup} first.
```

The harness value is `claude`, `codex`, `copilot`, `opencode` (v1), `opencode-v2`,
or `pi`. It identifies the intended projection; it does not inspect the running
process or inherited environment. Both OpenCode families still use adapter
`opencode` in configuration, selected by version.

Sibling references resolve authored names within the selected package or direct
skill set. For a package named `example`, `setup` becomes `/example:setup` on
Claude and Copilot, `$example:setup` on Codex, `/example-setup` on OpenCode 1's
default naming policy, `@example/setup` on OpenCode 2, and `/skill:setup` on Pi.
Project delivery uses `/setup`, `$setup`, `/setup`, `@setup`, and `/skill:setup`
respectively; package-sourced project skills follow those project rules too.
OpenCode 1 references use the actual emitted name, respecting `skillNames` and
rename fallbacks. A reference is prompt text, not a promise of invocation or a
bypass of a skill's invocation policy.

Both tokens are rewritten only in owned SKILL.md bodies. A missing or skipped
sibling, malformed reference, frontmatter token, or token in a skill discovered
in place remains literal and reports `skill-reference-unexpanded` (HN101).
Successful substitutions have no degradation; `${SKILL_DIR}` keeps its separate
directory-substitution policy. Scripts and other files are not rewritten.

Use native text for arbitrary external plugins, in target-specific source files
or supported package overlays; `${SKILL_REF:other-plugin/setup}` is unsupported.
There is no external-reference configuration map. Native plugin overlays remain
package-only. Different token replacements at a shared `.agents/skills` path
cause combined project sync to fail before writing; separate package projections
avoid that shared destination. See [ADR-0037](decisions/0037-skill-context-tokens.md).

## Dependencies and included files

- Bundle a Node MCP server when it must run without an install-time package manager.
  The [combined example](tutorials/04-packaging-with-agent-plugins.md) does this through
  an author-owned `components.materialize` provider.
- `components.runtimePackage` is a separate, captured Claude marketplace npm contract.
  It is not a portable dependency installer. See [runtime dependencies](installing-artifacts.md#the-npm-case).
- `components.exclude` adds exclusions to the built-in filters for repository data,
  secrets files, source config/hooks, dependency directories, and target output.
  Every target's output is filtered, even when building just one target. If a
  project path hides the package's `hooks.json` or `mcp.json` on a 1.1 read
  or export, HN503 stops the build. Point `output` at a separate directory.
  To omit a whole document deliberately, use `exclude` or `excludeFor`.
- `components.excludeFor` adds exclusions for configured target names, including
  aliases, on package and project delivery. For example,
  `excludeFor: { example: ["mcp.json", "server/**"] }` omits MCP and its server
  tree only there. Package paths are relative to `root`; direct skill paths use
  `<skill>/<path>`, and direct MCP uses `mcp.json` regardless of its filename.
  Rules also filter materialized output under `into`; they do not suppress
  providers or remove compiled hooks. Empty lists and unmatched globs are valid.
- `components.excludeHookEventsFor` omits whole authored event arrays from a
  1.1 `hooks.json` for a standard export or named package target receiving
  `components.root`. For example, `excludeHookEventsFor: { editor: ["Stop"] }`
  keeps the prompt guard on `editor` and leaves every other target alone.
  Use each exact wire name at most once: `SessionStart`, `UserPromptSubmit`,
  `PreToolUse`, `PostToolUse`, `Stop`. Scripts and TypeScript hooks have
  their own selectors. See [event selection](decisions/0053-agent-plugins-event-selection.md).
- `executableFiles` explicitly assigns portable executable permission; other files use 0644.
- Packaged MCP declarations keep the standard's placeholder rules. Direct project
  sources have separate environment handling. `mcpEnvironment` declares ambient variable
  names for packaged servers; `mcpOverrides` applies only to direct project sources.

Materializers are trusted build programs and can use network or persistent caches.
`check` and `verify` do not promise to suppress those provider side effects.

Exclusions precede validation and support analysis. `plugin.json` remains mandatory.
Excluded runtime-package inputs and retained MCP commands missing their excluded
executables are errors. Shared project discovery can prevent skill exclusions:
`<adapter>:skill-exclusion-unenforced` (HN101) fails by default. `onDegraded: "warn"`
or named acceptance permits the exposure, preserving the other target's copy and
recording what remains visible. See [ADR-0038](decisions/0038-per-target-component-exclusions.md).

## Commands

| Command | Result |
| --- | --- |
| `init --local` | Create the missing config and `hooks.ts`, listing any that already exist as left unchanged; never overwrites. A `--config` that names a directory or `hooks.ts` fails with exit 2. |
| `check` | Compile and validate in memory; no target artifacts written |
| `build` | Write artifacts and the build report |
| `sync --dry-run` | Preview project reconciliation and conflicts |
| `sync` | Apply generated wiring and update ownership records |
| `verify` | Compare generated integration with the project; report drift |
| `recover` | Recover an interrupted project transaction when its preconditions still hold |
| `doctor` | Report the hooknostic, project `@hooknostic/sdk` and Node.js versions; inspect installed harness versions, runtime availability, wiring, and activation guidance |
| `inspect <target>` | Explain hook capabilities or component support |
| `dispatch --target <target>` | Run hooks against portable JSON Lines events for tests |

Use `--config <path>` to select a configuration. `check` and `build` accept
`--target <a,b>` to narrow the configured targets; project reconciliation commands
process the whole integration and reject that flag. Every command but `dispatch`
accepts `--json`; `dispatch` always writes JSON Lines, rejects `--json` with exit 2,
and reads `--events <path>` or stdin. Each command accepts only the options its
usage line in `hooknostic --help` shows, plus `-h`/`--help`, which every command
accepts, and no extra words: only `inspect` takes one, its target. Anything else
is a usage error with exit 2, reported before the command reads or writes anything.

```sh
hooknostic inspect codex --delivery package --component agent-plugin.mcp.stdio --config hooknostic.config.ts
hooknostic dispatch --target claude --events events.jsonl
```

Project commands return 0 on success, 1 for verification drift, and 2 for invalid
configuration, conflicts, or operational failure. A dry run with changes succeeds;
a dry run with conflicts fails. See `hooknostic --help` for the complete flag list.

`hooknostic --version` (or `-v`), in place of a command, prints the CLI's version
alone and exits 0. After `inspect`, `--version <range>` is the
harness version range instead.

`doctor` reports the versions a bug report needs. Its text output starts with a
line naming the CLI and Node.js, plus the project's `@hooknostic/sdk` when there is
a config. `doctor --json` prints no such line; it carries the versions as
`runtime.hooknostic` and `runtime.node`, plus `runtime.sdk` only when there is a
config, and its own diagnostics, such as HN110, under `diagnostics` (see below).
`runtime.sdk.status` is one of:

- `found`, with `version`, from the SDK's own manifest;
- `not-found`: the SDK does not resolve from the config's directory. Outside
  Plug'n'Play, that means no `node_modules/@hooknostic/sdk` with a `package.json`
  in the config's directory or an ancestor; an SDK that only `NODE_PATH` (which
  pnpm's bin shims set) or a global folder reaches does not count. Under Yarn's
  runtime, it means the project's Plug'n'Play install does not provide the SDK.
  An installed SDK that Node fails to resolve, such as one whose `exports` target
  is missing, is `not-found` too. So is an SDK of 0.13.0 or earlier under
  `pnpm exec` in a project that uses pnpm 12's `nodeLinker: pnp`: pnpm's
  runtime resolves a package through its directory, which Node resolves by
  `main` alone, and only later SDKs name `main` (`.capture/pnpm-pnp`). Run
  `hooknostic doctor` there with plain `node`
  (`node node_modules/hooknostic/bin/hooknostic.mjs doctor`) to read its
  version;
- `unidentified`: it resolves, but the resolved package's manifest isn't
  `@hooknostic/sdk`'s or has no version;
- `not-looked-up`, with a `reason`:
  - `another-pnp-runtime`: under another install's Yarn Plug'n'Play runtime, such
    as `yarn dlx`, as for HN110. A CLI installed by npm inside another Yarn
    Plug'n'Play project's tree, started with the project's own
    `node -r ./.pnp.cjs`, gets this reason too, although the runtime is the
    project's (#269). So does the project's own CLI under pnpm 11's
    `nodeLinker: pnp` runtime, which is Yarn's, run with `pnpm exec`, as
    captured in `.capture/pnpm-pnp`;
  - `outside-pnp-runtime`: `manifest`, a Yarn Plug'n'Play manifest, is in the
    config's directory or an ancestor, this process isn't running under Yarn's
    runtime, and no `node_modules/@hooknostic/sdk` is reachable. In a Yarn
    Plug'n'Play project, run `yarn hooknostic doctor`; a build run there
    without Yarn's runtime fails with HN504 when it needs a package from
    Yarn's install ([ADR-0041](decisions/0041-yarn-pnp-runtime.md)). A stray
    manifest above a `node_modules` project gives this reason too, and so does
    a pnpm `nodeLinker: pnp` project with `symlink: false`, whose `.pnp.cjs` is
    pnpm's, though the reason calls it Yarn's; no build resolves the SDK there.

`doctor` looks the SDK up from the config's directory by these rules, which HN110
shares (#258). A build resolves it from each file that imports it instead, so an
SDK that only a nested entry's directory reaches, such as one installed only in a
workspace package below a root config, reads `not-found` though the build bundles
it. The versions are facts: HN110 alone warns when the CLI and the SDK differ.

`doctor` judges an SDK it reports as `found`, whatever the config's targets
deliver and even when the config fails to load. Its text output prints that HN110
after the versions, before the config loads. `doctor --json` lists doctor's own
diagnostics under a top-level `diagnostics` array: HN110 first, then each error of
doctor's own builds, with its remediation (#260). Doctor builds a config that fails
to load, every target of a config without `project`, and the package-delivery
targets of a `project` configuration, so these errors include a config that fails
to load and such a target with no registered adapter. `configurationErrors` still
lists those errors' messages, as strings. The array is empty without a config, or
with a config that has neither a skew nor an error in those builds. HN110 never
changes the exit code; a configuration error exits 2. The text output prints each
diagnostic as `check` does, with its code and remediation: HN110 on stdout, the
configuration errors on stderr.

With a `project` configuration that has project-delivery targets,
`project.diagnostics` keeps the report of the `verify` doctor runs, as `sync` and
`verify` list it, so HN110 may appear in both. That report's HN110 comes from the
build's own lookup, which follows the rules above (#258), so it never warns about an
SDK the version line reads as `not found`. A project-delivery target's errors, such
as one with no registered adapter, are listed only there, not in the top-level
`diagnostics` or `configurationErrors`. The text output prints the report's
diagnostics on stdout after the project wiring line, leaving out one identical to
doctor's own. When the
verify build fails, the errors printed after them repeat every build message,
HN110's included.

## Build reports and troubleshooting

`hooknostic-build.json` is written beside the configuration. It records requested
targets, support decisions, diagnostics, inventoried source files, and projected,
omitted, degraded, or deviating components. Read it before assuming a successful
build means every authored component shipped. The checked-in examples relocate
their report under `dist/` only as part of the repository regeneration script.

Start with `check`, inspect the reported component/capability, then use `doctor` for
activation guidance. For synchronized repositories, use `verify` and review the
ownership record before `sync`. See [project integration](project-integration.md)
for conflicts and recovery, and [testing hooks](testing-your-hooks.md) for dispatch tests.
