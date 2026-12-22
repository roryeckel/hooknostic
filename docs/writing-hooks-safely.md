# Writing hooks safely

A hook source is not a program. It is bundled into an artifact that each harness runs
in its own way, and a few habits that are harmless in ordinary Node code break that
contract — usually silently, because hook dispatch is fail-open. Read this before you
ship a hook that other people will run.

## Keep stdout for the harness

Claude Code and Codex run your artifact as a command and read its **stdout as the
hook's reply**. Almost always that is a structured reply, a JSON object; anything else
written there stops it parsing, so the `block` or rewrite it carried cannot be relied
on. One reply is plain text by design: context for Claude Code's PreCompact, which it
adds to the compaction instructions, and which succeeds on exit 0
([capture](../.capture/claude-hook-outputs/README.md)). Stray output there would land
in those instructions.

The generated command shims claim stdout before your plugin's modules even load:
`process.stdout` and the global `console` are pointed at a stream that forwards to
stderr, so `console.log`, `process.stdout.write`, piping into stdout,
`process.stdout.end()`, `import { stdout } from "node:process"`, and a
`process.stdout` reference captured at module scope all land on stderr, and that output is flushed before the hook exits. The reply keeps the
real stdout. One case the guard cannot reach:

- **Child processes that inherit stdout.** A `spawn(..., { stdio: "inherit" })` writes
  straight to the harness's pipe. Capture a child's output (`stdio: "pipe"`) and decide
  what to do with it — or use `runProcess` (below), which never inherits.

For diagnostics, write to stderr (`console.error`) or use `notify(...)` where the
target supports it.

On OpenCode the hook runs inside the harness process rather than as a command, so the
stdout guard does not apply there. Where a handler's output goes is then up to
OpenCode. On OpenCode 2.x, plugins run in a server process, and on the builds measured
(2.0.17 and 2.2.7) their `console.error` output is shown only by
`opencode run --standalone --print-logs`. Without `--print-logs` it reached neither
stream nor OpenCode's log file. The TUI and `run` through the background service (without
`--standalone`) have not been measured
([capture](../.capture/opencode-v2-plugin-stderr/README.md)).

## See why a hook did nothing: `HOOKNOSTIC_DEBUG`

A native command hook exits `0` and prints nothing when it receives a payload it cannot
decode — an event outside the portable vocabulary, or malformed input — because a hook
must never break the user's session. Set `HOOKNOSTIC_DEBUG=1` in the harness's
environment to see what happened instead:

```text
hooknostic debug: PreToolUse -> tool.before (shell Bash)
hooknostic debug: effects [no-force-push:block], terminated by no-force-push, 0 errors
```

```text
hooknostic debug: ignored payload: unmapped native event "Notification"
```

On GitHub Copilot CLI, a `turn.stop` hook that declares `lastMessage` makes the
hook process read the session's event log, which Copilot writes a moment behind
the hook. The trace says how that read went, and only when the file was looked
at:

```text
hooknostic debug: stop transcript held this stop on look 5, after 82 ms
hooknostic debug: stop transcript did not hold this stop in 51 looks over 1001 ms: no lastMessage
```

The second line is a stop whose `lastMessage` is absent because the file never
showed it within the wait. The wait is budgeted: such a hook's `agentStop`
deadline is one second longer than its budget and the process allowance.

The trace goes to stderr. Handler errors and timeouts are reported there with a
`hooknostic` prefix whether or not debugging is on. The in-process targets (OpenCode
and Pi) report them on `console.error`, so the harness decides whether you see them.
On OpenCode 2.x that means `opencode run --standalone --print-logs` on the builds
measured, as described above.

A line that starts `hooknostic internal [<native hook>]:` is different. It names an
error outside any handler. Usually the shim could not run your hooks, so it let the call
through as if no hook had run. It repeats on every event the error reaches, and
`HOOKNOSTIC_DEBUG` adds the stack on the lines after it. Every shim writes it on the
channel it uses for handler errors: stderr from a command hook, `console.error`
in-process. So the same visibility applies: on OpenCode 2.x, only under
`--standalone --print-logs` on the builds measured.

Check the message first. On the command harnesses, the line also appears when your own
hook source fails to load, because it or a module it imports throws at its top level (see
[Keep imported modules free of side effects](#keep-imported-modules-free-of-side-effects)).
It also appears when code outside a handler fails later: a rejection nothing handles, an
exception thrown from a timer or callback, or a call to `process.exit`, which reads
`the hook source called process.exit(<code>)`. The shim reports each of these once and
carries on, so your hooks still decide the call. If the hooks have already decided, that
decision and its exit code stand. In each case the message is your code's error, and the
stack under `HOOKNOSTIC_DEBUG` points into it. Fix that, and the line goes away. Otherwise
it is a defect in Hooknostic itself, such as a rewrite the host would not accept: please
report it.

`hooknostic dispatch` runs your source under the same guard, so these reports appear in
your tests, labelled with the event, before you ship (see
[Testing your hooks](testing-your-hooks.md#when-the-hook-source-fails-outside-a-handler)).
A config or hook source whose top-level `await` or thenable default export never settles
is a load failure there, and dispatch exits 2.

`check`, `build`, `sync`, `verify` and `doctor` load your config and hook source in their
own process too, under the same guard; `recover` and `inspect --config` load only the
config. A failure while either one loads, whether a top-level throw, a `process.exit`, a
rejection or a timer that throws, or a top-level `await` that never settles, is reported
as **HN501** (`failed to load config <path>: ...` or `failed to load entry <path>: ...`),
and the command exits 2. `sync`, `verify` and `recover` print a config that fails to
load as that diagnostic, with its code and remediation, on stdout, and its message
alone on stderr; their `--json` lists the message under `errors` and the diagnostic
under `diagnostics`. `doctor` prints the diagnostic on stderr, and its `--json` lists
the message under `configurationErrors` and the diagnostic under `diagnostics`; it
does the same for a hook source when the config has no `project`. One that
comes after it loaded is a `hooknostic internal` line, and the command still exits 2,
though `build` or `sync` may already have written its output. A timer or socket your
source leaves open no longer keeps the command running once it is done. This is the
`hooknostic` command only: the exported `runCli`, called from your own program, runs
them in your process unguarded.

## Keep imported modules free of side effects

Your hook source and everything it imports are bundled into one artifact, and every
module's top-level code runs each time the artifact loads — on every dispatch for the
command harnesses. A top-level throw in any of them means the hooks never load.
The shim reports the error as a
[`hooknostic internal` line](#see-why-a-hook-did-nothing-hooknostic_debug), on every
dispatch. A native command lets the call through; a
[standard command](#load-a-portable-guards-policy-inside-run) reports a failed
invocation to the client. The classic trap is the ESM main-module guard around a CLI:

```ts
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
```

After bundling, both sides name the artifact, so the guard is always true and the CLI
runs on every dispatch. The dispatcher has read the event payload by then, so the CLI
finds stdin already consumed, and whatever else it does happens inside your hook. On
the native command harnesses the shim keeps that from deciding the call. If the CLI throws
synchronously as it loads, or calls `process.exit` before it finishes loading, the shim
reports an internal error and the call proceeds without your hooks. If its async
`main()` rejects or exits later, the shim reports that once and your hooks still run.
Its side effects happen all the same, on every dispatch, so `hooknostic build` warns
about this pattern as **HN502**. Put command-line entry points in modules your hooks do
not import.

The same holds for your own hooks: `process.exit` inside a handler does not end the
process. It fails that handler with `the hook source called process.exit(<code>)`, and
`runtime.onHookError` decides what follows, so a `process.exit(2)` no longer blocks on
Claude Code. To block, return `block(...)`; to fail closed when a handler throws, set
`onHookError: "block"`. Both are portable, but they do not reach equally far. A
returned `block(...)` applies only where your hook can see the block in
`ctx.capabilities`. A block rated below your `compatibility.minimum` is hidden there,
unless the hook declares it `required` and the build admits it anyway
(`onBelowMinimum: "warn"`). `onHookError: "block"` blocks wherever the target can block the event at all,
below the minimum too. On Codex that includes a compaction, and blocking it ends the
user's turn ([below](#fail-closed-when-the-hook-process-itself-fails)).

The command shims cannot catch everything. They target accidental failures in your
hook source; code that deliberately rearranges Node's process listeners can defeat
them, because your hook source runs as trusted code and Hooknostic is not a sandbox.
These still end the hook on their own terms:

- `process.kill(process.pid)`, `process.abort()` and `process.reallyExit`.
- An `exit` listener added late: by a `beforeExit` listener, or after the shim
  finishes when its forced exit ends a hook that leaked a handle. It can change the
  exit code.
- An `exit` listener that throws while the hook is leaving from inside your own
  `uncaughtException` listener: Node exits 7.
- A listener of your own on `uncaughtException` or `uncaughtExceptionMonitor` that
  throws, or that exits ahead of the shim's: Node exits 7.
- `process.setUncaughtExceptionCaptureCallback(...)`: an uncaught exception is
  swallowed, with no report.
- `process.removeAllListeners("uncaughtException")`, or `process.removeAllListeners()`
  with no argument: an uncaught exception then crashes the hook with no reply and no
  report.
- `process.removeAllListeners("unhandledRejection")` under
  `--unhandled-rejections=warn` or `warn-with-error-code`: a rejection gets only Node's
  own warning.

The shims keep the exit code the hooks decided, but not necessarily the whole reply. An
exit that lands while the reply is still being written can cut it short: a Claude Code
block reason can be lost, or, where pipes are asynchronous, a JSON reply truncated. That
was already so before the shims guarded the process.

A report also starts mid-line if your code left a line on stdout or stderr without a
newline, so end what you write with one.

## `process.execPath` is not always Node

On Claude Code and Codex the artifact runs under Node, so `process.execPath` is Node.
On OpenCode the hook runs inside the opencode binary, so `process.execPath` is the
harness itself; spawning it with a script path runs the harness's own CLI instead of
your script. When a hook starts a Node subprocess, resolve Node explicitly — for
example, use `process.execPath` only when its basename is `node`/`node.exe`, and fall
back to `node` on `PATH` otherwise.

## Run subprocesses with `runProcess`

A hook that shells out — to `git`, a linter, a Python status script, `az` — has four
ways to fail quietly: a child inheriting stdout, a child that outlives the hook's
budget, a Windows `.cmd` shim that Node refuses to start, and an exception that
escapes into dispatch. `runProcess` from `@hooknostic/sdk` handles all four:

```ts
import { join } from "node:path";

import { addContext, hook, runProcess } from "@hooknostic/sdk";

hook("session.start", {
  id: "status",
  capabilities: { "context.add": "required" },
  timeoutMs: 5_000,
  async run(event, ctx) {
    if (!ctx.plugin) return;
    const status = await runProcess("python", [join(ctx.plugin.root, "scripts/status.py"), "--brief"], {
      cwd: event.session.cwd,
      signal: ctx.signal,
    });
    if (status.ok && status.stdout.trim()) return addContext(status.stdout.trim());
  },
});
```

- Output is always captured, and capped (`maxOutputBytes`, default 1 MiB).
- Passing `ctx.signal` kills the child's whole process tree when the hook's timeout
  elapses. The tree matters because a shim or a shell script leaves the real work in a
  grandchild, which killing the direct child would orphan. If the tree cannot be
  killed (for example, `taskkill` is denied access), the direct child is still
  terminated and the failure reports `treeKilled: false`.
- On Windows a bare command name is looked up on `PATH` with `PATHEXT`. A `.cmd` or
  `.bat` file runs through `cmd.exe`. Each argument is quoted so that a shim
  forwarding `%*` to its program, as npm, pnpm and `az` shims do, passes it on
  exactly as given. That holds for spaces, double quotes, backslashes, empty
  strings, `cmd.exe` metacharacters, `%` and `!`, and non-ASCII text. `cmd.exe`
  cannot carry a line break, so an argument holding one is refused: the call
  returns a `spawn` failure and starts nothing. Only `.cmd` and `.bat` files on
  Windows are affected; an `.exe`, and any program on macOS or Linux, receives
  line breaks intact. Pass multi-line text through the `input` option when the
  program reads it from stdin, or write it to a temporary file and pass that
  file's path. A `.cmd` or `.bat` file whose own path holds `^` or `%` is refused
  the same way, since one that reads its path, as through `%~dp0`, would have
  `cmd.exe` change it; move or rename it. A shim that parses its arguments
  again can still change them, for example one that reads `%1` or `%~1`,
  forwards through `call`, or turns on delayed expansion. `cmd.exe` also refuses
  a command line over 8,191 characters, counting the shim's path and every
  quoted argument; each `%` takes 8 characters on that encoded line, so 1,000
  of them use 8,000. Then nothing starts, and the call ends with exit code 1 and
  `The command line is too long.` on stderr. Past Windows' own limit of 32,767
  characters `cmd.exe` cannot be started at all, and the call returns a `spawn`
  failure.
- It never throws. A missing program, a timeout or an abort comes back as a
  `failure`, and a non-zero exit as `ok: false` with its `exitCode`.

`ctx.plugin.root` is the package's root on every target (ADR-0020), and is present
only when the build projects a `components.root` package.

## Select shell tools by kind, not by name

`match: { kind: "shell" }` follows each adapter's classification, including shell
tools a harness adds later. A `nativeName` selection takes the names literally, and
a harness can run shell commands through a tool you did not name. On Claude Code,
the `Monitor` tool runs a shell command as a background watch. Whether a hook that
names `Bash` without `Monitor` meets those commands depends on the build:

- **Before 2.1.314 it does not meet them at all**, so neither its deny nor its
  rewrite applies. Claude Code's public
  [changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
  adds the Monitor tool in 2.1.98 (in more setups from 2.1.310) and lists under
  2.1.314 "Fixed hooks matching Bash not running on shell commands started by the
  Monitor tool". That is doc-derived, read on 2026-12-15; no capture covers those
  builds. Hooknostic supports Claude Code from 2.1.139, so the recommended target
  range includes them.
- **From 2.1.314 it meets them**, and by the same changelog entry such hooks "can
  block or ask, but not approve or rewrite those commands". The capture on 2.1.337
  shows how: the hook receives a Bash-named copy, its deny holds, and its rewrite is
  ignored ([capture](../.capture/claude-hook-surface/README.md)).

So a hook that must see Monitor commands selects `kind: "shell"`, or names `Monitor`
beside `Bash`. Either way the hook receives Monitor's own input, where a deny and a
rewrite both apply. That was captured on 2.1.337; no earlier build was driven with
Monitor. A handwritten native `Bash` matcher in your own Claude settings has the
same gaps.

A Bash-only selection also depends on its neighbours. Claude gets one native
matcher per event, covering every hook on it. If another hook on the same event
selects `kind: "shell"` or `Monitor`, or matches every tool, that matcher lets
Monitor's own input through, and an exact `Bash` selection no longer matches a
Monitor command at all. Its deny would silently stop applying. So a Claude build
that pairs a Bash-only hook able to block with such a hook fails with HN301 and
names the hook; select `kind: "shell"` in it, or add `Monitor` to its `nativeName`
list. A hook can block if it declares `block` (or `requestApproval` before a tool
runs), and under `runtime.onHookError: "block"` any hook can, because a failure
becomes a deny. Bash-only is judged as dispatch matches: a hook whose `match` also
requires a kind Bash's payload lacks, such as `kind: "file.read"` with
`nativeName: ["Bash", "Read"]`, never meets Bash and is not affected.

Monitor's kind follows its input: a `command` is a shell call, a `ws` WebSocket
watch is `other`. The hooks that run for a call are chosen by the kind it arrived
with, so a rewrite may change a command into another command, or a watch into
another watch, but not one into the other: a watch turned into a command would
skip every `kind: "shell"` guard. The Claude target refuses such a replacement
with HN401, handled by your `onHookError` policy.

Applying is not the same as running, though. In auto mode Claude Code can refuse
rewritten calls, including documented-exempt tools. On 2.1.337, a paid run with
`CLAUDE_CODE_DISABLE_FEATURE_FLAGS` set refused a Bash rewrite, and a paid run
with it unset ran the Bash rewrite and refused an MCP rewrite
([capture](../.capture/claude-auto-mode-rewrite/README.md)). A refused call
does not run, so a rewrite that makes a command safe fails closed there; what it
can cost is the call itself, which runs only if Claude issues the rewritten input
again for review.

## Decide what happens when a tool view is absent

`tool.shell` and `tool.file` are normalized from each harness's captured argument
shapes, and they are absent exactly when that normalization cannot be trusted: a tool
whose shape has never been captured, an input that does not match it, a patch that is
not valid patch grammar, or a search tool that targets no file. The raw `tool.input` is
always present, but reading one harness's key from it is how guards used to compile
everywhere and silently allow everything on the other harnesses.

So make the absent case a decision, not a default:

- **A guard fails closed.** If it cannot read the command or the paths, it refuses:

  ```ts
  const command = tool.shell?.command;
  if (command === undefined) return block(`Unrecognized ${tool.nativeName} input`);
  ```

- **Advice fails open.** A reminder or a rewrite that cannot read its input simply
  says nothing: `if (tool.shell?.command.startsWith("cd ")) …`.
- **Never default to `""`.** `tool.shell?.command ?? ""` looks harmless and makes
  every unreadable command pass every check.

Two limits no view removes. A file read or written *by a shell command* (`cat .env`) is
a shell call, not a file call, so `tool.file` never sees it — and on Codex every read
goes through the shell. A file guard that matters also needs a shell guard. And paths
are reported as the harness sent them, relative or absolute, never resolved.

## Reason about paths with a base, a root and a resolved comparison

A hook that confines what a tool touches works with three directories, and the event
names at most one of them ([Decision 0045](decisions/0045-tool-working-directory.md)):

- **A base**, needed only for a relative target. A fully qualified path names its file
  without one: on Windows that means a drive and a root (`C:\x`) or a UNC path, not every
  path Node's `isAbsolute` accepts (below). `tool.cwd` is the directory the call runs in, where the adapter has established it
  (`hooknostic inspect <target>` prints where it comes from). It is absent everywhere else,
  and absent means "not established": `session.cwd` is the directory the harness reports
  for the event, which on some harnesses is the hook host's directory, not the call's.
  On Codex, `tool.cwd` on a `Bash` event assumes that no `codex app-server` client
  registers a dynamic tool whose name flattens to `Bash`. Such a tool's events would carry
  the hook host's directory, and nothing in the event tells them apart.
- **A policy root**: the directory your hook confines targets to. That is your choice, from
  your hook's configuration or a directory you decide to trust. No harness states it, and
  no field promises it.
- **A resolved comparison.** Containment is not a string prefix. A target can leave the
  root through a symlink or a Windows junction, can differ only in case on a
  case-insensitive filesystem, and can change between your check and the call. Compare
  resolved, filesystem-aware paths, and accept that the race remains.

So a relative target without a base is a decision, like an absent view. A guard fails
closed. This example checks only that every relative target has a base; the containment
check itself, resolving each path and comparing it with your root, is left to you:

```ts
import { isAbsolute } from "node:path";

const windows = process.platform === "win32";

/** Names its file with no base: on Windows a drive and a root (C:\x), or a UNC server and share. */
function fullyQualified(path: string): boolean {
  return windows ? /^([A-Za-z]:[\\/]|[\\/]{2}(?![?.][\\/])[^\\/]+[\\/][^\\/]+)/.test(path) : isAbsolute(path);
}

hook("tool.before", {
  id: "stay-in-root",
  match: { kind: ["file.write", "file.edit"] },
  fields: ["tool.cwd"],
  capabilities: { "tool.before.block": "required" },
  run({ tool }) {
    const paths = tool.file?.paths;
    if (paths === undefined) return block(`Unrecognized ${tool.nativeName} input`);
    for (const path of paths) {
      if (fullyQualified(path)) continue; // needs no base
      // C:x is relative to drive C's own current directory, which no event reports.
      if (windows && /^[A-Za-z]:/.test(path)) return block(`No base for the drive-relative path ${path}`);
      if (tool.cwd === undefined) return block(`No base for the relative path ${path}`);
    }
    // Not shown: resolve each path (against tool.cwd when relative), realpath
    // it, and compare it with your root. Until then this guard confines nothing.
  },
});
```

`isAbsolute` alone gets these Windows forms wrong. It accepts `\x` and `/x`, which name a
file on the current drive, and a UNC name without a share, such as `\\x` or `\\server`,
which Node's `path.resolve` also puts on the base's drive: resolved against `D:\project`,
each resolves from the root of drive D, so they need a base like any relative path. And it rejects `C:x`,
which is relative to drive C's own current directory, not to `tool.cwd`: resolved against
`D:\project` it lands on drive C, wherever that drive's directory happens to be. The
example refuses `C:x` outright; resolving it against `tool.cwd` is right only when
`tool.cwd` is on that drive. It also leaves device paths (`\\?\…`, `\\.\…`) to the base
check, so without `tool.cwd` it refuses them. `process.platform` is the platform the hook
runs on, the host the harness runs the call on for every local call.

Declaring `fields: ["tool.cwd"]` fails the build with HN108 on each target that never
produces it, until you accept it there (`compatibility.accept`), so you learn where every
relative target will be refused. File access
through the shell is not covered by any of this (above), and Hooknostic is not a security
boundary: a guard like this narrows what an agent does by mistake; it does not sandbox it.

**A guard like this refuses Copilot's `apply_patch`.** Under some model ids (`gpt-5.4`
and `gpt-5.3-codex` on the Responses wire, in the 1.0.123 capture), Copilot edits files
through a freeform `apply_patch` tool, whose hook input is the patch text itself, a bare
string (PascalCase `Edit` carries the same string). Hooknostic classifies it as
`file.edit` and gives it no file view, so `tool.file` is undefined and the guard blocks
every such edit ([capture](../.capture/copilot/README.md#tool-payloads-tools)). In 0.14.2
the camelCase `apply_patch` classified as `other`, so a `file.edit` guard never ran on
those edits at all. Either keep refusing them, since sessions whose model gets Copilot's
`create` and `edit` tools have a view, or read the paths from the patch text, and still
refuse what you cannot read. In the guard above, with `run({ tool, harness })`:

```ts
import { parsePatchPaths } from "@hooknostic/sdk";

// Copilot's apply_patch input, PascalCase Edit's too, is the bare patch text (captured on 1.0.123).
const patch = harness.id === "copilot" && typeof tool.input === "string" ? tool.input : undefined;
const paths = tool.file?.paths ?? (patch === undefined ? undefined : parsePatchPaths(patch));
if (paths === undefined || paths.length === 0) return block(`Unrecognized ${tool.nativeName} input`);
```

`parsePatchPaths` extracts the files a patch's headers name, in the Codex patch grammar,
or returns `undefined` for an unrecognized envelope or file header. It reads headers only: it does not
validate hunks, and a patch that names no file gives `[]`, which this guard refuses too.
The captured Copilot patches (an add, an update, a move, a delete, two files, an absolute
path) used that grammar's file headers, but whether Copilot's own parser reads every text
the same way has not been captured, so a guard that parses the text relies on that.
Letting an unreadable input through brings back the gap the classification closed.

## Branch on the shell dialect, and decide what unknown means

A shell tool's name does not identify its grammar. `nativeName` is harness
vocabulary: in the [interpreter captures](../.capture/shell-dialects/README.md),
Claude's `Bash` ran Git Bash on Windows, OpenCode's `bash` ran PowerShell, Git
Bash, cmd or tcsh depending on how the host was configured, and Codex's `Bash`
ran PowerShell or cmd under identical hook input.

`tool.shell.dialect` is the grammar family the command will be interpreted in,
where the adapter can establish it: `"posix"`, `"powershell"` or `"cmd"`. A
family, not an interpreter: `posix` is bash or zsh, and `powershell` is either
edition, so a hook cannot assume a PowerShell 7 operator such as `&&`.

| Target | `dialect` |
| --- | --- |
| Claude Code | `Bash` is `posix`, `PowerShell` is `powershell`. A `Monitor` command's view has none: no capture has established which shell runs it, so a parsing guard refuses it. A `Monitor` WebSocket watch runs no command and is not a shell call |
| OpenCode | Set once the harness has stated a shell this adapter maps: bash, zsh, powershell, pwsh or cmd. Absent before that, and for any other shell |
| Codex | Never set: the model picks the interpreter per call, and no hook input says which |
| Pi | `powershell` is `powershell`; `bash` stays unknown because `shellPath` can select different interpreter families without changing the hook input |

`hooknostic inspect <target>` prints the same answer for one target, with the
adapter's reason and its evidence.

**Absent means unknown, not POSIX.** Make that case a decision, as with an absent
view:

```ts
const shell = tool.shell;
if (shell === undefined) return block(`Unrecognized ${tool.nativeName} input`);
switch (shell.dialect) {
  case "posix":
    return guardPosix(shell.command);
  case "powershell":
    return guardPowerShell(shell.command);
  case "cmd":
  case undefined:
    // No parser for this grammar, or no way to know it: a guard refuses.
    return block("Cannot verify this command's shell grammar");
}
```

- **A guard that parses fails closed** on a dialect it has no parser for, and on
  an absent one. A guard that only searches the text for a substring does not
  depend on the grammar and need not branch at all.
- **A rewrite that quotes fails open**: skip it unless the dialect is one it
  writes correctly. `updateShell` places your command under the tool's native
  key and does not quote or translate it.
- **Never branch on `nativeName`** to pick a parser. It is the mistake the field
  exists to remove.

To test these branches, `hooknostic dispatch` takes the dialect the harness
would state: see [testing your hooks](testing-your-hooks.md).
([Decision 0029](decisions/0029-shell-dialect.md))

## Returning more than one effect

A hook returns one effect, or an ordered list of them — `[notify(message),
preventStop(reason)]` — which applies exactly as if consecutive hooks had returned
each. An effect that ends the dispatch (`block`, `requestApproval`, `preventStop`,
`blockContinuation`) must be last; a list with one earlier is rejected whole, with
HN401, before anything in it applies. `undefined` entries are skipped, so
`[shouldNotify ? notify(message) : undefined, preventStop(reason)]` works.
([Decision 0025](decisions/0025-effect-lists.md))

## Change a tool call by returning an effect

Hooks on one event run in declaration order, and an accepted replacement takes effect at
once. Dispatch reads `replaceInput`'s input, or the input `updateShell` lowers to, once,
when it accepts the effect, into a frozen copy. That copy is what later hooks see as
`event.tool.input` (with `tool.shell` and `tool.file` derived from it), what the target
checks, and what the harness receives. `replaceOutput` on `tool.after` works the same
way. A later hook that wants another change copies the input and returns a new effect:

```ts
hook("tool.before", {
  id: "npm-no-fund",
  match: { kind: "shell" },
  capabilities: { "input.replace": "optional" },
  run({ tool }, ctx) {
    const shell = tool.shell;
    if (!ctx.capabilities.has("input.replace") || shell === undefined) return;
    if (!shell.command.startsWith("npm install")) return;
    // tool.input may be an earlier hook's replacement, which is frozen:
    // copy it, change the copy, and return it.
    const input = tool.input as Record<string, unknown>;
    return replaceInput({ ...input, [shell.commandKey]: `${shell.command} --no-fund` });
  },
});
```

Writing into the frozen copy instead fails: in strict-mode code, which an ES module is,
the write throws and `runtime.onHookError` decides; in non-strict code it is silently
ignored ([Decision 0003](decisions/0003-one-dispatcher-composition.md)).

An input no hook has replaced is not frozen, and editing it in place without returning
an effect changes nothing the harness runs: a command hook's harness receives only the
effects in the reply, and OpenCode and Pi hand hooks a copy of the live arguments. Later
hooks see the edited object, though. They read it as `event.tool.input`, while
`tool.shell` and `tool.file` still describe the input as it arrived, so a later guard can
check a command that will never run, or two views that disagree. Return `replaceInput` or
`updateShell` instead: dispatch then checks the change and derives the views again, so
each hook after it sees the latest accepted replacement, and the adapter sends the last
one. Whether the
harness then runs it is the target's `tool.before.input.replace` rating: Claude Code, for
one, can refuse a rewritten call in auto mode (above).

## A replaced output reaches only the result the hook sees

`replaceOutput` replaces the result `tool.after` carries, and nothing that arrives later.
On OpenCode 2.x, a shell call moved to the background (given the tool's background
argument, or, from 2.3.1, outliving its timeout) completes `tool.after` with a launch
notice, and so does a subagent running in the background. Any later result reaches the
session as a message that no tool hook sees, so a hook that redacts tool output cannot
redact it. A background child's final text was captured in such a message. The shell
commands captured printed nothing, so how a command's output appears there was not
observed, and on 2.0.17 `run --standalone` exited before a background command finished,
so no result arrived at all. `hooknostic inspect <target>` prints the
`tool.after.observe` and `tool.after.output.replace` ratings with their rationales.

## Who sent this prompt?

Suppose you type “Review the release”. Now suppose Copilot gives a helper
that exact task. In the [paired Copilot runs](../.capture/agent-plugins-copilot/README.md#can-a-guard-identify-a-delegated-prompt),
the portable `UserPromptSubmit` commands received identical input, down
to the session ID. A guard can block the helper while the parent continues.
It cannot tell that a person approved anything. A reminder that applies to
both requests is a good fit; a record of human consent is not.

A [checked package](tutorials/05-portable-hooks.md#check-a-specific-client)
reports this behavior. Don't suppress duplicate text: a real user may
submit it again. A native Copilot `prompt.before` hook can declare
`fields: ["correlation.agentId", "correlation.parentAgentId"]` to see
the IDs when supplied. Missing IDs don't prove the prompt came from a user.

### Copilot can pass continuation instructions to a native prompt guard

Suppose a native `turn.stop` hook returns `preventStop("Review the release")`.
In Copilot's `-p` mode, [even that plugin's own `prompt.before` hook](../.capture/agent-plugins-copilot/README.md#can-a-plugins-own-prompt-guard-block-preventstop)
can receive those words and block the follow-up. This happens with just
one native plugin installed. `continuationActive` is a field on `turn.stop`;
the prompt guard doesn't get it.

Adding a portable session reminder [preserves this behavior](../.capture/agent-plugins-copilot/README.md#native-prompt-and-stop-in-one-named-build).
For example, if the guard blocks “Release now”, it also blocks
`preventStop("Release now")`. Choose a follow-up instruction the guard
can allow, such as “Review the release notes”.

On Copilot CLI 1.0.128 and 1.0.129 in `-p` mode, a native `prompt.before`
hook received [another plugin's `Stop` reason](../.capture/agent-plugins-copilot/README.md#can-a-siblings-stop-reach-a-native-guard)
even when its own package excluded `Stop`. Calling `block` prevented
the follow-up. The same text submitted by the user looked identical
apart from the timestamp. Don't skip a guard based on matching text.
The [standard export](design.md#131-standalone-agent-plugins-11-export)
avoided that extra call on a `Stop` continuation. It still ran for
delegated tasks.

## A stop hook that prevents must know when to stop

`preventStop` keeps the agent working, and when that turn ends the stop hook runs
again. If the hook prevents every time, the session never ends.

- On Claude Code, Codex, Copilot CLI and Agent Plugins 1.1, declare
  `fields: ["continuationActive"]` on `turn.stop`. To ask only on the
  initial response, check `event.continuationActive === false`.
  `true` means a hook already requested this work, possibly in another
  plugin. An absent flag means unknown. Copilot's child `turn.stop` omits
  it because the client can report `false` even after a continuation.
  See the [review hook](design.md#continuing-after-a-response).
- OpenCode has no such flag and no cap on consecutive prevents.

Give every preventing stop hook its own terminating condition. For example, stop preventing after a
fixed number of attempts, or once the thing it was waiting for has changed, and keep
that state somewhere that survives between dispatches (a file, since a command hook is
a fresh process each time).

## Budget for what the hook waits on

Each hook runs under a timeout (`timeoutMs`, or the global runtime policy). A handler
that outlives it is abandoned and reported on stderr, and dispatch carries on — so a
guard that times out does not block. Size the budget for the slowest thing the hook
actually waits on, and keep string-scanning guards fast.

That budget covers the handler, not the harness starting the hook process. The
generated native deadline adds `runtime.processAllowanceMs` (5 seconds by default) for
process start, stdin, decode and stdout flush, so a harness never kills a hook that was
merely slow to start; raise it on a host where starting Node is slow
([ADR-0039](decisions/0039-process-allowance.md)). A hook that declares a small
`timeoutMs` still gets that same allowance on top, and a harness that caps an event's
timeout takes the smaller of the two.

One cap is not yours to raise from a package. Claude Code's `SessionEnd` hooks
share a default budget of 1.5 seconds. A hook's `timeout` in a settings file raises
that budget for the session, up to 60 seconds; a plugin's own `timeout` does not.
So a `session.end` hook delivered as a Claude package (`delivery: "package"`) runs
under the default budget whatever its `timeoutMs`. In the captures, such a hook
doing 3 seconds of work was cancelled with its last heartbeat 2.3 to 2.6 seconds
after its process started (when the budget starts counting is not established, so
that is no measured 1.5-second cutoff), and Claude Code reported
`SessionEnd hook [...] failed: Hook cancelled`.
A hook that records the event and returns finishes far inside it: tens of
milliseconds after its process starts
([capture](../.capture/claude-hook-outputs/README.md)).

The build tells you before Claude Code does. A Claude package target whose
`session.end` hooks have more than 1,500 ms of budget between them warns HN111,
once per target: each hook counts its `timeoutMs`, or `runtime.timeoutMs` (5
seconds by default) when it declares none, and the hooks share the budget, so
their budgets are added. The warning names the hooks, their budgets and the
`timeout` the package declares, and three ways out:

- do less work at session end, and lower `timeoutMs` so the hooks' budgets total
  1,500 ms or less, which silences the warning;
- deliver the project way, whose settings-file hook carries the generated
  timeout;
- have users set `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` (milliseconds).

It stays a warning, under every setting. The build report
(`hooknostic-build.json`) records it; the generated target artifacts are
byte-identical to a build without it, and the build still exits successfully.
Project delivery and other harnesses never raise it. A silent build is no
promise that the work fits: the capture saw 1 second of work finish and 3
seconds cut, and nothing in between was measured.

## Load a portable guard's policy inside `run`

Suppose a missing policy file should stop a release request. Set
`runtime: { onHookError: "block" }` in the build config and read the file
**inside the handler**. For example, store `release-policy.txt` in the
installation's persistent `PLUGIN_DATA` directory:

```ts
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { block, hook } from "@hooknostic/sdk";

hook("prompt.before", {
  id: "release-policy",
  capabilities: { block: "required" },
  async run({ prompt }) {
    if (prompt !== "Release now") return;
    const data = process.env.PLUGIN_DATA;
    if (!data) return block("Cannot locate the release policy.");
    const policy = await readFile(join(data, "release-policy.txt"), "utf8");
    if (policy.trim() !== "open") return block("Releases are on hold.");
  },
});
```

If the read fails or the handler times out, the generated Agent Plugins
1.1 command returns `deny` and exits 0. The reason includes the handler's
error message. Only `UserPromptSubmit` and `PreToolUse` can deny. The
setting covers generated handlers, including observers, and does not
configure independent commands in `hooks.json`.

Move the read to module scope and a failure can prevent the build itself.
If it first fails on the recipient's machine, the command exits 1 with no
decision. The client may let the request through. In the
[Copilot controls](../.capture/agent-plugins-copilot/README.md#what-does-onhookerror-cover-in-a-generated-command)
both the prompt and the file read went through after a module failed to load.
Even `agent compatibility: checked` cannot promise a denial if Node never
starts or the client ends the process before it replies.

The command also fails before loading the plugin if the request contains
a [repeated JSON key](decisions/0065-agent-plugins-repeated-input-keys.md).
For example, a tool input with two `release` fields produces a diagnostic
on stderr, exit 1 and no decision. The guard never sees a release id.

Declare `release-policy` unconditionally. For example, if you include it
only when `PLUGIN_DATA` exists, the build may never register it. If a
registered command loads a different list of hooks for its event, it
reports the mismatch on stderr and exits 1 before any of them run. The
same applies to changes in order, matchers, capabilities, fields or
timeouts. Keep the declaration fixed and decide what to do in `run`.

## Fail closed when the hook process itself fails

`runtime.onHookError: "block"` turns a handler that throws or times out into a block
wherever the target can block that event, including a block rated below your
`compatibility.minimum` that the hook itself could not return
([above](#keep-imported-modules-free-of-side-effects)). Three are rated approximate:

- Codex PreCompact: the dispatcher answers `continue: false`, which ends the whole
  turn (below).
- OpenCode 1.x `permission.request`: the ask is rejected through the server API, and
  the turn halts as for any rejected ask. Without a client, or when the reply fails,
  the ask stays with the user.
- OpenCode 2.x `permission.request`, where your build admits the hook: the evaluation
  becomes a deny, and the call fails as a tool error.

A hook source that throws while it loads is not a failing handler. On the
native command harnesses the call goes through without your hooks, under
`"block"` too, and the shim exits 0, so the harness sees no failure to block on
([above](#keep-imported-modules-free-of-side-effects)).

The dispatcher can only block while its process runs. When the process itself fails,
only the harness sees it. That happens
when Node cannot start it, the bundle cannot load, the harness kills it at the native
deadline, it crashes, or its structured reply on stdout is malformed: Claude Code
reports output that "looks like a JSON object but is not valid JSON". Plain
PreCompact instructions are not a structured reply, and succeed on exit 0 (above).
The Claude adapter prefixes any that would start with `{` or `[`, so they never
look like one. With the switch below on, Claude Code 2.1.337 still reported them
as completed successfully, put them in the compaction request and compacted,
while a PreCompact process exiting 1 under the same entry blocked the compaction
([capture](../.capture/claude-hook-outputs/README.md)).

Claude Code 2.1.295 and later, and Codex 0.173.0 and later, let a hook entry say what
happens then. Under `onHookError: "block"` the generated entries ask them to block, on
the same events where a failing handler blocks:

- PreToolUse blocks the call.
- UserPromptSubmit blocks the prompt.
- PermissionRequest denies the request.
- PreCompact blocks the compaction.

On Codex, PreCompact behaves the same whichever of the two failed. A handler that
throws or times out makes the dispatcher answer `continue: false`, at every
`compatibility.minimum`. A PreCompact hook process that exits 1 or outlives its
timeout fails natively, and the `onFailure` entry turns that into the same block.
Either way Codex does not just skip the compaction: it interrupts the whole turn. No
compaction request is sent, no further model request follows, PostCompact and Stop do
not run, and `codex exec` exits 1. So under `"block"`, a compaction hook that throws
ends the user's turn. On an auto-compaction, a `continue: false` reply did that on
codex-cli 0.148.0, 0.164.0, 0.165.0, 0.170.0, 0.171.0 and 0.175.0, and a failing
process under `onFailure: "block"` did it on 0.173.0 and 0.175.0. On those two builds,
the same failing process with no `onFailure`, or with `"continue"`, let the compaction
run, as did a hook that succeeded under `"block"`
([capture](../.capture/codex-model-request/README.md)). A manual `/compact` was not
driven, and neither was the native switch on the builds between 0.173.0 and 0.175.0.

The model is told why, in the harness's own words: Claude Code says
`failed; blocking because onFailure is "block"`, and Codex says
`This hook is configured to block continuation on failure`. The earlier builds that
were tried ignore the request and keep failing open: Claude Code 2.1.238 and 2.1.294,
and Codex 0.148.0 and 0.172.0. Claude Code 2.1.139 through 2.1.237 was not tried. The
default, `onHookError: "continue"`, emits nothing
([capture](../.capture/hook-on-failure/README.md),
[ADR-0039](decisions/0039-process-allowance.md)).

What that changes once you choose `"block"`:

- **On Codex, re-approve the changed entries first.** From codex-cli 0.173.0 an
  entry's trust hash includes its `onFailure` (by upstream source: the test
  `failure_policy_is_preserved_in_discovery_and_trust_hashes` in codex-rs
  `hooks/src/engine/discovery.rs`). The PreToolUse, UserPromptSubmit,
  PermissionRequest and PreCompact entries therefore need trust again when you switch to or from
  `"block"`, and also when a project that already uses `"block"` is rebuilt or synced
  by a release that emits `onFailure`, with no change to your config. Until they are
  trusted again Codex can skip them, so the guards fail open, the opposite of what you
  asked for. Approve each one, then make a harmless call one of your guards denies and
  check by its effect that it is refused
  ([installing artifacts](installing-artifacts.md#codex-cli)).
- **A broken installation blocks every call its native entry receives.** What breaks
  depends on the route:
  - Claude Code, from plugin `hooks.json` or project settings, runs the runtime file
    directly. A missing Node or runtime file blocks; an edited runtime is not
    detected and runs as edited.
  - Codex entries written by `hooknostic sync` start through a bootstrap that refuses
    an owned file that is missing or edited, so an edited runtime blocks too, until
    `hooknostic sync` restores it. Other Codex entries run the runtime file directly,
    as on Claude Code.

  The native entry, not your hook's `match`, decides which calls reach the process. On
  Claude Code a tool event's entry is narrowed to the tools your hooks match. On Codex
  the PreToolUse entry is narrowed only on project delivery for a target range that
  starts at 0.153.0 or later; the recommended range starts lower, so there every tool
  call reaches it, and a broken dispatcher whose only hook guards shell calls blocks
  every tool call. The generated `hooks.json` shows each entry's `matcher`.
- **A slow start blocks.** A process still starting when the native deadline passes
  blocks the call instead of letting it through. On a slow or busy host, raise
  `processAllowanceMs` rather than live with the blocks.
- **What the shims cannot catch blocks these events too.** That covers the process
  endings listed under "Keep imported modules free of side effects", such as
  `process.abort()` or a reply cut short. It also covers a child process writing to the
  inherited stdout ("Keep stdout for the harness").
- **Other events stay fail-open.** A Stop, session or PostToolUse entry gets no switch.
  On Codex, a Stop hook that keeps failing under `"block"` keeps the turn going without
  end, and a SessionEnd handler that asks for it is dropped.
