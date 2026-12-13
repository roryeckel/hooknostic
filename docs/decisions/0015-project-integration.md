# ADR-0015: First-class repository-local integration

Status: accepted for implementation.

**Superseded in part by:** [ADR-0019](0019-agent-plugin-spec-deviations.md). A
Claude package remote declaration containing an environment reference is now
emitted and reported as the `claude:mcp-environment-expansion` deviation (HN106),
not omitted with HN205.

## Context

Artifact generation left each consumer responsible for native registrations,
loaders, timeout synchronization, and drift tests. These values already belong to
the compiler plan. Package projection also coupled portable component loading to
package identity, although local skill and MCP sources need no manifest.

## Decision

Separate source components from delivery. Targets declare `delivery: project` or
`delivery: package`; adapters own native formats. Named targets may share an
adapter, with at most one project target per adapter. Obsolete `mode` and
`agentPlugin` fields are not recognised; the unreleased API has one model. The
dedicated migration error they once raised has been withdrawn: no release ever
accepted those names, so there is nothing to migrate from, and the configuration
schema rejects them on its own.

The compiler's in-memory artifact plan feeds check, build, sync, and verify.
Adapters contribute generated files, structural edits, component capabilities,
and activation guidance. Core reconciles these against one configuration's
root-relative ownership manifest. Runtime filtering remains the default; native
registration budgets derive from the same hook IR as the generated dispatcher.

Dedicated generated files have whole-file ownership. JSON/JSONC native settings
have structural ownership, canonical content hashes, and array context hashes.
Equivalent unowned content is a conflict. Missing owned content can be repaired;
modified or ambiguous content requires resolution. Removing a target removes only
unchanged owned content. Shared documents remain in place.
When a configured skill source moves onto its native discovery destination,
reconciliation relinquishes prior whole-file ownership without rewriting or
deleting the source bytes, including the generated skill-directory attributes
marker when no copied skills still need it.

A project lock serializes synchronization. All replacement bytes are staged
before applying changes. A durable journal records preimages and expected hashes;
the ownership manifest is replaced last. Ordinary failures attempt rollback.
Interrupted or failed rollback requires recovery, which refuses unexpected edits.
This is recoverable multi-file reconciliation, with no atomic-visibility promise
to running harnesses. File data is flushed before rename; filesystem/power-loss
rename durability remains subject to platform guarantees.

Direct components reuse standards validation, inventory, and MCP launchers.
Native discovery is used where it already reads the source location; otherwise
owned copies retain skill-relative resources. Project component capability
profiles are independent from package projection and hook effects. Unverified
surfaces remain unsupported. Codex project MCP now uses format-aware TOML
ownership and a repository-locating stdio bootstrap, with Streamable HTTP native
projection; SSE is still declined. See `.capture/codex-project-mcp` for
configuration layering, trust, working-directory, and diagnostic boundaries.
Direct-source exclusions are evaluated relative to each configured skill root.
Per-target MCP overrides exist only for direct project sources: core validates
and applies them to clones before adapters generate launchers and configuration,
so the canonical Agent Plugins document remains unchanged. Argument and cwd
replacement is stdio-only; direct declarations and overrides may move cwd above
their source root only while remaining inside the project. A target
startup timeout becomes a per-server default, with adapters required to represent
every configured value or reject the build.

Codex hook registration uses the same repository-locating ownership boundary as
project MCP. The command finds the nearest integration from the session cwd,
validates configuration identity plus generated runtime hash and containment,
then imports the runtime with inherited standard streams and command-style argv.

Direct MCP sources and Agent Plugin packages retain distinct runtime contracts.
Generated project artifacts keep `${NAME}` references as text and resolve them
from the harness environment only when the project integration activates. An
missing OpenCode remote variable disables that declaration with a warning while
unaffected servers remain available. Packaged remote declarations remain literal
because the Agent Plugins standard prohibits environment expansion there. OpenCode performs its
native interpolation before project plugin hooks, so its generated direct-source
module resolves remote URL and header references itself. Project declarations
replace same-named inherited OpenCode servers unless that entry disables them
(the 2026-11-03 amendment below), and preserve unrelated entries.
Claude project MCP expands set references in both remote URLs and headers. No
lossless literal-preserving spelling across both fields was found in the live
probe, so a package-origin remote declaration containing such a reference is
omitted with HN205 rather than exposed to ambient environment values. Direct
Claude declarations continue to use the native runtime expansion.
Codex maps exact header
references to `env_http_headers` and bearer authorization to
`bearer_token_env_var`; references in URLs or mixed header values are rejected
because Codex has no equivalent native field.

## Amendment — 2026-09-22: default forms in direct sources

- **A direct source may write `${NAME:-default}`, and it resolves as Claude
  resolves it.** Hooknostic resolves a direct source's references itself in
  two places: the stdio launcher, on every harness, and OpenCode's remote
  module. Both understood only `${NAME}`. So a `${NAME:-default}` that Claude
  honors in a native declaration reached the server as literal text.
  - A capture on Claude 2.1.278 (`.capture/claude-project-mcp-environment`)
    established the rules: a defined variable wins even when it is empty, and
    only an undefined one takes the default.
  - Both places now implement those rules.
- **An unset `${NAME}` without a default still stops a stdio server.** Claude
  would pass the text on literally. The launcher keeps refusing, because a
  startup error that names the variable is better than a server that silently
  receives `${TOKEN}`. OpenCode's remote module still disables the server.
- **Codex forwards defaulted names too.** `env_vars` lists every name the
  launcher may expand, defaulted ones included, so a set value still wins. Codex
  0.154.0 starts the server when a listed name is absent from its environment
  (`.capture/project-integration`).
- **Codex remote declarations refuse the default form.** Codex's
  environment-backed header fields name a variable and have no fallback. A
  default form in a remote URL or header is now rejected, like the other
  references Codex cannot represent. It used to be sent on as literal text.

## Amendment — 2026-09-28: linked git worktrees

- **Project wiring a harness reads from the root checkout warns HN107.** Codex
  0.156.1 never loads a linked worktree's own `.codex/hooks.json`, trusted or
  nested, and runs the root checkout's instead (`.capture/codex-worktree-hooks`).
  So `sync` into a linked worktree wrote correct wiring that no session there
  would run, and nothing said so.
- **A warning, not an error.** The written file is still the right content, and
  it takes effect once it reaches the root checkout by merge or by a sync there.
  Refusing would block the normal branch workflow and protect nothing.
- **Detected in `runProject`, so `sync`, `sync --dry-run`, `verify`, and `doctor`
  all report it.** `doctor` is where it matters most: Codex prints hook lines
  for the root checkout's hooks, so a worktree session looks hooked.
- **Adapters declare the affected paths.** `rootCheckoutProjectPaths` on the
  adapter lists them. Core warns only when a target's integration writes one of
  them. Codex declares `.codex/hooks.json` alone. Its other `config.toml` keys
  stay per-worktree in source, and that is not captured. Claude Code and
  OpenCode declare nothing: their worktree behaviour is uncaptured, and absence
  means "not captured", not "read in place".
- **Detection mirrors the harness, not `git`.** Codex decides from files
  (codex-rs `resolve_root_git_project_for_trust`, rust-v0.140.0 through
  0.156.1). It never runs `git`, and it declines bare repositories and metadata
  that does not point back at the checkout. Core follows the same steps on
  ordinary paths, including which checks follow symlinks. Anything
  unverifiable reports no worktree, so the warning errs towards silence. One
  divergence remains, source-derived and unmirrored: Codex carries paths as
  URIs and cannot walk up from a drive-shaped POSIX path such as `/C:/repo`.
  Core would warn there, and Codex would not redirect. The message names the
  root checkout and the file Codex reads there.
  For a project root below the worktree top, that file sits at the same
  relative directory in the root checkout. This mapping is source-derived.

## Amendment — 2026-11-03: a host's disable is not overridden

- **A project or package declaration replaces a same-named inherited OpenCode
  server, except when that entry disables it.** A host that launches OpenCode
  with its own configuration layer (`OPENCODE_CONFIG_CONTENT`, or a config file)
  can switch a server off with `enabled: false`; the generated module wrote its
  declaration over that entry, so the server ran. The v2 MCP editor reports a
  same-named inherited entry as `{ disabled: true }` — for local and remote
  entries alike — so the module reads `editor.get(name)` and skips that name
  while registering the rest. Unrelated entries remain untouched.
  (`.capture/opencode-disabled-mcp`.)
- **This restores a native switch; it is not new vocabulary.** No environment
  variable and no Hooknostic diagnostic: OpenCode itself reports the server as
  disabled. Claude Code, Codex and Copilot never lost the equivalent, because
  their switch acts on the static file Hooknostic writes (ADR-0033).
- **Hooknostic's own disable still applies where it is the only switch.** A
  direct remote declaration whose required variable is unset is still emitted
  `enabled: false`, replacing an inherited enabled entry with a disabled one.
  Reading the inherited entry, then deciding, then writing is what lets both
  rules hold.
- **v1 reads the same rule from the config hook.** The v1 `config` hook receives
  a process-level host layer, in the config-side spelling `enabled: false`, and
  it wins over a same-named project `opencode.json` entry. The v1 module
  therefore skips a declaration whose inherited entry is `enabled: false`, in
  whatever `config.mcp` its hook receives. Whether another plugin's earlier
  `config` write is part of that document is not captured.
- **Effect, not shape.** The `opencode-v2` playback lane runs both cases with
  two projected stdio servers and each server's own startup witness: the
  host-disabled one never starts while the other server, the copied skill and
  the generated hook still work, and a same-named entry the host left enabled is
  still replaced. The `opencode-v1` lane proves the same for the config hook.
- **Pi is unchanged.** Its registration loses to a host file entry rather than
  overriding one, and no capture covers a disabled collision.

## Amendment — 2026-11-21: directory flushes after renames

- **This supersedes the last sentence of the durable-journal paragraph in the
  Decision above** ("File data is flushed before rename; filesystem/power-loss
  rename durability remains subject to platform guarantees"). Flushing file
  data is not enough: a rename is durable only once its directory's entries
  are, and the journal design never flushed one.
- **The durable order is now explicit.** Every destination is staged and
  content-flushed, then the journal is renamed into place. The journal's
  directory (`.hooknostic`) is flushed, then the project root: a first sync may
  have just created `.hooknostic`, and flushing it alone does not persist its
  entry in the root. Only then are destinations replaced or removed. After all
  of them, each touched destination directory — including every newly created
  ancestor — is flushed once, sorted for determinism. The journal is removed,
  and `.hooknostic` is flushed once more as the commit point.
- **A failure before the commit point attempts rollback only once the journal
  is installed.** If staging or the journal replacement fails before its
  rename, no destination file has changed (state and staging directories may
  exist) and no rollback runs. Once the journal rename has succeeded, a
  journal-directory flush failure leaves that rename unconfirmed, while a
  project-root flush failure can lose a newly created `.hooknostic` entry even
  though its own flush succeeded. Both abort before any destination is replaced
  or removed and attempt rollback from the in-process journal, which is visible
  to the process but not known to be crash-durable. A destination-directory
  flush failure aborts after the destinations are replaced or removed and
  attempts rollback. Rollback is attempted, not guaranteed: a recovery
  conflict, or any other failure to complete it, leaves the journal and
  `hooknostic recover` must be run with the same configuration. The final flush
  after the journal's removal is best effort and swallowed: only a crash can
  bring the journal back, and recovery rolls it back, so it must not turn an
  applied sync into a reported failure.
- **Recovery flushes before it forgets.** It flushes every existing ancestor,
  through the project root, of every validated journal entry — including
  entries already at their preimage, which a retried recovery skips replacing
  — plus every directory created while restoring, once each and sorted, before
  removing the journal. It then flushes `.hooknostic` best effort after the
  unlink. Without this, a crash during recovery, or a retry after a failed
  flush, could persist the journal's removal while losing a restored
  replacement.
- **Directory flushes are Linux descriptor-relative, or skipped.** Linux's
  `/proc/self/fd` is used only when a cached traversal probe succeeds. Windows,
  macOS, FreeBSD and Linux hosts without working `/proc/self/fd` traversal skip
  directory flushing and take the weaker boundary; fdescfs `/dev/fd` is not used
  because it resolves the descriptor to a pathname. The root is opened by
  absolute path, then each component below it is opened relative to the pinned
  parent descriptor with `O_NOFOLLOW | O_DIRECTORY`. The guarantee starts below
  the opened root, assumes its ancestors stay stable, and does not extend to
  path-based recovery metadata checks, renames or removals. A component swapped
  for a symlink below the root fails with `ELOOP`/`ENOTDIR`. On a pre-unlink
  flush that prevents normal journal removal, though sync can still attempt
  rollback (which may remove it); a post-unlink commit flush has no journal to
  retain. Filesystems that cannot flush a directory at all (`EINVAL`, `EISDIR`,
  `ENOTSUP`, `EOPNOTSUPP`, `ENOSYS`) are skipped too; there is no absolute-path
  fallback and no universal POSIX guarantee. Every other error remains fatal
  before the journal is removed, while the post-unlink commit flush is best
  effort.
- **Windows has no directory flush.** `fs.open` can open a directory there, but
  `fs.fsync` on it fails with EPERM because `FlushFileBuffers` refuses a
  directory handle. Win32 has `MOVEFILE_WRITE_THROUGH`, but Node does not expose
  it through `fs.rename`. Network and FUSE filesystems may honour descriptor
  flushes differently or not at all, so power-loss durability there is the
  filesystem's guarantee, not Hooknostic's. Recovery still checks every file
  against the journal before restoring anything; directory flushing never
  weakens that check.

## Amendment — 2026-12-13: a header-authenticated server can turn OAuth off

- **A per-server override, `oauth: false`, says a remote server authenticates
  with its declared headers only.** OpenCode keeps OAuth auto-detection on for
  every remote server unless its entry carries `oauth: false`, and the generated
  module had no way to write that. A server whose only credential is a static
  header therefore ended `needs_auth` when the header was rejected, and on 2.x
  with an OAuth sign-in listed for it, where its author meant it to fail
  (`.capture/mcp-header-auth`, issue #374).
- **It is an override, not a portable declaration.** The source is the Agent
  Plugins `mcp.json`, which Hooknostic validates and does not redefine, so the
  setting cannot live there. `components.mcpOverrides` already holds what one
  target needs said that the standard has no word for, and it is keyed by
  target, which is how far the evidence reaches: only OpenCode documents a
  switch, and only OpenCode's was run.
- **A target without the switch fails the build.** An adapter declares
  `projectMcpOptions.oauthOptOut`, as it declares startup timeouts, and core
  raises HN205 for any other target. Dropping the setting would ship a server
  its author declared header-only with sign-in still offered.
- **Never inferred from the headers.** A server may send a header and still sign
  in with OAuth: the verified `project-oauth` drive declares one. Writing
  `oauth: false` whenever headers are declared would break it. The value is
  `false` or absent; an OAuth configuration object is not vocabulary.
- **No deviation is declared for the default.** Without the override OpenCode
  does what its documentation says a remote server gets, and Agent Plugins 1.0
  says nothing about sign-in, so there is no departure to report as HN106. The
  cell's rationale states the behaviour instead.
- **A host's `oauth: false` is still replaced with its entry.** A same-named
  declaration replaces the whole inherited entry, URL and headers included, and
  keeping one field of an entry Hooknostic has otherwise replaced would mix two
  declarations. The 2026-11-03 exception is narrower on purpose: a disabled
  entry is one the host asked not to run at all. A project that wants the
  setting states it in its own override.
- **Packages are unchanged.** `mcpOverrides` is direct-source-only, and a
  package's remote declaration stays as the standard defines it.
- **The other targets, for the record.** With a declared `Authorization` header
  rejected, Claude Code 2.1.345 and pi 1.3.0 reported the server failed and
  made no OAuth request, and Codex 0.177.3 made none either, though its session
  said to sign in where the 401 carried a challenge. With an `x-api-key`
  header, or none, all three looked for a sign-in: Codex from `mcp list` only.
  GitHub Copilot CLI 1.0.102 and 1.0.123 requested OAuth metadata in both
  cases. Their documentation names no per-server switch to turn that off, so
  there is nothing for the override to write, and it is refused there. It is
  refused even where an `Authorization` header already has the effect: one
  header name on three harnesses is not evidence the setting is a no-op, and a
  refusal is something an author can act on.

## Boundaries

Hooknostic compiles artifacts and optionally reconciles explicitly configured
project files. It never installs dependencies, starts servers while compiling,
changes trust, installs user-wide configuration, or publishes a release.
`doctor` reports validity, discoverability, runtime observations, and unresolved
activation steps without claiming successful hook execution.

## Delivery

Stage one establishes hook integration, ownership, recovery, and verification.
Stage two uses that infrastructure for skills and evidenced MCP surfaces. Both
are exercised by the synthetic local project, engine failure injection, and
credential-free harness playback. Contributor workflow commits artifacts and
ownership state together; publication remains human-triggered.
