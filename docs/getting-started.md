# Getting started

This walkthrough takes you from an empty folder to portable hooks running in a real
coding agent. It's the long-form version of what the [tutorials](tutorials/) then build
on. Time: about 15 minutes.

**Prerequisites:** Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`, and at least one supported agent installed
(Claude Code, OpenAI Codex CLI, OpenCode, or Pi). The sample config below uses
the first three; [Pi installation](installing-artifacts.md#pi) covers its project
and package routes.

For a combined standards-based package, start with [packaging and marketplaces](tutorials/04-packaging-with-agent-plugins.md). For repository integration, use [init, sync, and verify](project-integration.md). This walkthrough retains the hooks-only authoring path.

## 1. Install the authoring and CLI packages

Hook authors use `@hooknostic/sdk` (the authoring API) and `hooknostic` (the CLI).
`@hooknostic/agent-plugin` is the public loader/projection-contract package for tool
authors; the CLI already contains what it needs to project Agent Plugins.

Give the empty folder its own `package.json` before you install: without one,
npm installs into the nearest parent folder that has one. Hooknostic is ESM, so
set `"type": "module"` too:

```bash
npm init -y
npm pkg set type=module
npm install --save-dev @hooknostic/sdk hooknostic
```

With pnpm 12, `pnpm init` already sets `"type": "module"`. Allow esbuild's
install script when you add the packages, or pnpm exits 1 with
`ERR_PNPM_IGNORED_BUILDS` on this and every later install:

```bash
pnpm init
pnpm add -D --allow-build=esbuild @hooknostic/sdk hooknostic
```

Then run each `npx hooknostic` command below as `pnpm exec hooknostic`: `pnpm init`
names pnpm in the `devEngines` field, so npm's `npx` refuses to run in the project.

Hooks and configuration never import Zod, and the generated runtimes carry their
own copy. Only code that imports the SDK's runtime schemas from
`@hooknostic/sdk/schemas` uses it. If yours does, list `zod@^4.6.7` in your own
dependencies, because your code imports it. Under Yarn Plug'n'Play that import
fails until you do.

Under Yarn Plug'n'Play, run each `npx hooknostic` command below as
`yarn hooknostic`, which runs the project's own CLI under Yarn's runtime: the
project's `.pnp.cjs`, the file that tells Node where Yarn put each package.
To build with a CLI installed with npm elsewhere, globally or in another
directory, load that file into Node yourself from the project directory with
`node -r`, and name
the package's `bin/hooknostic.mjs` (the `node_modules/.bin` entry is not
always a Node script). For a CLI installed outside the project, such as a
global npm install, in a POSIX shell:

```sh
node -r ./.pnp.cjs "$(npm root -g)/hooknostic/bin/hooknostic.mjs" build
```

In PowerShell:

```powershell
node -r ./.pnp.cjs "$(npm root -g)\hooknostic\bin\hooknostic.mjs" build
```

The suite runs this with the CLI installed in an ordinary directory outside
any other Yarn Plug'n'Play project; a global prefix follows the same route,
which the suite does not run, and a CLI installed inside another such
project's tree is untested. Run any other way (`npx`, a globally installed
`hooknostic` run directly, `pnpm dlx`), a build that needs a package from
Yarn's install fails with HN504. `yarn dlx` is unsupported too, and best
effort: at most it builds when the project's Zod is in range, it can fail in
other ways, and it never warns HN110, because looking up the project's SDK
there would break the build (#216).
See [ADR-0041](decisions/0041-yarn-pnp-runtime.md).

pnpm's Plug'n'Play mode (`nodeLinker: pnp` in `pnpm-workspace.yaml`; pnpm 12
ignores `node-linker` in `.npmrc`) is best effort: run each command as
`pnpm exec hooknostic`. It built and ran with pnpm 12.21.0 in one recorded
check (`.capture/pnpm-pnp`), but no test suite runs it. With an SDK of 0.13.0
or earlier, `pnpm exec` builds also bundle the CLI's own copy of the SDK,
HN110 does not warn there about a CLI and an SDK on different releases, and
doctor reports the project's SDK as `not-found`. Run `build` and `doctor` as
`node node_modules/hooknostic/bin/hooknostic.mjs build` (or `doctor`)
instead. Under pnpm 11, `pnpm exec` never warns HN110 and doctor does not look
the SDK up, whatever the release; the same `node` command does. With pnpm's
`symlink: false`, no build finds the SDK at all. For a supported pnpm install, keep pnpm's default, `nodeLinker: isolated`.

> **Trying unreleased changes?** The commands above install the latest release
> from npm. To try a checkout of this repo instead, pack the SDK and CLI from it
> as tarballs and install both of those, so they stay on one release; the
> [publishing guide](publishing.md#testing-without-publishing-the-everyday-flow)
> shows the packing commands. Everything below is identical from that point on.

Add TypeScript if you want type checking while authoring. It's optional: the CLI
bundles your source itself, so a separate compile step isn't required.

## 2. Write your first hook

Create `src/hooks.ts`:

```ts
import { definePlugin, hook, block } from "@hooknostic/sdk";

export default definePlugin({
  name: "my-first-hooks",
  version: "0.1.0",
  hooks: [
    hook("tool.before", {
      id: "no-force-push",
      match: { kind: "shell" },                       // any shell tool, on any harness
      capabilities: { block: "required" },            // we rely on being able to block
      run({ tool }) {
        const command = tool.shell?.command;          // normalized: Bash, PowerShell, bash, shell, powershell, …
        if (command === undefined) return block(`Unrecognized ${tool.nativeName} input`);
        if (/git\s+push\s+.*--force(?!-with-lease)/.test(command)) {
          return block("Use --force-with-lease instead of --force.");
        }
        // returning nothing = let the command through
      },
    }),
  ],
});
```

Three things to notice:

- `match: { kind: "shell" }` uses the portable tool classification — you don't need to
  know that Claude names its shell tool `Bash`. `tool.shell.command` is the command
  normalized the same way; it is undefined only for a shell tool whose argument shape
  has not been captured, and this guard refuses what it cannot read.
- The `capabilities` block declares what the hook *relies on*. This is what lets
  Hooknostic verify, per target, that the hook will actually work — before anything is
  generated. Keys are relative to the hook's event: `block` here means
  `tool.before.block`, the full id diagnostics and reports print.
- The hook returns an *effect* (`block(...)`), a list of effects, or nothing. It never
  talks to a harness directly.

## 3. Configure your targets

Create `hooknostic.config.ts`:

```ts
import { defineConfig } from "@hooknostic/sdk";

export default defineConfig({
  entry: "./src/hooks.ts",

  targets: {
    claude:   { version: ">=2.1.139 <3",   delivery: "package", output: "./dist/claude" },
    codex:    { version: ">=0.148 <1", delivery: "project",  output: "./dist/codex" },
    opencode: { version: ">=1.18 <2",  delivery: "project",  output: "./dist/opencode" },
  },
});
```

Delete any target you don't use. The `version` ranges pin which harness versions the
build is validated against — builds compile against these ranges, never against
whatever happens to be installed, so they're reproducible on any machine.

### Claude Code before 2.1.139

Claude targets start at Claude Code 2.1.139. A Claude target whose `version` reaches
below it, as the earlier recommended range did by starting at 2.1, fails `check` and
`build` with HN203, and no setting accepts or downgrades that error.

The reason: Claude Code before 2.1.139 drops the `args` of an exec-form hook entry
(`"command": "node"` with `"args": [...]`), which is the only form Hooknostic generates.
It runs `node` alone, which reads the hook's input as a script and fails, and the
session carries on. So hooks built for those builds never ran there, and a guard
allowed everything it was written to stop. The
[capture](../.capture/claude-exec-form/README.md) shows this on 2.1.100 and 2.1.138,
and the same entries running from 2.1.139.

If your config has such a range:

1. Change the Claude target's `version` to `">=2.1.139 <3"`, or a narrower range
   inside it.
2. Upgrade Claude Code to 2.1.139 or later wherever the hooks run. `npx hooknostic doctor`
   shows each installed build and marks one below 2.1.139 `WARN`, outside the adapter's
   validated range, exiting 2.
3. Rebuild with `npx hooknostic build` and redeploy the package, or rerun
   `npx hooknostic sync` for project delivery.

Changing the config alone cannot make an older Claude Code run your hooks: the
generated entries are the same exec form, and only Claude Code 2.1.139 or later runs
them.

## 4. Check before you build

```bash
npx hooknostic check
```

`check` answers one question — *can this source deliver its declared behavior on every
configured target?* — and writes no files. If a target can't support something a hook
marked `required`, you get a compiler-style diagnostic naming the hook, the capability,
the target, and your options:

```
HN201 capability unsupported

  src/hooks.ts:18
  hook "approve-database"

  requires: tool.before.requestApproval
  target:   codex
  support:  unsupported

  Remediation: make the capability optional, add a target-specific
  fallback, exclude codex from this hook, or narrow the build target.
```

Our force-push guard only needs `tool.before.block`, which all three configured harnesses support
exactly, so `check` passes clean. Put this command in CI.

## 5. Build

```bash
npx hooknostic build
```

This runs the same analysis, then bundles your hook code, emits one self-contained
directory per target, and writes the build report beside the config:

```
hooknostic.config.ts
hooknostic-build.json    ← the build report
dist/
├── claude/     a complete Claude Code plugin (manifest + hooks.json + bundled runtime)
├── codex/      a .codex/ tree to copy into a repo root
└── opencode/   an OpenCode project plugin tree (.opencode/plugins/hooknostic.js)
```

The build is atomic — if any selected target fails, nothing is written. Open
`hooknostic-build.json` to see exactly how every capability resolved on every target;
it's the first place to look whenever behavior differs across harnesses.

Want fewer targets for a quick iteration? `npx hooknostic build --target claude`
narrows the set (it can only narrow — the config defines what's allowed).

## 6. Install the output into a harness

`hooknostic build` stops at its configured output; `hooknostic sync` additionally maintains project wiring ([guide](project-integration.md)) — every harness gates hook loading behind its
own trust and review mechanism, and Hooknostic never touches that state. The fastest
path per harness:

- **Claude Code** — try it for one session, no install:

  ```bash
  claude --plugin-dir ./dist/claude
  ```

- **Codex CLI** — copy the tree to your repo root, then let Codex's own trust prompts
  run:

  ```bash
  cp -r dist/codex/.codex .
  ```

  In a linked git worktree, copy it to the root checkout instead. Codex never
  loads a worktree's own `.codex/hooks.json`
  ([details](installing-artifacts.md#codex-cli)).

- **OpenCode** — copy the tree to your repo root:

  ```bash
  cp -r dist/opencode/.opencode .
  ```

Test the decision first with [portable-event dispatch](testing-your-hooks.md). For a harmless live activation check, use the marker command in the [combined example](../examples/agent-plugin/README.md); do not use a real force push as an installation test.

The full installation story — installing the Claude output as a proper plugin, version
bumping, Codex trust configuration, committing `dist/` vs building on demand — is in
[Installing built output](installing-artifacts.md).

## 7. Two more commands worth knowing

```bash
npx hooknostic doctor            # are my *installed* harness versions inside the validated ranges?
npx hooknostic inspect claude    # show the capability table: what can this target do, and why?
```

`doctor` first prints the hooknostic and Node.js versions, plus your project's
`@hooknostic/sdk` when there is a config (`--json` carries them under `runtime`
instead, and `npx hooknostic --version` prints the CLI's alone). It then inspects
installed versions, runtime availability, and project wiring; it warns when an installed
harness is newer than what the adapter has been validated against. It exits 2 when
a configured harness isn't installed (`MISS`) or is outside its supported range
(`WARN`), so with this config it exits 2 on a machine that lacks any of the three
or has one outside its supported range, such as OpenCode 2.x against `>=1.18 <2`.
`inspect` renders the adapter's capability table — support level and rationale per
capability — which is how you answer "would `requestApproval` work on OpenCode?"
without trial and error.

## Where next

- [Writing hooks safely](writing-hooks-safely.md): read before you ship — what a bundled
  hook must not do, and `HOOKNOSTIC_DEBUG` for when one does nothing.
- [Tutorial 2 — Rewriting tool input](tutorials/02-rewriting-tool-input.md): optional
  capabilities and graceful degradation, the feature that makes portability practical.
- [Tutorial 3 — Injecting context](tutorials/03-injecting-context.md): what happens
  when a target genuinely can't do what you asked, and how policies let you decide.
- [Core concepts](concepts.md) if you skipped it — ten minutes that make everything
  else make sense.
