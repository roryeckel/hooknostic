# Installing built artifacts

`hooknostic build` emits one self-contained directory per target. It stops there
deliberately: nothing is copied into a harness's configuration, because every
harness gates hook loading behind its own trust and review mechanism and
Hooknostic never touches that state (design §17).

This page documents the remaining step — pointing each harness at the output —
including the case a lot of projects hit first: **a repository that consumes its
own artifacts.**

Paths below assume the example configuration:

```ts
targets: {
  claude:   { version: ">=2.1.139 <3",   delivery: "package", output: "./dist/claude" },
  codex:    { version: ">=0.148 <1", delivery: "project",  output: "./dist/codex" },
  copilot:  { version: ">=1.0.101 <2", delivery: "package", output: "./dist/copilot" },
  opencode: { version: ">=1.18 <2",  delivery: "project",  output: "./dist/opencode" },
  pi:       { version: ">=1 <2",     delivery: "project",  output: "./dist/pi" },
}
```

For repository integration, prefer [init, sync, and verify](project-integration.md) to maintaining discovery files by hand. For distribution, follow the complete [Claude/Codex marketplace walkthrough](tutorials/04-packaging-with-agent-plugins.md#install-through-a-marketplace).

## What gets emitted

| Target | Mode | Artifact | Shape |
| --- | --- | --- | --- |
| `claude` | `package` | `dist/claude/` | A Claude Code plugin: `.claude-plugin/plugin.json`, `hooks/hooks.json`, `runtime/hooknostic.mjs` |
| `codex` | `project` | `dist/codex/.codex/` | A repo-level Codex directory: `hooks.json` + `hooknostic/hooknostic.mjs` |
| `codex` | `package` | `dist/codex/` | A native Codex plugin: `.codex-plugin/plugin.json`, `.mcp.json`, `skills/`, `hooks.json`, runtime |
| `copilot` | `package` | `dist/copilot/` | An Agent Plugins package: `plugin.json`, `skills/`, `mcp.json`, `com.github.copilot/hooks/hooks.json`, `runtime/hooknostic.mjs` |
| `copilot` | `project` | `dist/copilot/` | The runtime and compiled hooks document; `sync` writes `.github/hooks/hooknostic.json`, `.agents/skills/`, and the root `.mcp.json` |
| `opencode` | `project` | `dist/opencode/.opencode/` | Project plugin modules under `plugins/`, plus a copied `skills/` |
| `pi` | `project` | `dist/pi/.pi/` | Project extension under `extensions/`, plus copied `skills/` |
| `pi` | `package` | `dist/pi/` | npm package with a `pi` manifest declaring its bundled extension and skills |

The `project` outputs are directory trees copied to a project root — their generated
commands and loader paths resolve against the session's project directory. The
`package` outputs are installed instead, and their paths resolve against the
install cache.

OpenCode also supports package delivery for both families; the v2 entry differs from v1. See [OpenCode families](opencode-families.md).

## GitHub Copilot CLI

Package delivery defaults to Agent Plugins 1.0. For a 1.1 source, see the
[direct package requirements](design.md#named-agent-plugins-11-packages)
before installation. Use the exact Copilot build checked for that output;
an older client can silently skip the portable commands. Load it for one run with
`copilot --plugin-dir ./dist/copilot`, or install it through a local
marketplace:

```
copilot plugin marketplace add /path/to/market
copilot plugin install <plugin>@<marketplace>
```

A local-path marketplace install loads the plugin **live from its source
directory**: 1.0.101 copies nothing, so keep the built output where it is. A
marketplace hosted in a git repository (`.github/plugin/marketplace.json`) is
different: `plugin@marketplace` **copies** the package into
`$COPILOT_HOME/installed-plugins/<marketplace>/<plugin>/`, so a rebuilt package
reaches Copilot only after `copilot plugin update`. No route runs a dependency
install; bundle a package's Node dependencies. A plugin's
`com.github.copilot/hooks/hooks.json` runs even in `-p` sessions, and from
1.0.119 also in a folder you have not trusted (captured on 1.0.123). Its MCP
servers get `PLUGIN_ROOT` and `PLUGIN_DATA` in their environment; its native hooks get
`PLUGIN_ROOT`, and from 1.0.123 (not probed earlier) `COPILOT_PLUGIN_DATA`, but
no `PLUGIN_DATA`. With Copilot's sandbox on (`--sandbox`), a plugin hook may
write its data directory, the project and the temp directory, not its own
plugin root; the generated dispatcher writes nothing.

On the verified 1.1 route the root `hooks.json` commands receive both
`PLUGIN_ROOT` and `PLUGIN_DATA`. The latter survived a plugin update on
each [tested install path](../.capture/agent-plugins-copilot/README.md).

Project delivery writes `.github/hooks/hooknostic.json`, copies selected skills
to `.agents/skills/`, and declares MCP servers in the root `.mcp.json`. Copilot
reads one workspace MCP file: a root `.mcp.json` whenever one exists, even
empty, and `.github/mcp.json` only without it. Claude Code reads the root
file too. If `sync` would create the root file and `.github/mcp.json` already
contains servers, it reports a conflict before writing anything. Migrate those
servers to the root file first. An existing root file or an empty fallback
does not trigger this conflict. When a project targets both, each server has one entry that
serves both harnesses. A server whose per-target overrides would define it
differently for the two fails `sync`, because the file holds one definition
per name. When `components.targets` selects only one of the two, `sync` lists
the root servers in the other harness's own disable setting
(`.github/copilot/settings.json` `disabledMcpServers`, or `.claude/settings.json`
`disabledMcpjsonServers`), so it starts none of them. Names you list there
yourself are kept; `sync` removes only the ones it added (ADR-0033). Two harness requirements are not optional:

- **Start Copilot at the project root.** Repository hooks are read from the
  session's working directory, not the git root: a session started in a
  subdirectory loads only that subdirectory's `.github/hooks`.
- **Trust the folder.** Run with `--trust-folder` (for one prompt session) or
  set `COPILOT_ALLOW_ALL=true`; without trust the generated hooks are skipped
  silently. Restart the CLI after `hooknostic sync` — hook files load at startup.
  Trust gates repository hooks only: a package loaded as a plugin runs its
  hooks in an untrusted folder too (captured on 1.0.123).
- **Check enterprise policy.** An enterprise's managed settings can refuse
  project customizations outright, whatever the folder's trust:
  `strictPluginOnlyCustomization` blocks standalone repository (and user)
  hooks, skills, custom agents and MCP servers, all or the categories it names,
  and `allowManagedHooksOnly` blocks repository hooks and the hooks of plugins
  the user enabled. Under either, use package delivery through a plugin the
  policy allows. This is from GitHub's documentation (the hooks reference and
  the 2026-11-16 changelog) and was not probed; it needs managed settings.

Claude Code hooks do not run under Copilot. Copilot also reads
`.claude/settings.json` hooks, and Hooknostic's Claude entries cannot run there.
Each one carries a non-numeric `timeoutSec`, which makes Copilot drop that
file's hooks; Claude ignores the key. Copilot runs the project's Copilot target
from `.github/hooks` instead. A hand-written hook in the same
`.claude/settings.json` is dropped for Copilot too. Skills are different:
Copilot also lists `.claude/skills`, but a skill in both that directory and
`.agents/skills` resolves to Copilot's own `.agents/skills` copy.

`hooknostic doctor` reports the locally installed `copilot` version. Run
`hooknostic inspect copilot --delivery package` to see which MCP transports,
skill policies, and hook effects this build will carry.

## Pi

For a repository, run `hooknostic sync` from the configured project. It writes
`.pi/extensions/hooknostic.js` and copies selected skills to `.pi/skills/`.
Start Pi in that project with `--approve`, or use Pi's normal project trust
flow, and restart or `/reload` after rebuilding. The real Pi playback lane
verifies that the skill reaches a model request and that the extension rewrites
a shell command.

For distribution, build the Pi package output and install its npm coordinate
with `pi install -l npm:<name>@<version>` from the project where it should be
listed. Pi's project trust flow may request `--approve` for a new project.
The package's `pi` manifest declares its extension and skill paths. The
playback lane checks both `pi install -l <local-path>` and an npm-coordinate
install served by a local read-only registry; both routes load the skill and
honor the compiled hook. This local registry test makes no publication claim.

On Pi 1.x the package also carries `hooknostic-mcp.js`, a second manifest
extension that registers the package's stdio and streamable-HTTP MCP servers
with Pi's native MCP client; stdio servers run through the generated
`hooknostic-runtime/` launcher. Pi rejects SSE, so SSE servers are reported as
unsupported. Pi's default exposure applies: the model reaches the tools through
`codemode` scripts, whose calls still reach tool hooks. Pi 0.84.x has no native
MCP channel, so a `>=0.84 <1` target reports every MCP component as
unsupported. The capability report also marks permission requests unsupported
and non-string tool-output replacement approximate.

### Scope of Claude, Codex, and OpenCode installations

This is the first thing to settle when choosing between them, and it is a
property of the harnesses, not of Hooknostic.

OpenCode project plugins
live in `.opencode/plugins/`, read from the project directory with no install
step, and even `opencode plugin <module>` takes `--global` with `default: false`.
The rest of this section compares Claude and Codex.

**Neither Claude nor Codex installs a plugin per project.** `codex plugin add` writes
`[marketplaces.*]` and `[plugins."<name>@<marketplace>"]` into
`~/.codex/config.toml` and caches the package under `~/.codex/plugins/cache/`;
its binary carries the string `repository-scoped plugin migration is not
allowed`. Claude keeps plugin content in a user-level marketplace cache, where
only *enablement* is settable per project. So anything a package ships — every
skill, every MCP server — is offered in **every** session on that machine, and
an installed skill is observable from an unrelated directory
(`.capture/codex-plugin-hooks`).

The repo-level trees are the opposite: `.codex/hooks.json`,
`.opencode/plugins/`, and `.pi/extensions/` are read relative to the session's project directory and
apply nowhere else.

**A package may also be unnecessary for skills.** Codex discovers
`.agents/skills/` and OpenCode discovers `.agents/skills/`, `.claude/skills/`,
`.opencode/skill/` and `.opencode/skills/`, each project-scoped and with no
install step. A project that already keeps skills in one of those directories
gets them in those harnesses for free, and packaging buys distribution to other
machines rather than local capability. Weigh that before adding a projection
target — the package is for *shipping* a plugin, not for wiring up a repository.

## Claude Code

`dist/claude` is a valid plugin directory (`claude plugin validate dist/claude`
passes). Its `hooks/hooks.json` invokes the runtime through
`${CLAUDE_PLUGIN_ROOT}`.

**It needs Claude Code 2.1.139 or later.** Earlier builds drop the `args` of the
generated hook entries and never run them; see
[Claude Code before 2.1.139](getting-started.md#claude-code-before-21139).

**That placeholder is substituted only when Claude Code loads the directory as a
plugin.** It is *not* defined for hooks declared in `.claude/settings.json`, so
copying the generated `hooks.json` into settings produces a hook that cannot
find its runtime. Pick one of the paths below instead.

**A plugin's `SessionEnd` hooks get Claude Code's default budget**, 1.5 seconds
for all of them, whatever `timeout` the generated `hooks.json` declares; a
settings-file hook's timeout raises it, and so does
`CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`. A package build whose `session.end`
hooks have more budget than that between them warns HN111
([writing hooks safely](writing-hooks-safely.md#budget-for-what-the-hook-waits-on)).

### Translated Agent Plugins 1.1

For a [translated `SessionStart` or `Stop` package](design.md#translating-sessionstart-and-stop-for-claude-code),
use the local marketplace layout below. Point `source` at the **outer**
directory with `.claude-plugin/plugin.json` and `hooks/hooks.json`. Keep
both `portable/` and `runtime/` inside it. With native TypeScript hooks,
`runtime/hooknostic.mjs` runs those hooks and `runtime/bridge.mjs` hosts
the portable commands. Set the marketplace entry's `name` to the standard
manifest name. The verified route uses a user installation and `claude -p`.
For the example names below, from the marketplace root:

```bash
claude plugin marketplace add .
claude plugin list --json
claude plugin install portable-repo-hooks@repo-local --scope user
```

Before installing, check that no other enabled plugin uses
`portable-repo-hooks`, even under a different marketplace. Keep that true
when enabling other plugins later. Claude can list both as enabled and
run only one. `--plugin-dir` is outside this route: two same-name directories
can share saved data.

### Try it for one session

```bash
claude --plugin-dir ./dist/claude
```

`--plugin-dir` loads a plugin directory for that session only and is repeatable,
which makes it the fastest way to check a fresh build before committing to an
install.

### Install it as a plugin (recommended)

Declare a marketplace that points at the built directory. In the repository
root, `.claude-plugin/marketplace.json`:

```json
{
  "name": "repo-local",
  "owner": { "name": "your-team" },
  "description": "Hooknostic-generated hooks for this repository",
  "plugins": [
    { "name": "portable-repo-hooks", "source": "./dist/claude" }
  ]
}
```

`source` is resolved relative to the marketplace root, and the entry's `name` is
the id you install by — keep it equal to the `name` in
`dist/claude/.claude-plugin/plugin.json` (which comes from your
`definePlugin({ name })`) so the two stay legible together. Then:

```bash
claude plugin marketplace add . --scope project && claude plugin install portable-repo-hooks@repo-local
```

`--scope project` records the marketplace in the repository rather than the
user's global configuration, so collaborators get the same offer.

Copy-mode is safe for these artifacts: everything the hooks need — the manifest,
`hooks/hooks.json`, and the bundled runtime — lives inside `dist/claude`, and a
copied plugin cannot reach files outside its own directory.

### Build-time package materialization

An Agent Plugin package may need generated files committed into each native package
projection. `components.materialize` handles that without teaching Hooknostic any
package manager or language. You import a trusted Node provider into
`hooknostic.config.ts`; the provider validates its named inputs, returns one command to
run, and may normalize or validate the resulting opaque file tree.

For example, a local provider can wrap an installer owned by your project:

```ts
// build/package-materializer.ts
import { definePackageMaterializer } from "@hooknostic/sdk";

export const packageMaterializer = definePackageMaterializer({
  id: "project-packages",
  validate({ inputs }) {
    return inputs.lock === undefined ? ["a lock input is required"] : [];
  },
  plan({ inputs, outputDir }) {
    return {
      command: "project-package-tool",
      args: ["install", "--locked", inputs.lock!.absolutePath, "--output", outputDir],
    };
  },
  postprocess(files) {
    return {
      files: files.map((file) =>
        file.path === "bin/project-server" ? { ...file, mode: 0o755 } : file,
      ),
      problems: [],
    };
  },
});
```

```ts
// hooknostic.config.ts
import { defineConfig } from "@hooknostic/sdk";
import { packageMaterializer } from "./build/package-materializer.js";

export default defineConfig({
  components: {
    root: ".",
    materialize: [
      {
        provider: packageMaterializer,
        inputs: { lock: "runtime/packages.lock" },
        into: "runtime/packages",
      },
    ],
  },
  // targets: ...
});
```

Providers are executable build code and must be reviewed like the configuration that
imports them. Hooknostic ships no built-in providers and does not own lockfile parsing,
installer flags, network or cache behavior, generated-file cleanup, or ecosystem
metadata. Put those rules in the provider. Its `postprocess(files, context)` hook can
return a replacement tree plus provider-specific problems when installer output needs
normalization or is not portable across consumer machines. Successful command stdout is
discarded; on failure Hooknostic reports the final bounded tail of stderr, so providers
should return validation detail as problems rather than use stdout as an API.

Hooknostic owns the safe, component-neutral boundary around the provider:

- named inputs must be package-relative regular files whose real paths remain inside
  `components.root`;
- the provider command is invoked directly, without a shell, in the package root and
  receives a fresh output directory;
- `into` is a relative POSIX path; a leading `./` and one trailing `/` are canonicalized,
  while absolute or drive-qualified paths, backslashes, colons, control characters,
  empty segments, and `.` or `..` segments fail with HN501 before the provider runs;
- output must contain only regular files with contained, unique POSIX paths and cannot
  overwrite source files, generated files, or another provider's output.

Materialized files start with canonical mode `0644`; Hooknostic deliberately ignores
the staging filesystem's permission bits so a Windows and POSIX build cannot disagree.
When provider-owned metadata says a file is executable, return it from `postprocess`
with `mode: 0o755`. Those are the only two accepted modes, and each projector preserves
the selected mode in its output.

Core does not infer portability from filenames or byte signatures: neither can prove
what arbitrary package content means, and maintaining a partial executable-format list
would create false confidence. The trusted provider must reject host-specific or
nondeterministic output using its ecosystem's metadata and semantics. Materialization
runs once after analysis succeeds, and the same bytes are placed into every selected
package projection. It does not run for project delivery, which references files where
they already live. See [ADR-0017](decisions/0017-mcp-runtime-dependencies.md) for the full
boundary.

### MCP command reporting

Build and check reports describe only how each declared stdio command is resolved. A
`./server` command from a package source is shipped by the package; one from a
direct project source is resolved relative to that MCP source; a bare command uses
ambient platform lookup. On Windows the generated launcher searches its current
working directory before `PATH`; on other platforms it uses the platform's `PATH`
rules. `doctor` reports that order and probes only the `PATH` portion on its own
machine. It labels a result as a PATH candidate, not the resolved executable, and
treats a missing candidate as advisory because the eventual consumer can have a
different working directory and environment.

Hooknostic does not parse shebangs or infer interpreters, dynamic libraries, daemons, or
other transitive runtime dependencies. Remote servers have no launched command to
report. Materialization is package content and is not inferred from MCP declarations;
if an MCP server uses a materialized tree, its own command, arguments, or environment
must point at that content.

### The npm case

`components.runtimePackage` remains the separate harness-owned npm contract.
Configure it with a dedicated runtime manifest and npm
lockfile. Claude projection emits those files as
`dist/claude/package.json` and `dist/claude/package-lock.json`; when it creates
the marketplace cache entry, Claude runs its own locked `npm ci --ignore-scripts`.

Keep this manifest separate from the project manifest used to build Hooknostic:
it must contain only MCP runtime dependencies. Do not commit `node_modules` to
the artifact. This path supports pure-JavaScript npm packages, and only Claude
honours it — no other harness installs anything. Dependencies that
need lifecycle scripts or native compilation are outside the contract, as are
pnpm and Yarn lockfiles. A dependency whose lockfile entry declares
`hasInstallScript` fails `check`: Claude's install skips lifecycle scripts
rather than refusing them, so the package would install unbuilt and fail when
the plugin imports it. If you have verified a package works without its script,
name it in `components.runtimePackage.allowInstallScripts` — that records your
judgement, it does not make the script run. The behavior is captured for Claude Code 2.1.260 in
[`.capture/claude-marketplace-deps`](../.capture/claude-marketplace-deps/README.md)
and defined in [ADR-0012](decisions/0012-claude-plugin-runtime-dependencies.md).

### Updating an installed plugin

**Installing copies the plugin; it does not run `dist/claude` in place.** Claude
Code copies it into a versioned cache at
`~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/`, so a later
`hooknostic build` rewrites the output directory while the installed hooks keep
running the copy made at install time. Publishing a rebuild takes three steps:

```bash
claude plugin marketplace update repo-local && claude plugin update portable-repo-hooks@repo-local
```

and then a Claude Code restart, which is when an update actually takes effect.

**Give the plugin a version and bump it.** Hooknostic writes
`.claude-plugin/plugin.json` from your `definePlugin({ name, version })` (or,
with `components` configured, from the Agent Plugin manifest it reads). A
plugin with a pinned `version` is only updated when that field changes, and the
cache path is keyed on it — so a rebuild published under an unchanged version
leaves collaborators on the old hooks with no error to notice. Treat the version
as part of the hook change: bump it whenever hook behavior changes, in the same
commit.

Omitting `version` is not a fix — Claude Code substitutes the resolved commit
SHA only for git-based marketplace sources, which a local path is not. While
iterating on hooks, prefer `--plugin-dir ./dist/claude`, which reads the build
output directly and needs neither a version bump nor a reinstall.

### Wire it by hand from `.claude/settings.json`

If a plugin install is unwanted, declare the hooks in `.claude/settings.json`
yourself using `${CLAUDE_PROJECT_DIR}`, which *does* resolve there:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": ["${CLAUDE_PROJECT_DIR}/dist/claude/runtime/hooknostic.mjs"],
            "timeout": 6
          }
        ]
      }
    ]
  }
}
```

Mirror one entry per native event name in the generated
`dist/claude/hooks/hooks.json`, keeping its `timeout` (seconds). The exec `args`
form and `${CLAUDE_PROJECT_DIR}` both resolve here (verified against Claude Code
2.1.250), and the runtime module is the same one the plugin form uses — only the
wiring differs. This form has to be re-checked whenever the hook set changes,
since nothing regenerates it; the plugin form is the maintainable option.

## Codex CLI

For a repository consuming its own hooks, point `.codex/hooks.json` at the built
artifact instead of copying the tree:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "hooks": [
          { "type": "command", "command": "node dist/codex/.codex/hooknostic/hooknostic.mjs", "timeout": 10 }
        ]
      }
    ]
  }
}
```

The command is relative to the session's project directory. Referencing beats
copying here: there is no second copy of the bundle to go stale, and nothing to
repeat after a rebuild. It also lets you scope each event's timeout, which the
generated manifest cannot — it gives every event the same dispatch budget.

To distribute the artifact to a *different* repository, copy the tree instead:

```bash
cp -r dist/codex/.codex .
```

Codex loads `<git-repo-root>/.codex/hooks.json` **only for trusted projects**,
and prompts once per hook for hook trust. Both are Codex's own review
mechanisms; Hooknostic never writes trust state. In practice that means:

- The project needs `[projects.'<absolute path>'] trust_level = "trusted"` in
  `~/.codex/config.toml`.
- Each hook needs persisted hook trust
  (`[hooks.state.'<path>:<event>:i:j'] trusted_hash = "sha256:…"`), granted by
  accepting the prompt.

For an entry in `.codex/hooks.json`, the trusted hash is computed from the
entry's configuration, not from the files its command runs: its event, its
matcher and its handler, which holds the command, the timeout and, from
codex-cli 0.173.0, `onFailure` (`hook_hash` in codex-rs
`hooks/src/engine/discovery.rs`, read at rust-v0.173.0 and rust-v0.175.0,
whose test `failure_policy_is_preserved_in_discovery_and_trust_hashes` hashes
`"block"` and `"continue"` differently). So a rebuild that only changes the
bundled runtime keeps the trust, and a rebuild that changes an entry loses it.

**`runtime.onHookError: "block"` changes entries on Codex 0.173.0 and later.**
Under it the PreToolUse, UserPromptSubmit, PermissionRequest and PreCompact entries carry
`onFailure: "block"`, so they change, and need trust again, in two cases:

- you switch `onHookError` to or from `"block"`;
- a project that already uses `"block"` is rebuilt, or synced with
  `hooknostic sync`, by a Hooknostic release that emits `onFailure`. The
  config has not changed, but the entries have.

Until those entries are trusted again, Codex can skip them: an entry whose
recorded hash no longer matched did not run on codex-cli 0.151.0 (below). That
is the opposite of what `"block"` asks for. Approve each changed entry, then,
before relying on the guards, make a harmless call that one of them denies and
check that it is refused, by its effect rather than by Codex's hook lines
([writing hooks safely](writing-hooks-safely.md#fail-closed-when-the-hook-process-itself-fails)).

Three things measured on codex-cli 0.151.0 that the obvious reading gets wrong,
each of which can leave a correctly built and correctly wired artifact silently
not running:

- **Codex prints `hook: <Event> Completed` for a hook it skipped.** That line is
  not evidence the hook ran. Verify by effect — did the thing your hook does
  actually happen — never by Codex's own output.
- **Trust is per entry, not per file.** A stale hash on one event does not stop
  another from running, so approving `Stop` says nothing about
  `UserPromptSubmit`. Check for an entry per event you wired.
- **`--dangerously-bypass-hook-trust` did not rescue an entry whose recorded
  hash was stale.** It is accepted and the hook still did not run. (It has been
  observed to work for an entry with *no* recorded trust state on 0.148.0, so
  these may not conflict — but do not rely on the flag to test a modified hook
  config.)

Two more, measured on codex-cli 0.156.1:

- **In a linked git worktree, Codex runs the root checkout's hooks, never the
  worktree's.** Codex never loads a `.codex/hooks.json` copied or generated into
  a worktree made by `git worktree add`, even when the worktree is explicitly
  trusted. A session there runs whatever the root checkout's
  `.codex/hooks.json` holds, or nothing if it holds none. Codex prints hook lines
  for those hooks, so the session looks hooked. Install the artifact in the root
  checkout, and grant its trust there, before relying on it from any worktree.
  `hooknostic sync`, `verify`, and `doctor` warn HN107 when they find Codex
  project wiring in a linked worktree, and name the root checkout.
  ([evidence](../.capture/codex-worktree-hooks/README.md))
- **Code Mode does not bypass a shell guard.** Current models (the gpt-5.6
  catalog, `tool_mode: "code_mode_only"`) run commands through one JavaScript
  `exec` tool that calls `tools.exec_command`. The `exec` call itself never
  reaches a hook. Every command it runs does, as `Bash` with `{ command }`, the
  same as a direct call, so a `match: { kind: "shell" }` guard sees and can deny
  each one. It cannot see the script that composes them.
  ([evidence](../.capture/codex-code-mode/README.md))

## OpenCode

### V2 package delivery

For a v2 target, the generated package supplies a default plugin definition. Point
`opencode.json` at the absolute package directory with the plural `plugins` field:

```json
{ "plugins": ["/absolute/path/to/dist/opencode"] }
```

On Windows use a JSON-escaped absolute path or forward slashes. The captured v2
package probe loads a relocated installed package this way; a scoped npm coordinate
was separately verified through a loopback registry. See [version families](opencode-families.md)
and [package evidence](../.capture/opencode-v2/README.md). The combined example already
bundles its MCP dependencies. Restart the harness and verify its skill, MCP greeting,
and harmless hook marker as in the [marketplace tutorial](tutorials/04-packaging-with-agent-plugins.md).

### V1 delivery

The instructions below describe the v1 target and its singular `plugin` field.
In the combined example, use `dist/opencode-v1` for these instructions.

What the build emits depends on the target's `delivery`, and the two install
completely differently.

### `delivery: "package"` — an npm package

The output directory *is* an npm package: a `package.json` declaring
`exports["./server"]`, an `index.js` entry, and the compiled modules beside it.
OpenCode loads exactly the module that condition names. Install it by naming the
directory in the project's `opencode.json`:

```json
{ "plugin": ["./path/to/dist/opencode"] }
```

The path needs no registry publication — a local directory is enough.

**Bundle the dependencies.** Nothing installs them for you on this route: a
local-path package's declared `dependencies` are *not* installed, measured on
1.18.30 — a package declaring one loaded fine and then failed to resolve it.

Vendoring is not an alternative here, even though OpenCode itself would accept
it. Ordinary Node resolution does apply at runtime, so a `node_modules` beside
the module resolves; but Hooknostic never inventories `node_modules`, at any
depth, so one placed in the source package is stripped and never reaches the
output ([`load.ts`](../packages/agent-plugin/src/load.ts),
`AGENT_PLUGIN_DEFAULT_EXCLUDED_NAMES`). Following that route leaves an MCP
server's imports unresolved with no build error.

### Publishing it, and installing by name

The third route is publication. `npm publish` the output directory, then
consumers run `opencode plugin <name>`; the package is fetched on first load
into `<cache>/opencode/packages/<name>@latest/node_modules/<name>/` and read
through `exports["./server"]`. Skills and MCP servers arrive with it, resolving
their own assets at that cache location.

**Name the package with `npmName`.** Scoped coordinates work on this route, and
an Agent Plugins manifest name cannot be one — `@` and `/` are outside the
grammar the specification permits — so the target declares it instead:

```ts
opencode: {
  version: ">=1.18 <2",
  delivery: "package",
  output: "./dist/opencode",
  npmName: "@acme/my-plugin-opencode",
},
```

It is per target rather than per plugin because each target's output is a
different npm package: an OpenCode package and a plugin directory are not
interchangeable contents, so publishing two means two coordinates. Suffixing the
harness keeps a plugin's packages together when sorted. Set it on a target whose
harness does not publish an npm package, and the build refuses it rather than
leaving a setting that quietly does nothing — the adapter has to say that its
package delivery publishes under a coordinate, and the emitted manifest has to
carry the one declared.

**This is the only OpenCode route that installs a dependency closure.** A
published package's declared `dependencies` do resolve, unlike on the local-path
route above. That does not make `components.runtimePackage` work here — the
route reads the package's own generated manifest, not the separate runtime
manifest that component supplies — and bundling remains the recommendation,
because it works on all three OpenCode routes and across the harness adapters.

> **An installed plugin does not follow new publications.** The cache directory
> is named `@latest`, but it pins the exact version resolved at first load.
> Publishing a new version changes nothing for existing consumers, and
> `opencode plugin <name> --force` — documented as "replace existing plugin
> version" — did not move an installed 1.0.0 to a published 1.0.1. Deleting
> `<cache>/opencode/packages/<name>@latest` did. Unlike Claude and Codex, where
> bumping the version is the whole update story, here it is not enough.

Measured on 1.18.30; see `.capture/opencode-npm-publish` and
`.capture/opencode-plugin-routes`.

**A relative path is relative to the config file, not to you.** An entry in a
`plugin` array resolves against the directory of the `opencode.json` that
declares it. In the root `opencode.json` above, `./path/to/dist/opencode` is
therefore project-root relative and means what it looks like. Upstream considers
this intended and closed a report of it as such
([#28384](https://github.com/anomalyco/opencode/issues/28384)), so it is a rule
to write against rather than a bug to wait out.

> **Do not install this with `opencode plugin <relative-path>`.** That command
> writes your argument into `.opencode/opencode.json` without rewriting it for
> that file's directory, so a path given from the project root lands one level
> too deep at `<project>/.opencode/<path>`. The install reports success and the
> plugin silently never loads — a missing plugin directory is dropped with no
> diagnostic ([#48577](https://github.com/anomalyco/opencode/issues/48577)).
> Declare the path in the root `opencode.json` yourself, or pass an absolute
> path. Confirmed on 1.18.30 and 1.18.31, with the relevant upstream code
> unchanged since May 2026; recorded in `.capture/opencode-plugin-routes`.

Two plugins from one repository no longer collide: each package carries its own
name and its own directory, rather than every build writing the same
`.opencode/plugins/hooknostic.js`.

### `delivery: "project"` — a module in the scanned directory

Output directories are sandboxed strictly below the config directory, so the
build cannot write `<project>/.opencode/` itself. For a repository consuming its
own hooks, bridge to it with a one-line re-export rather than a copy —
`.opencode/plugins/hooknostic.ts`:

```ts
export { HooknosticPlugin } from "../../dist/opencode/.opencode/plugins/hooknostic.js";
```

The loader scans `.opencode/plugins/` for `*.ts` / `*.js`, and a re-export
satisfies it. This is the better shape: one bundle, nothing to re-copy after a
rebuild, and it cannot drift from the artifact. It is also type-checked if you
type-check that directory.

To distribute the artifact to a *different* repository, copy the tree instead:

```bash
cp -r dist/opencode/.opencode .
```

The 1.18 loader scans `.opencode/plugins/` for `*.ts` / `*.js` only, which is
why the artifact is `hooknostic.js` and not `.mjs`. A global install is possible
by copying the same file to `~/.config/opencode/plugins/`, at the cost of
applying it to every project.

## Committing artifacts, or building them

**Commit `dist/`.** That is the default, and the reasoning is in
[ADR-0006](decisions/0006-artifact-distribution.md): the artifact is
dependency-free by design, has to be on disk before a session starts, fails
*silently* when it is missing, and committing is the only arrangement where the
thing you reviewed is the thing that runs — which matters for files that execute
on every session event and can block a shell command. This repository practises
it too: `examples/rewrite-shell` and `examples/agent-plugin` commit their build
output, `examples/local-project` commits what `hooknostic sync` writes into a
project, and CI rebuilds all three and fails on any diff.

Two things to set up alongside it:

- **A drift check.** Rebuild in CI and fail if anything changed — `git status
  --porcelain` rather than `git diff`, so a *new* artifact file is caught as
  well as a changed one. Push it earlier than CI if you can; the person most
  likely to be running a stale artifact is the one who just edited an imported
  module, and CI tells them after they push.
- **`linguist-generated=true`** on the output directory, so review collapses it.
  Not `-diff`, which would hide a hand edit — the drift check is the real
  defence there.

**Building in a setup step** stays supported for a consumer who accepts the
trade: nothing is in history, and until every consumer runs `hooknostic build`
their harness silently runs no hooks.

Either way, keep `hooknostic-build.json` — it records which capability each hook
resolved to per target, and is the first thing to read when a hook behaves
differently across harnesses.

Note that **no target picks a rebuild up on its own** — every harness reads its
hook configuration at session start, so restart it after a build. Output
directories are also sandboxed strictly below the config directory, so `.codex/`
and `.opencode/` cannot be emitted straight to the project root. If you *copy*
the tree there, the copy has to be repeated after every build; the
reference-in-place wiring above avoids that entirely and is why it is the
recommended shape for a repo consuming its own hooks. A marketplace-installed Claude plugin needs the
version bump and update flow above. This is worth a `postbuild` script or a
`justfile` target rather than a line in a README nobody re-reads.

## Agent Plugins layout

With `project: { root: "." }` and `components: { root: ".", targets: ["claude"] }`, the configured Claude
output is a complete native plugin: `.claude-plugin/plugin.json`, copied skills,
translated `.mcp.json`, any Claude-specific overlay, and optional Hooknostic hooks.
Install or reference that output exactly like any other Claude plugin. No generated
files are written beside the portable source components.

Codex gets a **native** plugin, not a filtered portable one. It can read a
portable package — a root `plugin.json` with its schema URL installs, its
`skills/` are discovered and its `mcp.json` servers register — but a portable
manifest cannot carry hooks and *outranks* the one that can. A package declaring
both loads its skills and silently ignores every hook. So the projection removes
the portable `plugin.json` and `mcp.json` and writes native replacements:

```
dist/codex/
├── .codex-plugin/plugin.json   ← name, version, skills, mcpServers, hooks
├── .mcp.json                   ← native MCP shape
├── skills/…                    ← copied
├── hooks.json                  ← compiled hooks
└── hooknostic/hooknostic.mjs   ← the runtime
```

One installed plugin then carries all three components. Use `delivery: "package"`:

```ts
codex: { version: ">=0.153 <1", delivery: "package", output: "./dist/codex" },
```

That range is narrower than the `>=0.148 <1` the local example above uses, and the
build rejects `delivery: "package"` outside it: hook delivery from an installed plugin
is only established from 0.153.

`delivery: "project"` still emits the repo-level `.codex/` tree instead, which is the
right choice for a repository consuming its own hooks — it needs no install and
stays project-scoped.

Two things the native shape changes. Declared MCP headers **survive**, as
`http_headers`, where the portable route drops them — so a server authenticated
by an `Authorization` header works here and does not through a root manifest.
And an `sse` server is **dropped** rather than translated: Codex selects the
transport from `command` vs `url` and ignores the portable `type`, so an
untranslated sse server would register as a `streamable_http` connection to the
same url. It follows `components.onUnsupported` — an error by default, a
recorded omission under `"warn"`.

Install from a marketplace whose `.agents/plugins/marketplace.json` points at the
output, then `codex plugin add`. Remember that this is a **user-level** install:
the plugin's skills and servers are then offered in every session on the machine.

**A plugin whose files change needs its hooks approved again.** From Codex
0.164.0 a plugin's hook approval is bound to a hash of the plugin's *contents*,
not only its hook declarations, and Codex checks the contents before each hook
runs. The hash covers every file's relative path, size and bytes (Python
bytecode, `.venv` and `.egg-info` excepted), not timestamps. The bundled
`hooknostic/hooknostic.mjs` is part of those contents, so an update that
installs a changed bundle changes the hash even when `hooks.json` is identical,
and Codex does not run those hooks until they are approved again. A rebuild
that reproduces the installed files byte for byte keeps the hash; one made by
a different Hooknostic version does not, because the bundle embeds the release
version. This differs from the [repo-level route](#codex-cli), whose trust
covers only the hook command. (Source-derived, not live-probed here:
openai/codex#54619, first in `rust-v0.164.0`, which records
`trusted_content_hash` beside `trusted_hash`;
`codex-rs/hooks/src/engine/plugin_fingerprint.rs`.)

OpenCode v1 needs no install step. Its package projection is an npm package, named
from a project's `opencode.json` `plugin` array — a local directory path is
enough, with no registry publication and nothing copied into the repository. The
compiled hook module and the generated components module sit at the package root
and are both re-exported from the entry `exports["./server"]` names, while the
author's package nests one level down under `package/`, where it cannot collide
with a generated name. It is the only harness of the three whose projection is
project-scoped rather than user-level. See
[ADR-0011](decisions/0011-agent-plugin-native-projection.md).
