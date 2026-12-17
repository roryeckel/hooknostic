# Ratings that follow the captures, and a rebuild you cannot skip

0.15.0 rates each harness from new captures, and some capabilities fall below
the default `compatibility.minimum` (`emulated`): a hook that requires one now
fails the build, and one that declares it optional stops using it. Dispatch
also checks more of what a hook returns, and `onHookError: "block"` now asks
Claude Code and Codex to block when the hook process itself fails. New fields
report the directory a tool call runs in (`tool.cwd`) and the model the harness
reports (`model.id`, `model.provider`).

Every target needs rebuilding, and some projects need more. Start with the
list below; the steps are in
[upgrading to 0.15.0](upgrading/re-rated-capabilities.md).

## Upgrading from 0.14.x

- **Upgrade the SDK and the CLI together, fix what `check` reports, then
  rebuild every target, re-syncing a project integration.** The new CLI cannot
  build hooks against a 0.14.x SDK: the build fails with HN301,
  `No matching export ... for import "copyJsonValue"`. Run
  `npx hooknostic check` before you deploy anything, since some builds now
  fail and some hooks silently lose a capability (below). Every generated
  runtime changes, so a project synced with 0.14.x reports its files as
  modified until it is synced again, and an installed Claude Code plugin needs
  its version bumped before the build, then an update
  ([sections 1 to 3](upgrading/re-rated-capabilities.md#1-upgrade-the-sdk-and-the-cli-together)):

  ```sh
  npm install --save-dev @hooknostic/sdk@0.15.0 hooknostic@0.15.0
  ```

- **Codex 0.173.0 and later under `onHookError: "block"`: trust the hook
  entries again.** The rebuilt `PreToolUse`, `UserPromptSubmit`,
  `PermissionRequest` and `PreCompact` entries carry `onFailure: "block"`,
  which changes their trust hash. Until you approve them, Codex can skip them,
  and your guards fail open. Approve each, then check by effect that a call
  your guard denies is refused; Codex prints `Completed` for a hook it skipped
  ([steps](upgrading/re-rated-capabilities.md#codex-under-onhookerror-block-trust-the-changed-entries-again)).
- **Claude Code: an optional command rewrite stops applying.** Rewrites are
  now approximate: in auto mode Claude Code can refuse a rewritten call. At the
  default minimum a hook that declares `input.replace` optional sees
  `has("input.replace")` false, a rewrite it returns is refused with HN401, and
  under the default `onHookError: "continue"` **the original command runs**
  (under `"block"` the call is blocked). Set `compatibility: { minimum: "approximate" }` on the Claude target
  to keep rewriting, and block what must not run rather than rewrite it
  ([details](upgrading/re-rated-capabilities.md#command-rewrites-are-approximate)).
- **These ratings dropped.** Declared `required`, each fails the build; declared
  optional, each is unavailable at runtime.

  | Target | Capability | 0.14.2 | 0.15.0 | What keeps it |
  | --- | --- | --- | --- | --- |
  | Claude Code | `tool.before.input.replace` (also `updateShell`) | exact | approximate | `compatibility: { minimum: "approximate" }` on the target |
  | Claude Code | `permission.request.context.add` | exact | not offered | nothing: remove the declaration and the context the hook returns |
  | Codex | `tool.before.requestApproval` | exact | unsupported | nothing: declare `block` instead and return `block(...)` |
  | GitHub Copilot CLI | `turn.stop.prevent` | exact | approximate | `compatibility: { minimum: "approximate" }`, and skip a stop with `correlation.agentId` |
  | pi | `turn.stop.prevent` | emulated | approximate | `compatibility: { minimum: "approximate" }` on the target |

- **Security, Windows: `runProcess` and batch files** (corrected 2026-12-17:
  this bullet first described only a command run through an environment
  variable's value; one argument alone was enough). `runProcess` from
  `@hooknostic/sdk` quoted the arguments of a `.cmd` or `.bat` file (`npx`,
  `az`, npm and pnpm global CLIs) with cross-spawn 7.0.x's flawed algorithm.
  Under default Windows settings, `%` expansion could bypass its caret
  escaping and let one argument holding text someone else controls run a
  command as the hook's user. No attacker-controlled environment variable was
  required. Such an argument could also add arguments (`x\\" --evil` arrived
  as `x\\` and `--evil`), merge or truncate them, or have an environment
  variable's value passed in its place. The splitting is the defect behind
  cross-spawn's CVE-2026-137198, which on its own runs no command; the `%`
  protection in cross-spawn's fix for CVE-2026-137199, which 0.15.0 carries,
  closes the expansion. **If a hook passes text it does not control to a
  `.cmd` or `.bat` file on Windows, upgrade to 0.15.0 and rebuild**, since an
  artifact carries the SDK it was built with. 0.15.0 quotes as cross-spawn
  7.1.2 does, so a shim that forwards `%*` straight to its program receives
  each argument as given, within the limits below, and the generated MCP
  launcher quotes the same way. An argument holding a line break is now
  refused for a `.cmd` or `.bat` file: pass multi-line text through the
  `input` option or a temporary file
  ([section 10](upgrading/re-rated-capabilities.md#10-windows-batch-files-and-runprocess)).
- **Security, Windows: generated MCP launchers.** A launcher built by 0.14.2 or
  earlier replaces cross-spawn's quoting of a batch file's arguments with its
  own. With cross-spawn 7.1.x, which an unlocked install could resolve from
  2026-11-28, it escapes them once where a `%*` shim needs two levels. A double
  quote inside an argument can then expose `&` or `|` in that or a later
  argument and let `cmd.exe` run argument text as a command. With 7.0.6 it
  inherits cross-spawn's own flaws, and there too one argument alone could run
  a command (corrected 2026-12-17). A launcher built
  by 0.15.0 quotes as cross-spawn 7.1.2 does, whichever cross-spawn is
  installed: rebuild and redeploy every target with MCP servers.

## Other breaking changes

Each has its step in the [upgrading guide](upgrading/re-rated-capabilities.md).

- **Claude Code targets start at 2.1.139.** Below it the generated hooks never
  ran. A range reaching lower fails with HN203: set `">=2.1.139 <3"`.
- **Under `onHookError: "block"`, a failed hook process blocks** on Claude Code
  from 2.1.295 and Codex from 0.173.0, on the `PreToolUse`,
  `UserPromptSubmit`, `PermissionRequest` and `PreCompact` entries: a crash, a
  timeout, a missing runtime file or a malformed reply now blocks there where
  0.14.2 let it through.
- **Claude Code PermissionRequest** no longer offers `context.add`, and no
  longer rates `correlation.toolCallId` (HN108 if listed in `fields`).
- **Claude Code Monitor commands are `kind: "shell"`**, and the shell matcher
  is `Bash|Monitor|PowerShell`. On `tool.before` and `permission.request`, a
  `Bash`-only hook that can block, beside a hook that admits Monitor, fails the
  build with HN301.
- **An accepted replacement is frozen.** A later hook copies it and returns a
  new effect; writing into it throws, and `onHookError` decides.
- **Rewrites are checked before they are sent.** Codex takes a plain JSON
  object with no unpaired surrogate, Copilot the form of the input it replaces
  (patch text for `apply_patch`, an object elsewhere), and OpenCode an object.
  Anything else is HN401. Effect payloads, and the SDK's `isJsonValue` and
  `findNonJsonPath`, refuse array subclasses, cross-realm arrays and disguised
  `Date`, `Map` or typed arrays.
- **Copilot `apply_patch` is `file.edit`, without a file view**, so a file
  guard that refuses an undefined `tool.file` now refuses those edits.
- **pi does not continue a run it saw cancelled or failed**: `preventStop`
  after one, or after a run it cannot tie to the stop, is HN401.
- **MCP `env` keys** spelled `PLUGIN_ROOT` or `PLUGIN_DATA` in any case fail the
  build with HN503. On Windows the generated launcher makes a declared key
  replace the host's variable in every spelling, so a declared `path` replaces
  `PATH`; under Claude Code package delivery, Claude applies the `env` first.
- **`onHookError: "block"` reaches below the minimum.** A handler that throws or
  times out blocks wherever the target can block: a failing Codex compaction
  hook now ends the turn, and an OpenCode permission request is denied. A
  handler that settles on its abort now counts as timed out.
- **Version ranges are read as the builds they hold.** A range that names no
  prerelease and holds no stable build, and a prerelease of an adapter's first
  build, fail with HN203.
- **New warnings:** HN111 for a Claude package's `session.end` budgets over
  1,500 ms (the 5-second default included); HN106
  `claude:mcp-environment-name-case` for a Claude package's stdio `env` key not
  in uppercase; HN105 for an `env` key Windows launchers cannot deliver; and
  HN101 information lines for optional capabilities rated below exact.

## What is new

- **`tool.cwd` and the reported model** on the events and builds where
  captures show them
  ([ADR-0045](decisions/0045-tool-working-directory.md),
  [ADR-0049](decisions/0049-harness-reported-model.md)). Each is set only when
  every build in the target's range is rated for it.
- **Claude Code:** tool output replacement (approximate) and PreCompact context
  (exact).
- **Codex:** blocking a compaction (approximate; it ends the turn), observing
  model requests from 0.171.0, and Stop notices.
- **GitHub Copilot CLI:** tool events carry the model's tool call id from
  1.0.106, and prompt context uses Copilot's own channel from 1.0.111.
- **OpenCode:** `oauth: false` for a remote MCP server; on 2.x, approval
  requests from 2.0.29 and prompt context from 2.2.0, both approximate.
- **CLI:** `inspect` shows each profile's rating as a range gets it, a field's
  sources and `tool.cwd`; `doctor` names the OpenCode family of an installed
  build and reports a prerelease as printed; an invalid target range's HN203
  lists the adapter's own ranges.
- **Validated builds:** Claude Code 2.1.347, Codex 0.177.4, GitHub Copilot CLI
  1.0.126, OpenCode 1.19.6 and 2.5.1, and pi 1.10.0. Recommended ranges are
  unchanged apart from Claude Code's.

## Limits

- **Approximate means approximate.** Read a capability's rationale with
  `hooknostic inspect <target> --config hooknostic.config.ts` before relying on
  it. A `Bash`-only Claude hook does not see Monitor commands before 2.1.314,
  and Claude drops a hook's rewrite of a refused call that the model reissues;
  both come from Claude Code's own documentation, not from a capture.
- **Hooknostic never writes Codex trust.** Re-approving changed entries is
  yours to do, and only a check by effect shows that they run.
- **`onFailure: "block"` was not tried on Claude Code 2.1.139 to 2.1.237**, nor
  on Codex between 0.173.0 and 0.175.0.
- **A Copilot patch's paths** read with `parsePatchPaths` rest on the captured
  patches; whether Copilot parses every patch the same way is not captured.
- **On OpenCode 2.x, `replaceOutput` cannot reach a background call's later
  result**, which arrives as a message no hook sees.

- **What `runProcess` cannot carry through a batch file:** a shim that parses
  its arguments again (`%1`, `call`, or delayed expansion), and a command line
  over 8,191 characters, where `cmd.exe` exits 1. Each `%` takes 8 characters
  on the encoded command line, so 1,000 of them use 8,000. Past 32,767
  characters Windows cannot start `cmd.exe`, and the call returns a `spawn`
  failure.

Start with the [README](../README.md); the [release runbook](releases.md)
describes preparation, draft creation, and publication.
