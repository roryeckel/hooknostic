# Upgrading to 0.15.0: rebuilds, re-rated capabilities and stricter effects

0.15.0 rates several capabilities from new captures, and some ratings fall
below the default `compatibility.minimum` (`emulated`). Dispatch also checks more
of what a hook returns. This guide is for a project built with 0.14.x. Work in
this order: upgrade the packages (section 1), change what the new release
refuses and check (section 2, using sections 4 to 9 for the harnesses you
target), and only then rebuild, deploy and trust the changed entries again
(section 3). Deploying before section 2 can silently drop a rewrite or a stop
prevention your hooks relied on.

Two things decide what a lower rating does to you. A hook that declares a
capability `required` fails the build with HN201 when its rating is below the
minimum. A hook that declares it `optional` builds, with an HN102 line, and
`ctx.capabilities.has(...)` then answers `false` at runtime. If the hook returns
the effect anyway, dispatch refuses it with HN401, and `runtime.onHookError`
decides what follows: under the default `"continue"` the harness goes on as if
the hook had not answered, and under `"block"` the event is blocked if the hook
itself could block it there.

To keep an approximate capability, lower the minimum for that target only:

```ts
targets: {
  copilot: {
    version: ">=1.0.101 <2",
    delivery: "project",
    output: "./dist/copilot",
    compatibility: { minimum: "approximate" },
  },
},
```

`onBelowMinimum: "warn"` instead keeps a `required` capability's build passing
with a warning, and leaves an optional one unavailable; it cannot keep an
unsupported one. `hooknostic inspect <target> --config hooknostic.config.ts`
prints every rating your configured range gets, with its rationale, which is
where an approximate rating says how it falls short. Without `--config`,
`inspect` answers for the harness's recommended range.

## 1. Upgrade the SDK and the CLI together

The new CLI cannot build hooks against a 0.14.x SDK. Its generated runtime
imports `copyJsonValue` and `withReportedModel`, which `@hooknostic/sdk` gains in
this release, and it bundles the project's own SDK. A build with an `entry`
that resolves an older SDK warns HN110 and fails with HN301 and esbuild's
`No matching export in "node_modules/@hooknostic/sdk/dist/index.js" for import
"copyJsonValue"`. Upgrade them in one command, adding
`@hooknostic/agent-plugin@0.15.0` if you depend on it:

```sh
npm install --save-dev @hooknostic/sdk@0.15.0 hooknostic@0.15.0
```

With pnpm, run `pnpm add -D @hooknostic/sdk@0.15.0 hooknostic@0.15.0`, adding
`--allow-build=esbuild` if the project has not
[allowed esbuild's install script](../getting-started.md#1-install-the-authoring-and-cli-packages)
yet. If your project imports the SDK at runtime, use `--save` (pnpm: without
`-D`) for it instead. The commands below use `npx hooknostic`; under pnpm run
`pnpm exec hooknostic`, and under Yarn Plug'n'Play `yarn hooknostic`.

## 2. Change what the new release refuses, then check

Read the sections for the harnesses you target (4 to 8) and section 9, and make
the configuration and hook changes they name. Then run `npx hooknostic check`
until it exits 0. Read its information lines too: an HN102 on a capability your
hook relies on means that hook will stop using it once deployed, with no error.
If your configuration sets `compatibility.optionalUnavailable: "silent"`, set it
to `"info"` for this check, or no HN102 is printed.

The changes most projects meet:

- a Claude Code range below 2.1.139 (HN203);
- a required capability whose rating dropped (HN201): Claude Code rewrites,
  Claude Code PermissionRequest context, Codex approval requests, and Copilot and
  pi stop prevention;
- a Claude Code `Bash`-only guard beside a hook that admits Monitor (HN301);
- an MCP `env` key spelled `plugin_root` or `Plugin_Data` (HN503).

## 3. Rebuild, deploy, and trust again

Unlike 0.14.2, this release changes the generated runtime of every target,
Claude Code's shell matcher (section 4), Codex's entries under
`onHookError: "block"`, and the MCP launcher, so every target needs its new
output deployed:

- **Package targets:** for a Claude Code plugin with a `version`, bump that
  version in your source first (`definePlugin({ version })`, or the Agent Plugin
  manifest): an installed plugin keeps running its cached copy and is updated
  only when the version changes. Then run `npx hooknostic build`, redeploy each
  package, update the installed plugin and restart Claude Code
  ([updating an installed plugin](../installing-artifacts.md#updating-an-installed-plugin)).
- **Project integration** (a configuration with `project.root`): run
  `npx hooknostic sync`, which builds the project targets itself, then
  `npx hooknostic verify`, and commit the regenerated files. A project synced
  with 0.14.x reports them as modified until you do. Do not run a plain `build`
  first: it rewrites the synced files, and `sync` then refuses them as ownership
  conflicts. Where the same configuration also has package targets, build those
  alone with `npx hooknostic build --target <name>` (several as `--target a,b`).
- **Other project targets:** run `npx hooknostic build` and install the output
  the way you installed it before.

On Windows, rebuild every target that carries MCP servers even if nothing else
changed. A launcher built by 0.14.2 replaces cross-spawn's quoting of a batch
file's arguments with its own. With cross-spawn 7.1.x, which an unlocked install
of 0.14.2 could resolve from 2026-11-28, it escapes them once where a `%*` shim
needs two levels. A double quote inside an argument can then expose `&` or `|`
in that or a later argument and let `cmd.exe` run argument text as a command:
the repository's own launcher test exited 255 with `'b' is not recognized`
([dependency record](../dependencies.md#cross-spawn-71-batch-escaping-2026-11-30)).
With cross-spawn 7.0.6 it inherits the argument-quoting and expansion defects
described in section 10, through which one argument alone could run a command.
A launcher built by 0.15.0 quotes as cross-spawn
7.1.2 does, whichever cross-spawn is installed.

### Codex under `onHookError: "block"`: trust the changed entries again

Under `runtime.onHookError: "block"`, the generated `PreToolUse`,
`UserPromptSubmit`, `PermissionRequest` and `PreCompact` entries now carry
`onFailure: "block"`. From codex-cli 0.173.0, an entry's trust hash includes
`onFailure`, so these four entries change after the rebuild even though your
config did not. Until they are trusted again, Codex can skip them, and your
guards fail open. Earlier builds ignore the key and keep their trust.

1. After the rebuild or sync, start Codex in the project and accept its trust
   prompt for each changed entry.
2. Make a harmless call that one of your guards denies, and check that it is
   refused, by its effect. Do not rely on Codex printing
   `hook: PreToolUse Completed`: it prints that for a hook it skipped too.
3. Repeat for each event you guard: trust is per entry, so approving one says
   nothing about another.

See [installing artifacts](../installing-artifacts.md#codex-cli) for where Codex
records trust and what was measured.

### Under `onHookError: "block"`, a failed hook process blocks

The same `onFailure: "block"` makes Claude Code from 2.1.295 and Codex from
0.173.0 block when the hook process itself fails, on the four events above:
when Node cannot start it, the runtime file is missing, it crashes, it outlives
the native deadline, or its reply is malformed. Under 0.14.2 such a failure let
the call through. A broken installation now blocks every call its entry
receives, and on Codex under the recommended range the `PreToolUse` entry
receives every tool call, whatever your hooks match. Raise
`runtime.processAllowanceMs` on a host where Node starts slowly. A hook source
that throws while it loads is not a process failure: the shim reports it and
the call still goes through without your hooks
([fail closed when the hook process itself fails](../writing-hooks-safely.md#fail-closed-when-the-hook-process-itself-fails)).

## 4. Claude Code

### The target range starts at 2.1.139

A Claude target whose range reaches below 2.1.139, as the earlier recommended
range did by starting at 2.1, fails `check` and `build` with HN203, and no
setting accepts it. Claude Code before 2.1.139 drops the arguments of the
exec-form hook entries Hooknostic generates, so hooks built for those builds
never ran there, and a guard let everything through. Set the version to
`">=2.1.139 <3"` and upgrade Claude Code where the hooks run
([what to change](../getting-started.md#claude-code-before-21139)).

### Command rewrites are approximate

`tool.before.input.replace` drops from exact to approximate. Under the default
minimum:

- A hook that declares `input.replace` `required`, as a hook that returns
  `updateShell` declares it, fails the build with HN201.
- A hook that declares it `optional` builds with an HN102 line, and its rewrite
  stops applying: `has("input.replace")` is `false`, and a rewrite returned
  anyway is refused with HN401. **The original command runs**, where 0.14.2
  rewrote it. Under `onHookError: "block"` the call is blocked instead.

To keep rewriting, set `compatibility: { minimum: "approximate" }` on the Claude
target. Know what approximate means here. In auto mode Claude Code can refuse a
rewritten call: the call does not run, and Claude asks the model to issue it
again with the hook's input (captured on 2.1.337). By Claude Code's hooks
reference, a rewrite of the reissued call is dropped, so it runs as the model
reissues it; no capture has shown a reissue. A `Bash`-only hook's rewrite of a
Monitor command is ignored. So a rewrite cannot be relied on to make a command
safe: block what must not run.

`tool.after.output.replace` is new on Claude Code and also approximate, so it
needs the same setting.

### PermissionRequest loses `context.add` and its tool call id

- `permission.request.context.add` is no longer offered. A hook that declares
  it `required` fails the build, and no setting keeps it. Remove the
  declaration and the `addContext` the hook returns there, or move the context
  to `tool.before`. Returned anyway, it is refused with HN401, which under
  `onHookError: "block"` denies the request.
- `correlation.toolCallId` on `permission.request` is no longer rated, and the
  captured requests carry none. A hook that lists it in `fields` fails with
  HN108. Stop reading it, or, if the hook handles its absence, accept it with
  `compatibility.accept: ["claude:permission.request.correlation.toolCallId"]`.

### Monitor commands reach shell guards

The `Monitor` tool's commands are now `kind: "shell"` calls, without a shell
dialect, and the generated matcher is `Bash|Monitor|PowerShell`. A guard that
parses commands and refuses an unknown dialect now refuses Monitor commands; a
Monitor WebSocket watch is `kind: "other"`. A rewrite that turns a command into
a watch, or a watch into a command, is refused with HN401.

A hook that selects `nativeName: "Bash"` alone does not meet Monitor commands
before Claude Code 2.1.314, and from 2.1.314 its rewrite of them is ignored. On
`tool.before` and `permission.request`, if such a hook can block (it declares
`block` or `requestApproval`, or the target uses `onHookError: "block"`), and
another hook on the same event selects `kind: "shell"`, `Monitor` or every tool,
the build now fails with HN301 and names it, because its deny would silently
stop applying. Select `kind: "shell"` in it, or add `Monitor` to its
`nativeName` list
([select shell tools by kind](../writing-hooks-safely.md#select-shell-tools-by-kind-not-by-name)).

### New warnings

- **HN111**: a Claude package whose `session.end` hooks hold more than 1,500 ms
  of budget between them. Each hook counts its `timeoutMs`, or
  `runtime.timeoutMs` (5 seconds by default) when it declares none, so most such
  packages warn. Claude Code cancels plugin `SessionEnd` hooks after its own
  default budget. Lower the hooks' `timeoutMs` so they total 1,500 ms or less,
  or deliver the project way
  ([budget for what the hook waits on](../writing-hooks-safely.md#budget-for-what-the-hook-waits-on)).
- **HN106 `claude:mcp-environment-name-case`**, under package delivery: a stdio
  MCP server declares an `env` key that is not all uppercase. Claude Code
  applies a package server's `env` itself, and where its own environment held
  the same name in another case, the server received Claude's value. It is a
  warning by default and fails the build under `components.onDeviation:
  "error"`. Rename the key in uppercase, or accept it with
  `components.accept: ["claude:mcp-environment-name-case"]`.
- **HN101**: an optional capability that is available but not exact now prints
  an information line with the adapter's rationale.

## 5. Codex

- **A hook cannot ask the user to approve a tool call.**
  `tool.before.requestApproval` drops from exact to unsupported: Codex rejects
  the request and runs the call as if the hook had not answered, as it did
  under 0.14.2. A hook that declares it `required` now fails the build, and no
  setting keeps it. Replace the declaration with `block`, and return
  `block(...)` where a call must not run unreviewed. A `block(...)` from a hook
  that does not declare `block` is refused with HN401.
- **A rewrite must be a plain JSON object** with no unpaired surrogate in its
  strings. Anything else is refused with HN401, where 0.14.2 sent it and Codex
  dropped the reply or refused the call.
- **Codex gets only replies it accepts.** A tool-call deny, a prompt block, a
  stop prevention or a continuation block whose reason is empty or only
  whitespace now carries a default reason, since Codex drops such a reply. A
  permission denial keeps an empty message, which Codex accepts. Unpaired
  surrogates in reasons and context become U+FFFD.
- **Under `onHookError: "block"`, a failing compaction hook ends the turn.** A
  `context.compact.before` handler that throws or times out now answers
  `continue: false` at every minimum. Codex then skips the compaction and
  interrupts the whole turn, and `codex exec` exits 1. Fix a compaction hook
  that can throw, or expect that.
- New: blocking a compaction (approximate, with that consequence), observing
  `model.request.before` from 0.171.0 (approximate), and Stop notices
  (approximate).

## 6. GitHub Copilot CLI

- **Stop prevention is approximate.** `turn.stop.prevent` drops from exact to
  approximate on every Copilot build. Copilot also reports a subagent finishing
  as a stop, where it ignores `preventStop`, and its documented limit of eight
  consecutive blocks did not bound a subagent's stop hook in the captures. Set
  `compatibility: { minimum: "approximate" }` on the Copilot target, as above,
  and skip a stop whose `correlation.agentId` is set.
- **`apply_patch` edits reach file guards, without a file view.** Under some
  models Copilot edits through a freeform `apply_patch` tool whose input is the
  patch text. It is now `kind: "file.edit"` (and `rg` is `file.read`), but
  `tool.file` is undefined for it. A guard that refuses when `tool.file` is
  undefined, as the safety guide's example does, now refuses those edits; under
  0.14.2 it never saw them. Keep refusing, or read the paths with
  `parsePatchPaths` from `@hooknostic/sdk` and still refuse `undefined` or an
  empty list
  ([the guard](../writing-hooks-safely.md#reason-about-paths-with-a-base-a-root-and-a-resolved-comparison)).
- **A rewrite must keep the form of the input it replaces**: text where the
  input is text, as `apply_patch`'s patch is, and an object where it is an
  object, as `updateShell` already returns. Anything else is refused with HN401.
  Under 0.14.2 Copilot received it: most other forms failed the call without
  running either version, `null` failed the call on 1.0.101 and ran the
  original on 1.0.110 and 1.0.126, and a string holding the arguments' JSON text
  ran. Return the object itself instead of its JSON text.
- **Native prompt context from 1.0.111.** For a target whose range starts at
  1.0.111 or later, `addContext` on `prompt.before` now goes out as Copilot's
  `additionalContext` instead of a `modifiedPrompt`, which changes what the hook
  replies and what `hooknostic dispatch` prints. The recommended range is
  unchanged.
- New: `correlation.toolCallId` on tool events from 1.0.106, for a target whose
  range starts there (`">=1.0.106 <2"`).

## 7. pi

- **Stop prevention is approximate** on both lines (`>=0.84 <1` and `>=1 <2`),
  where it was emulated. pi has no channel for it: `preventStop` starts another
  run carrying the reason. On pi 1.x a prompt sent while the stop hooks run
  executes first, even if that run is then cancelled or fails, and in pi 0.84's
  print mode the continuation never reaches the model. Set
  `compatibility: { minimum: "approximate" }` on the pi target.
- **A run the shim saw cancelled or failed is not continued.** `preventStop`
  after a run that ended aborted or failed, or that the shim cannot tie to the
  stop, is refused with HN401, and a continuation found stale before it is
  posted is dropped. One already queued in pi cannot be withdrawn.

## 8. OpenCode

- **A rewrite that cannot be written in place is refused**, on both families. A
  `replaceInput` whose value is not an object, or a rewrite of an input that is
  not one, is HN401, where 0.14.2 ignored it or wrote part of it.
- **Under `onHookError: "block"`, a failing `permission.request` handler
  blocks**, though the block is approximate: 1.x rejects the ask through the
  server API, and 2.x writes a deny where the build admits the hook (minimum
  `"approximate"`, or `onBelowMinimum: "warn"`).
- **A replaced output reaches only the result `tool.after` carries.** On 2.x, a
  shell call or subagent moved to the background completes `tool.after` with a
  launch notice, and its later result arrives as a message no hook sees, so a
  redacting `replaceOutput` cannot reach it
  ([details](../writing-hooks-safely.md#a-replaced-output-reaches-only-the-result-the-hook-sees)).
- New on 2.x, outside the recommended range: requesting approval from 2.0.29 and
  prompt context from 2.2.0, both approximate. New on both families:
  `components.mcpOverrides.<target>.servers.<name>.oauth: false` turns OAuth
  auto-detection off for a remote MCP server.

## 9. Every target

- **An accepted replacement is frozen.** Dispatch reads a `replaceInput` or
  `updateShell` input once, into a frozen copy that later hooks see as
  `event.tool.input`; `replaceOutput` works the same way. A hook that wants to
  change an earlier hook's replacement copies it and returns a new effect.
  Writing into it throws in an ES module, and `onHookError` decides
  ([change a tool call by returning an effect](../writing-hooks-safely.md#change-a-tool-call-by-returning-an-effect)).
- **Stricter JSON values.** An effect's payload, and the SDK's `isJsonValue` and
  `findNonJsonPath`, now refuse array subclasses, arrays from another realm, and
  a `Date`, `Map` or typed array behind a plain prototype. Such a payload is
  HN401.
- **MCP `env` keys.** A stdio server's `env` key spelled `PLUGIN_ROOT` or
  `PLUGIN_DATA` in any ASCII case (`plugin_root`, `Plugin_Data`) now fails the
  build with HN503 under the default `components.onInvalid: "error"`; 0.14.2
  refused the uppercase spelling only. Rename the key. On Windows, the generated
  launcher now makes a declared key replace the host's variable in every
  spelling, so a declared `path` replaces the whole `PATH`, where 0.14.2 kept
  the host's `Path`. Under Claude Code package delivery Claude applies the
  `env` before the launcher sees it (HN106, section 4). A new warning, HN105,
  names a declared key that Node would merge with another although Windows
  keeps them apart, such as one with a dotless `ı`.
- **`onHookError: "block"` reaches below the minimum.** A handler that throws or
  times out now blocks wherever the target can block the event, including a
  block rated below your minimum; before, such a failure was let through. That
  changes the Codex compaction (section 5) and the OpenCode permission request
  (section 8). An effect dispatch refuses still blocks only where the hook
  itself could block.
- **A handler that settles on the abort has timed out.** A handler whose promise
  resolved when its signal aborted used to count as finished in time, and its
  result applied. Its result is now dropped, `hooknostic timeout` is reported,
  and under `"block"` it blocks.
- **Clipping.** Context and notifications cut at their budget no longer split a
  surrogate pair, and an addition whose first character does not fit is dropped
  with HN103 rather than sent empty or broken.
- **Version ranges are read as the builds they hold.** A range that names no
  prerelease and holds no stable build now fails with HN203, and so does a
  prerelease of an adapter's first supported build, which 0.14.2 accepted on
  Codex, OpenCode 1.x and pi: target the stable build. A prerelease of a build
  where a later profile starts gets the earlier profile's ratings, since the
  later profile's evidence starts on the stable build. `hooknostic doctor`
  reports an installed prerelease as printed and a version it cannot read as
  `unknown-version`, and `inspect` shows, per profile, the rating a range's
  builds get (`byProfile[].ratedOnlyFor` in `--json`).
- **New fields.** `tool.cwd`, the directory a tool call runs in, and the model
  the harness reports, `model.id` and `model.provider`, are set only where every
  build the target's range holds is rated for them; the recommended Claude Code,
  pi and OpenCode 2.x ranges never get the model. A hook that lists one in
  `fields` fails with HN108 on a target that never produces it, until you accept
  it there.

## 10. Windows batch files and `runProcess`

On Windows, `runProcess` from `@hooknostic/sdk` runs a `.cmd` or `.bat` file
(npm and pnpm global CLIs, `npx`, `az`) through `cmd.exe`. Up to 0.14.2 it
quoted arguments with a copy of cross-spawn 7.0.x's algorithm, which miscounts
backslashes before a double quote and at the end of an argument. Say a hook
passed one argument holding text someone else controls, such as a file or
branch name, or a tool's input. That text could:

- add arguments of its own choosing (`x\\" --evil` arrived as `x\\` and
  `--evil`), so any option the program accepts;
- merge two arguments into one (after one ending in two backslashes), or drop a
  backslash (after three);
- run a command as the hook's user: under default Windows settings, `%`
  expansion could bypass the caret escaping, and no attacker-controlled
  environment variable was required;
- have an environment variable's value passed in its place;
- lose everything after a line feed; carriage returns were deleted.

This section first said the argument alone could not make `cmd.exe` run a
command; that was wrong (corrected 2026-12-17). In the tested cases, operators
such as `& | < > ^ ( )` stayed literal only when no expansion was involved.
Where the registry turns on delayed expansion, `!NAME!` could be expanded too.
macOS, Linux and `.exe` programs were not affected. **If a hook passes text it
does not control to a `.cmd` or `.bat` file on Windows, upgrade to 0.15.0 and
rebuild.** A launcher built by 0.14.2 quoted a batch file's arguments with
cross-spawn 7.0.x's flawed algorithm when the build resolved 7.0.x, with the
same effects, running a command included. When it
resolved 7.1.x, it used a single escape that a `%*` shim undoes, which could let
`cmd.exe` run argument text (section 3).

Arguments are now quoted as cross-spawn 7.1.2 quotes them. A shim that forwards
`%*` straight to its program hands each one over exactly as given, within
`cmd.exe`'s 8,191-character command line, where each `%` takes 8 characters on
the encoded line; a shim that parses its arguments
again can still change them. An argument containing a line break is now
refused: the call returns `ok: false` with `failure.kind` `"spawn"` and starts
nothing, where 0.14.2 removed carriage returns and discarded everything from a
line feed onward, including later arguments. This affects
only `.cmd` and `.bat` files on Windows. Pass multi-line text through the
`input` option when the program reads stdin, or in a temporary file. A shim in
a quoted or relative `PATH` entry is now found even when named without its
extension, which failed in 0.14.2. The generated MCP launcher now quotes a batch
file's arguments the same way itself, whichever cross-spawn the install
resolves; given a line break for a batch file, it reports that and exits 1.

A hook artifact bundles the SDK code it uses, and a generated launcher bundles
its own launch code and the cross-spawn installed where it was built, so an
existing build keeps the old quoting until it is rebuilt with 0.15.0 (sections
1 and 3).
